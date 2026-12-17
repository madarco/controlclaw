import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundlePathProblem, type BundleFile } from "./bundle.js";
import { BUNDLE_LIMITS } from "./summary.js";
import { TemplateError } from "./schema.js";

/** A bundle (`bundle.ts`) to and from a folder on a box. */

/**
 * Every file of a template folder, as a bundle. Links are not followed and not read: a bundle is
 * its own files. Stops, with a `TemplateError`, at a folder that is plainly too large to be one.
 */
export function readBundleFolder(dir: string): BundleFile[] {
  const files: BundleFile[] = [];
  let total = 0;
  const walk = (folder: string, prefix: string) => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new TemplateError([`${relative}: is a link, and a template holds only its own files`]);
      if (stat.isDirectory()) walk(path, relative);
      else if (stat.isFile()) {
        total += stat.size;
        if (files.length >= BUNDLE_LIMITS.files * 4 || total > BUNDLE_LIMITS.totalBytes * 4) throw new TemplateError([`${dir} is too large to be a template`]);
        files.push({ path: relative, executable: (stat.mode & 0o111) !== 0, content: readFileSync(path, "utf8") });
      } else throw new TemplateError([`${relative}: is not a file`]);
    }
  };
  walk(dir, "");
  return files;
}

/**
 * Writes a bundle into a folder that is not there yet or is empty. Call it with a bundle that
 * `loadBundle` accepted: a path it would refuse is refused here too, before anything is written.
 */
export function writeBundleFolder(dir: string, files: BundleFile[]): void {
  const problems = files.map((file) => bundlePathProblem(file.path)).filter((p): p is string => p !== null);
  if (problems.length) throw new TemplateError(problems);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (readdirSync(dir).length) throw new TemplateError([`${dir} is not empty`]);
  for (const file of files) {
    const path = join(dir, file.path);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, file.content, { mode: file.executable ? 0o755 : 0o644, flag: "wx" });
    chmodSync(path, file.executable ? 0o755 : 0o644);
  }
  // Read back by size, so a short write is not taken for the template.
  for (const file of files) if (statSync(join(dir, file.path)).size !== Buffer.byteLength(file.content, "utf8")) throw new TemplateError([`${file.path}: could not be written in full`]);
}
