import { crc32 } from "node:zlib";
import { Inflate } from "fflate";
import { SKILL_DIRECTORY_LIMITS, SKILL_LIMITS, SKILL_LIMITS_TEXT } from "@controlclaw/templates/skill-names";

/**
 * Reading an uploaded zip into the files of a skill (docs/features/skills.md). On the server, in
 * memory: nothing from a zip is ever written to a disk here, and an entry only ever becomes a row.
 *
 * The zip is not trusted. Its own list of entries is read first, and the upload is refused before
 * anything is unpacked when that list says too many files, too large a file, an encrypted entry or
 * a link. Unpacking is then counted byte by byte and stops at the limit whatever the list said, so
 * a small zip that unpacks to gigabytes costs a few megabytes of memory at most. Paths are only
 * cleaned of the wrapping folder here; whether a path may be a file of a skill is decided by the
 * one check every skill passes (`checkDirectorySkill`).
 */

export type UnzippedFile = { path: string; content: Buffer; executable: boolean };
export type Unzipped = { ok: true; files: UnzippedFile[]; dropped: string[] } | { ok: false; problems: string[] };

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** What a Mac or a Windows folder adds to a zip and is not part of the skill. */
const JUNK = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/;
/** Entries past the file limit that may still be junk or folders; a list longer than this is refused unread. */
/** What the files of a zip may be at most, and what they are called in a message. A skill's limits unless the caller reads something else (a set of notes). */
export type ZipLimits = { files: number; fileBytes: number; totalBytes: number; what: string };
const SKILL_ZIP: ZipLimits = { ...SKILL_LIMITS, what: "a skill" };
const sizeText = (limits: ZipLimits) => (limits === SKILL_ZIP ? SKILL_LIMITS_TEXT : `at most ${limits.files} files, ${Math.round(limits.fileBytes / 1024)} KB a file and ${limits.totalBytes / 1_000_000} MB in all`);
const PIECE = 4096;

class ZipProblem extends Error {}
const tooBig = (limits: ZipLimits) => new ZipProblem(`The zip unpacks to more than ${limits.what} may be: ${sizeText(limits)}.`);

type Entry = { name: string; method: number; flags: number; crc: number; compressed: number; size: number; offset: number; mode: number | null };

function entriesOf(zip: Buffer, limits: ZipLimits): Entry[] {
  // The end record is in the last 22 bytes, or before a comment of at most 65535.
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === EOCD) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new ZipProblem("That isn’t a zip file.");
  const count = zip.readUInt16LE(end + 10);
  const size = zip.readUInt32LE(end + 12);
  const start = zip.readUInt32LE(end + 16);
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) throw new ZipProblem("That zip uses the zip64 format for large archives. Zip the skill again without zip64.");
  if (zip.readUInt16LE(end + 4) !== 0 || zip.readUInt16LE(end + 8) !== count) throw new ZipProblem("That zip is one part of several. Upload a zip that is one file.");
  // Entries past the file limit may still be junk or folders; a list much longer than that is refused unread.
  if (count > limits.files * 4) throw new ZipProblem(`The zip has ${count} entries. ${limits.what[0]!.toUpperCase()}${limits.what.slice(1)} is ${sizeText(limits)}.`);
  if (start + size > end) throw new ZipProblem("That zip is damaged: its list of files isn’t where it says.");

  const entries: Entry[] = [];
  let at = start;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || zip.readUInt32LE(at) !== CENTRAL) throw new ZipProblem("That zip is damaged: its list of files can’t be read.");
    const madeBy = zip.readUInt16LE(at + 4);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const compressed = zip.readUInt32LE(at + 20);
    const uncompressed = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const external = zip.readUInt32LE(at + 38);
    const offset = zip.readUInt32LE(at + 42);
    if (at + 46 + nameLength > end) throw new ZipProblem("That zip is damaged: its list of files can’t be read.");
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    if (compressed === 0xffffffff || uncompressed === 0xffffffff || offset === 0xffffffff) throw new ZipProblem("That zip uses the zip64 format for large archives. Zip the skill again without zip64.");
    // The file's mode is there only when the zip was made on a Unix system (the high byte of "made by" is 3).
    entries.push({ name, method, flags, crc, compressed, size: uncompressed, offset, mode: madeBy >> 8 === 3 ? external >>> 16 : null });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** One entry's bytes, checked against the checksum the zip's list gives for it: a file that is not the one that was packed is not stored. */
