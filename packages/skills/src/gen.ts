import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSkill, skillNames, SKILLS_ROOT } from "./skills.js";

/**
 * Writes the names and hashes of our skills into the console
 * (`apps/saas/app/(skills)/lib/builtin-skills.generated.ts`), which is how the console tells one of
 * ours on an agent from a folder that only says it is: it believes the content, not the record on
 * the box. Run `pnpm --filter @controlclaw/skills gen` after changing a skill and commit the result;
 * `--check` is what the test runs.
 */
export const GENERATED = join(SKILLS_ROOT, "..", "..", "apps", "saas", "app", "(skills)", "lib", "builtin-skills.generated.ts");
/** Every file of our skills, for the console's Skills page to show. Read on the server only. */
export const GENERATED_FILES = join(SKILLS_ROOT, "..", "..", "apps", "saas", "app", "(skills)", "lib", "builtin-skill-files.generated.ts");

export function generated(): string {
  const entries = skillNames().map((name) => {
    const skill = readSkill(name);
    if ("problems" in skill) throw new Error(`${name}: ${skill.problems.join("; ")}`);
    return `  ${JSON.stringify(name)}: "${skill.hash}",`;
  });
  return [
    "// Generated from packages/skills by `pnpm --filter @controlclaw/skills gen`. Do not edit.",
    "",
    "/** The skills every agent gets, with the hash of each one's folder as this ControlClaw ships it. */",
    "export const BUILTIN_SKILLS: Readonly<Record<string, string>> = {",
    ...entries,
    "};",
    "",
  ].join("\n");
}

export function generatedFiles(): string {
  const entries = skillNames().map((name) => {
    const skill = readSkill(name);
    if ("problems" in skill) throw new Error(`${name}: ${skill.problems.join("; ")}`);
    // Our skills are text. One that is not would be shown wrongly, so it stops the build here.
    const files = skill.files.map((file) => {
      const content = file.content.toString("utf8");
      if (!Buffer.from(content, "utf8").equals(file.content)) throw new Error(`${name}/${file.path} is not text`);
      return `    { path: ${JSON.stringify(file.path)}, executable: ${file.executable}, content: ${JSON.stringify(content)} },`;
    });
    return [`  ${JSON.stringify(name)}: [`, ...files, "  ],"].join("\n");
  });
  return [
    "// Generated from packages/skills by `pnpm --filter @controlclaw/skills gen`. Do not edit.",
    "",
    "/** Every file of the skills every agent gets, as this ControlClaw ships them. */",
    "export const BUILTIN_SKILL_FILES: Readonly<Record<string, ReadonlyArray<{ path: string; executable: boolean; content: string }>>> = {",
    ...entries,
    "};",
    "",
  ].join("\n");
}

if (process.argv[1]?.endsWith("gen.ts")) {
  const outputs: Array<[string, () => string]> = [
    [GENERATED, generated],
    [GENERATED_FILES, generatedFiles],
  ];
  for (const [path, make] of outputs) {
    if (process.argv.includes("--check")) {
      if (readFileSync(path, "utf8") !== make()) {
        console.error(`${path} is out of date. Run: pnpm --filter @controlclaw/skills gen`);
        process.exit(1);
      }
    } else {
      writeFileSync(path, make());
      console.log(`wrote ${path}`);
    }
  }
}
