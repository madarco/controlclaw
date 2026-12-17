import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BUILTIN_SKILL_NAMES } from "@controlclaw/templates/skill-names";
import { generated, GENERATED, generatedFiles, GENERATED_FILES } from "./gen.js";
import { readSkill, skillNames, SKILLS_ROOT, STANDALONE_SKILLS, standaloneSkillNames } from "./skills.js";

test("every skill is a skill: a SKILL.md named as its folder, within the limits, with no secret", () => {
  const names = skillNames();
  for (const expected of ["agentmail", "apify-scraping", "brain-are-we-dying", "brain-deep-person-brief", "brain-learn-how-i-talk", "brain-meeting-notes", "brain-team-standup", "controlclaw", "google-account"]) assert.ok(names.includes(expected), `${expected} is missing`);
  for (const name of names) assert.deepEqual("problems" in readSkill(name) ? readSkill(name) : null, null, name);
});

test("no file has a private key marker, which the base image build refuses under /opt/controlclaw", () => {
  for (const name of skillNames()) {
    const skill = readSkill(name);
    assert.ok("files" in skill);
    for (const file of skill.files) assert.doesNotMatch(readFileSync(join(SKILLS_ROOT, name, file.path), "utf8"), /-----BEGIN .*PRIVATE KEY-----/, `${name}/${file.path}`);
  }
});

test("the console's list of our skills and their hashes is current", () => {
  assert.equal(readFileSync(GENERATED, "utf8"), generated(), "run: pnpm --filter @controlclaw/skills gen");
  assert.equal(readFileSync(GENERATED_FILES, "utf8"), generatedFiles(), "run: pnpm --filter @controlclaw/skills gen");
});

test("no file is marked as runnable: the role installs every file as 0644", () => {
  for (const name of skillNames()) {
    const skill = readSkill(name);
    assert.ok("files" in skill);
    assert.deepEqual(skill.files.filter((f) => f.executable).map((f) => f.path), [], name);
  }
});

test("the names templates may not install under are exactly these skills", () => {
  assert.deepEqual([...BUILTIN_SKILL_NAMES].sort(), skillNames());
});

test("the standalone skills are skills too, with no secret and nothing runnable, and none is staged", () => {
  assert.deepEqual(standaloneSkillNames(), [...STANDALONE_SKILLS].sort(), "a standalone skill's folder is missing");
  for (const name of standaloneSkillNames()) {
    const skill = readSkill(name);
    assert.ok("files" in skill, `${name}: ${"problems" in skill ? skill.problems.join("; ") : ""}`);
    assert.deepEqual(skill.files.filter((f) => f.executable).map((f) => f.path), [], name);
    for (const file of skill.files) assert.doesNotMatch(file.content.toString("utf8"), /-----BEGIN .*PRIVATE KEY-----/, `${name}/${file.path}`);
    assert.ok(!skillNames().includes(name), `${name} would be staged into the role`);
  }
});
