import { gzipSync } from "node:zlib";

/** Test helper: a gzipped tar as GitHub serves one commit. Not used outside tests. */
export type TarEntry = { path: string; content?: string | Buffer; type?: "0" | "2" | "1" | "5" | "g" | "x" | "L"; mode?: number; linkTo?: string; mtime?: number };

function header(entry: TarEntry, size: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(entry.path.slice(0, 100), 0, "utf8");
  block.write((entry.mode ?? 0o644).toString(8).padStart(7, "0") + "\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(size.toString(8).padStart(11, "0") + "\0", 124);
  block.write((entry.mtime ?? 1_791_000_000).toString(8).padStart(11, "0") + "\0", 136);
  block.write("        ", 148);
  block.write(entry.type ?? "0", 156);
  if (entry.linkTo) block.write(entry.linkTo.slice(0, 100), 157, "utf8");
  block.write("ustar\0" + "00", 257);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return block;
}

export function tarball(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? "", "utf8");
    parts.push(header(entry, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
