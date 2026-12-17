import { gunzipSync } from "node:zlib";
import { SKILL_LIMITS, SKILL_LIMITS_TEXT } from "@controlclaw/templates/skill-names";

/**
 * Reading one folder out of a repository's archive (a gzipped tar, as GitHub serves one commit).
 * In memory, like an uploaded zip (`skill-zip.ts`): nothing from an archive is written to a disk.
 *
 * The archive is not trusted:
 * - unpacking the gzip is bounded (`TAR_UNPACKED_BYTES`), so a small download cannot become
 *   gigabytes;
 * - only regular files are taken. A link of either kind, a device or anything else is left out
 *   and counted, never followed;
 * - only entries under the folder that was asked for are kept, and they are counted against a
 *   skill's limits as they are read;
 * - a path that climbs (`..`), is absolute, or has a backslash or a control character refuses the
 *   whole archive.
 * Whether a path may be a file of a skill is decided later by the one check every skill passes.
 */

export const TAR_UNPACKED_BYTES = 30 * 1024 * 1024;

export type TarFile = { path: string; content: Buffer; executable: boolean };
export type TarRead =
  | {
      ok: true;
      files: TarFile[];
      /** Entries under the folder that are not regular files: links and the like. */
      links: string[];
      /** A licence file at the top of the repository, for a folder that has none of its own. */
      rootLicence: TarFile | null;
      /** Submodules under the folder (from the repository's `.gitmodules`): an archive has only their empty folders. */
      submodules: string[];
      /** When the newest file under the folder was written, as the archive says. For one commit that is the commit's time. */
      newest: Date | null;
    }
  | { ok: false; problems: string[] };

class TarProblem extends Error {}
const BLOCK = 512;
const text = (block: Buffer, from: number, length: number) => {
  const end = block.indexOf(0, from);
  return block.toString("utf8", from, end === -1 || end > from + length ? from + length : end);
};
const octal = (block: Buffer, from: number, length: number) => {
  const raw = text(block, from, length).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) throw new TarProblem("The archive couldn’t be read.");
  return parseInt(raw, 8);
};
const LICENCE = /^(LICEN[CS]E|COPYING|NOTICE)(\.[A-Za-z0-9]{1,8})?$/i;
const badPath = (path: string) => path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path) || path.split("/").some((part) => part === "..");

/** The value of one key in a pax header (`<length> key=value\n` records). */
function pax(data: Buffer, key: string): string | null {
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) break;
    const length = Number(data.toString("utf8", at, space));
    if (!Number.isInteger(length) || length <= 0 || at + length > data.length) break;
    const record = data.toString("utf8", space + 1, at + length - 1);
    const eq = record.indexOf("=");
    if (eq !== -1 && record.slice(0, eq) === key) return record.slice(eq + 1);
    at += length;
  }
  return null;
}

/**
 * The files under `folder` of a gzipped tar whose entries all sit in one top folder (GitHub's
 * `<repo>-<commit>/`), which is taken off. `folder` is `""` for the repository's own top.
 */
export function readTarFolder(archive: Buffer, folder: string): TarRead {
  try {
    let tar: Buffer;
    try {
      tar = gunzipSync(archive, { maxOutputLength: TAR_UNPACKED_BYTES });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new TarProblem(`The repository unpacks to more than ${TAR_UNPACKED_BYTES / (1024 * 1024)} MB, which is more than an import reads.`);
      throw new TarProblem("The archive couldn’t be read.");
    }
    const prefix = folder ? `${folder.replace(/^\/+|\/+$/g, "")}/` : "";
    const files: TarFile[] = [];
    const links: string[] = [];
    let rootLicence: TarFile | null = null;
    let gitmodules = "";
    let newest = 0;
    let total = 0;
    let longName: string | null = null;
    for (let at = 0; at + BLOCK <= tar.length; ) {
      const head = tar.subarray(at, at + BLOCK);
      // Two empty blocks end an archive; one is enough to stop.
      if (head.every((byte) => byte === 0)) break;
      const size = octal(head, 124, 12);
      const type = String.fromCharCode(head[156] ?? 0);
      const body = tar.subarray(at + BLOCK, at + BLOCK + size);
      if (body.length < size) throw new TarProblem("The archive is cut short.");
      at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
      // A longer name for the next entry: pax (`x`) or GNU (`L`). A global pax header (`g`) names nothing.
      if (type === "x") {
        longName = pax(body, "path") ?? longName;
        continue;
      }
      if (type === "L") {
        longName = body.toString("utf8").replace(/\0+$/, "");
        continue;
      }
      if (type === "g") continue;
      const prefixField = text(head, 345, 155);
      const named = longName ?? (prefixField ? `${prefixField}/${text(head, 0, 100)}` : text(head, 0, 100));
      longName = null;
      // The one top folder of the archive is not part of any path.
      const slash = named.indexOf("/");
      const path = slash === -1 ? "" : named.slice(slash + 1);
      if (!path || path.endsWith("/") || type === "5") continue;
      if (badPath(path)) throw new TarProblem("The archive has a path that leaves its folder. Nothing was imported.");
      const regular = type === "0" || type === "\0";
      const top = !path.includes("/");
      if (regular && top && LICENCE.test(path) && size <= SKILL_LIMITS.fileBytes && !rootLicence) rootLicence = { path, content: Buffer.from(body), executable: false };
      if (regular && path === ".gitmodules" && size <= 64 * 1024) gitmodules = body.toString("utf8");
      if (!path.startsWith(prefix)) continue;
      const inside = path.slice(prefix.length);
      if (!regular) {
        links.push(inside);
        continue;
      }
      if (size > SKILL_LIMITS.fileBytes || files.length + 1 > SKILL_LIMITS.files || total + size > SKILL_LIMITS.totalBytes) throw new TarProblem(`The folder is more than a skill may be: ${SKILL_LIMITS_TEXT}.`);
      total += size;
      newest = Math.max(newest, octal(head, 136, 12));
      files.push({ path: inside, content: Buffer.from(body), executable: (octal(head, 100, 8) & 0o111) !== 0 });
    }
    if (!files.length) return { ok: false, problems: [prefix ? `The repository has no files under ${prefix} at that commit.` : "The repository has no files at that commit."] };
    const submodules = [...gitmodules.matchAll(/^\s*path\s*=\s*(\S+)\s*$/gm)].map((match) => match[1] as string).filter((path) => `${path}/`.startsWith(prefix) || path.startsWith(prefix)).map((path) => path.slice(prefix.length) || path).slice(0, 20);
    return { ok: true, files, links, rootLicence, submodules, newest: newest ? new Date(newest * 1000) : null };
  } catch (error) {
    if (error instanceof TarProblem) return { ok: false, problems: [error.message] };
    throw error;
  }
}
