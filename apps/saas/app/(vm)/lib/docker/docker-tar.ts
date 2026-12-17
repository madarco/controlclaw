/** Server side only: uses Node's Buffer. */

/**
 * A tar archive of one file, for `docker cp - <container>:<dir>`. The proxy's image has no shell
 * the console relies on and its root is read-only, so the config goes in as an archive.
 */
export function tarOneFile(name: string, content: string, mtime = 0, mode = 0o644): Buffer {
  if (!/^[A-Za-z0-9._-]{1,99}$/.test(name)) throw new Error(`not a plain file name: ${name}`);
  const body = Buffer.from(content, "utf8");
  const header = Buffer.alloc(512, 0);
  const put = (s: string, at: number, len: number) => header.write(s, at, len, "ascii");
  const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, "0") + "\0";
  put(name, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(99, 8), 108, 8); // haproxy's uid and gid in the image
  put(octal(99, 8), 116, 8);
  put(octal(body.length, 12), 124, 12);
  put(octal(mtime, 12), 136, 12);
  put("        ", 148, 8);
  put("0", 156, 1);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0);
  return Buffer.concat([header, body, pad, Buffer.alloc(1024, 0)]);
}