function contentOf(zip: Buffer, entry: Entry, room: number, limits: ZipLimits): Buffer {
  const content = unpacked(zip, entry, room, limits);
  if (crc32(content) !== entry.crc) throw new ZipProblem(`That zip is damaged: ${JSON.stringify(entry.name.slice(0, 80))} is not the file that was packed (its checksum is wrong).`);
  return content;
}

/** Stops as soon as the entry is larger than a file of a skill may be, whatever the zip said its size was. */
function unpacked(zip: Buffer, entry: Entry, room: number, limits: ZipLimits): Buffer {
  const at = entry.offset;
  if (at + 30 > zip.length || zip.readUInt32LE(at) !== LOCAL) throw new ZipProblem(`That zip is damaged: ${JSON.stringify(entry.name.slice(0, 80))} is not where its list says.`);
  const from = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  if (from + entry.compressed > zip.length) throw new ZipProblem(`That zip is damaged: ${JSON.stringify(entry.name.slice(0, 80))} is cut off.`);
  const data = zip.subarray(from, from + entry.compressed);
  const limit = Math.min(limits.fileBytes, room);
  if (entry.method === 0) {
    if (data.length > limit) throw tooBig(limits);
    return Buffer.from(data);
  }
  if (entry.method !== 8) throw new ZipProblem(`${JSON.stringify(entry.name.slice(0, 80))} is packed in a way that is not supported. Zip the folder again the ordinary way.`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const inflate = new Inflate((chunk) => {
    total += chunk.length;
    if (total > limit) throw tooBig(limits);
    chunks.push(chunk);
  });
  try {
    // In small pieces, so what one piece can unpack to stays small before it is counted.
    for (let p = 0; p < data.length; p += PIECE) inflate.push(data.subarray(p, p + PIECE), p + PIECE >= data.length);
    if (!data.length) inflate.push(new Uint8Array(0), true);
  } catch (error) {
    if (error instanceof ZipProblem) throw error;
    throw new ZipProblem(`That zip is damaged: ${JSON.stringify(entry.name.slice(0, 80))} cannot be unpacked.`, { cause: error });
  }
  return Buffer.concat(chunks);
}

/** The files of a zip, with one folder around everything removed and what a Mac or Windows adds left out. */
export function unzipSkill(zip: Buffer, limits: ZipLimits = SKILL_ZIP): Unzipped {
  if (zip.length > SKILL_DIRECTORY_LIMITS.uploadBytes) return { ok: false, problems: [`The upload is larger than ${SKILL_DIRECTORY_LIMITS.uploadBytes / (1024 * 1024)} MB.`] };
  try {
    const dropped: string[] = [];
    const wanted: Entry[] = [];
    for (const entry of entriesOf(zip, limits)) {
      const name = entry.name.replace(/\\/g, "/");
      if (name.endsWith("/")) continue;
      if (JUNK.test(name)) {
        dropped.push(name);
        continue;
      }
      if (entry.flags & 1) throw new ZipProblem("The zip has files with a password. Upload one without.");
      // A link is refused, not followed and not stored as a file: a skill holds only files and folders.
      if (entry.mode !== null && (entry.mode & 0o170000) === 0o120000) throw new ZipProblem(`${JSON.stringify(name.slice(0, 80))} is a link. A skill holds only files and folders.`);
      wanted.push({ ...entry, name });
    }
    if (!wanted.length) throw new ZipProblem("The zip has no files in it.");
    // What the zip's own list says, before anything is unpacked.
    if (wanted.length > limits.files || wanted.some((e) => e.size > limits.fileBytes) || wanted.reduce((sum, e) => sum + e.size, 0) > limits.totalBytes) throw new ZipProblem(`The zip holds more than ${limits.what} may be: ${sizeText(limits)}.`);

    // `my-skill/SKILL.md`: one folder around everything is how a folder is usually zipped.
    const first = wanted[0]!.name.split("/")[0]!;
    const wrapped = wanted.every((e) => e.name.startsWith(`${first}/`) && e.name.length > first.length + 1);
    let room: number = limits.totalBytes;
    const files: UnzippedFile[] = [];
    for (const entry of wanted) {
      const content = contentOf(zip, entry, room, limits);
      room -= content.length;
      files.push({ path: wrapped ? entry.name.slice(first.length + 1) : entry.name, content, executable: entry.mode !== null && (entry.mode & 0o111) !== 0 });
    }
    return { ok: true, files, dropped: dropped.slice(0, 20) };
  } catch (error) {
    if (error instanceof ZipProblem) return { ok: false, problems: [error.message] };
    // A read past the end of a damaged file.
    if (error instanceof RangeError) return { ok: false, problems: ["That zip is damaged and can’t be read."] };
    throw error;
  }
}
