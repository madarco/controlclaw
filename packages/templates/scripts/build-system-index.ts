/**
 * Writes what the console knows about the system templates (`system/`): for each one its steps (id,
 * kind, title, needs) and its `controlclaw.setting` steps with their values, which the console
 * confirms when an agent is created. Run after changing a template:
 *
 *   pnpm --filter @controlclaw/templates build:index
 *
 * `src/system.test.ts` fails when the file is out of date.
 */
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundlePathProblem, type BundleFile } from "../src/bundle.js";
import { readBundleFolder } from "../src/bundle-folder.js";
import { loadTemplate } from "../src/load.js";
import { templateSummary } from "../src/summary.js";

export const SYSTEM_DIR = join(import.meta.dirname, "..", "system");
export const FILES_FILE = join(import.meta.dirname, "..", "..", "..", "apps", "saas", "lib", "templates", "system-files.generated.json");
export const INDEX_FILE = join(import.meta.dirname, "..", "..", "..", "apps", "saas", "lib", "templates", "system.generated.json");

export function buildSystemIndex() {
  const ids = readdirSync(SYSTEM_DIR).filter((name) => statSync(join(SYSTEM_DIR, name)).isDirectory()).sort();
  return {
    templates: ids.map((id) => {
      const template = loadTemplate(join(SYSTEM_DIR, id), { bundlesRoot: SYSTEM_DIR });
      if (id.startsWith("org-")) throw new Error(`system/${id}: a system template's name cannot start with "org-", which is how an organization's own templates are told apart`);
      if (template.name !== id) throw new Error(`system/${id}: the template's name is "${template.name}", and it must be the folder's`);
      return templateSummary(id, template);
    }),
  };
}

/**
 * The files of each system template, for the console: Save as template takes the scripts, lines
 * and to-do list of an agent's own template from here, ControlClaw's copy, and never from the
 * agent. Only templates laid out as an organization's are (`template.yaml`, `files/`, `scripts/`);
 * the one test template that is not has no entry.
 */
export function buildSystemFiles(): Record<string, BundleFile[]> {
  const ids = readdirSync(SYSTEM_DIR).filter((name) => statSync(join(SYSTEM_DIR, name)).isDirectory()).sort();
  const out: Record<string, BundleFile[]> = {};
  for (const id of ids) {
    const files = readBundleFolder(join(SYSTEM_DIR, id));
    if (files.every((file) => !bundlePathProblem(file.path))) out[id] = files;
  }
  return out;
}

if (process.argv[1] === import.meta.filename) {
  writeFileSync(INDEX_FILE, `${JSON.stringify(buildSystemIndex(), null, 2)}\n`);
  writeFileSync(FILES_FILE, `${JSON.stringify(buildSystemFiles(), null, 2)}\n`);
  console.log(`wrote ${INDEX_FILE} and ${FILES_FILE}`);
}
