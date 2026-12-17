import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { test } from "node:test";
import { NeedsConfirmation } from "./kinds/types.js";
import { publicReport } from "./runner.js";
import { hashSkillFiles, type SkillFile } from "./skill-files.js";
import { installSkillPayload } from "./skill-install.js";
import { checkSkillPayload, installStepId, isSkillPayloadId, parseSkillPayload, payloadTemplateYaml, SKILL_PAYLOAD_MAX_BYTES, type SkillPayload } from "./skill-payload.js";
import { fakeOpenclaw, fakeSettings, testRun } from "./testing.js";

const MD = (body = "Short sentences.") => `---\nname: house-style\ndescription: How we write.\n---\n\n${body}\n`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0xff]);
const SETUP = "title: House style\nsteps:\n  - id: docs-access\n    title: Allow the style guide\n    controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: style.example.com, effect: allow } }\n";

type Entry = [path: string, content: string | Buffer, executable?: boolean];
function payload(entries: Entry[], over: Partial<SkillPayload["skill"]> = {}, hash?: string): unknown {
  const files: SkillFile[] = entries.map(([path, content, executable]) => ({ path, content: typeof content === "string" ? Buffer.from(content) : content, executable: executable === true }));
  return {
    kind: "skill",
    hash: hash ?? hashSkillFiles(files),
    skill: { name: "house-style", id: "skl-abcdefgh1234", version: 3, enabled: true, ...over },
    files: entries.map(([path, content, executable]) => (typeof content === "string" ? { path, executable: executable === true, content, encoding: "utf8" } : { path, executable: executable === true, content: content.toString("base64"), encoding: "base64" })),
  };
}
const GOOD: Entry[] = [["SKILL.md", MD()], ["scripts/check.sh", "#!/bin/sh\necho ok\n", true], ["logo.png", PNG]];

function box(settings = fakeSettings()) {
  const root = mkdtempSync(join(tmpdir(), "cc-skill-payload-"));
  const openclaw = fakeOpenclaw();
  const { options } = testRun(root, openclaw, settings);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const install = async (raw: unknown, mode: "run" | "check" = "run", replaceChanged = false, keepSwitch = false, onlyOverRecord: string | null = null) => {
    const parsed = parseSkillPayload(raw);
    assert.ok(parsed, "not a payload");
    const checked = checkSkillPayload(parsed);
    assert.ok(checked.ok, checked.ok ? "" : checked.problems.join("; "));
    return installSkillPayload(parsed, checked.skill, { context: options.context, restartOpenclaw: options.restartOpenclaw, as: "sks-version0001", mode, replaceChanged, keepSwitch, onlyOverRecord });
  };
  return { home, openclaw, install, dir: join(home, ".openclaw/skills/house-style") };
}

test("a payload installs the skill: every file, the run bit, a file that is not text, and a record that says the organization", async () => {
  const b = box();
  const report = await b.install(payload(GOOD));
  assert.equal(report.result, "changed");
  assert.equal(report.template, "sks-version0001");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD());
  assert.ok(readFileSync(join(b.dir, "logo.png")).equals(PNG));
  assert.ok(statSync(join(b.dir, "scripts/check.sh")).mode & 0o100);
  assert.ok(!(statSync(join(b.dir, "SKILL.md")).mode & 0o100));
  const record = JSON.parse(readFileSync(join(b.dir, ".controlclaw.json"), "utf8"));
  assert.deepEqual([record.source, record.id, record.version], ["organization", "skl-abcdefgh1234", "3"]);
  // The hash on the record is the payload's own: the one the console holds and the agent reports.
  assert.equal(record.installedHash, (payload(GOOD) as { hash: string }).hash);
  // Nothing of the run is left on the agent but the skill.
  assert.deepEqual(readdirSync(join(b.home, ".controlclaw")), []);
  assert.equal(existsSync(join(b.home, "state")), false);
  // Again: nothing to do.
  assert.equal((await b.install(payload(GOOD))).result, "ok");
  assert.equal(b.openclaw.writes().filter((c) => c[0] === "skills").length, 1);
});

test("a newer version replaces an untouched copy; a copy the agent changed is kept and said so", async () => {
  const b = box();
  await b.install(payload(GOOD));
  const next: Entry[] = [["SKILL.md", MD("Shorter sentences.")]];
  assert.equal((await b.install(payload(next, { version: 4 }), "check")).result, "would-change");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD());
  assert.equal((await b.install(payload(next, { version: 4 }))).result, "changed");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD("Shorter sentences."));
  assert.equal(existsSync(join(b.dir, "logo.png")), false);
  assert.equal(JSON.parse(readFileSync(join(b.dir, ".controlclaw.json"), "utf8")).version, "4");

  const edited = MD("What the agent found works better.");
  writeFileSync(join(b.dir, "SKILL.md"), edited);
  const report = await b.install(payload([["SKILL.md", MD("Version five.")]], { version: 5 }));
  assert.equal(report.result, "ok");
  assert.equal(publicReport(report).steps.at(-1)?.message, "kept as it is");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), edited);
});

test("enabled: false installs the skill switched off", async () => {
  const b = box();
  await b.install(payload(GOOD, { enabled: false }));
  assert.ok(existsSync(join(b.dir, "SKILL.md")));
  assert.deepEqual(b.openclaw.writes().filter((c) => c[0] === "config").map((c) => c.slice(1, 4).join(" ")), ["set skills.entries.house-style.enabled false"]);
});

test("the skill's own settings steps run first, under the confirmation, and are the only other steps", async () => {
  const settings = fakeSettings({}, { granted: true });
  const b = box(settings);
  const report = await b.install(payload([...GOOD, ["controlclaw.yaml", SETUP]]));
  assert.deepEqual(report.steps.map((s) => [s.id, s.kind, s.status]), [["docs-access", "controlclaw.setting", "changed"], ["install-skill", "openclaw.skill", "changed"]]);
  assert.equal(settings.applied.length, 1);
  // Without a confirmation the setting waits and the skill is installed all the same.
  const waiting = box(fakeSettings({}, { granted: false }));
  const parsed = parseSkillPayload(payload([...GOOD, ["controlclaw.yaml", SETUP]]))!;
  const checked = checkSkillPayload(parsed);
  assert.ok(checked.ok);
  const unconfirmed = fakeSettings();
  unconfirmed.client.apply = async () => {
    throw new NeedsConfirmation("this change needs an owner to confirm the apply in the console. Nothing was changed.");
  };
  const { options } = testRun(join(waiting.home, ".."), waiting.openclaw, unconfirmed);
  const skipped = await installSkillPayload(parsed, checked.skill, { context: options.context, restartOpenclaw: options.restartOpenclaw, as: "sks-version0001", mode: "run", skipUnconfirmed: true });
  assert.deepEqual(skipped.steps.map((s) => s.status), ["unconfirmed", "changed"]);
  // The generated template names nothing but the skill's own steps.
  assert.match(payloadTemplateYaml(checked.skill, true), /^name: skill\nsteps:\n {2}- id: docs-access\n[\s\S]*controlclaw\.setting[\s\S]*- id: install-skill\n[\s\S]*openclaw\.skill:\n\s+name: house-style\n\s+from: files\/skills\/house-style\n\s+enabled: true\n$/);
  assert.equal(installStepId({ title: null, category: null, todo: [], steps: [{ id: "install-skill" } as never] }), "install-skill-x");
});

test("what is not a payload, not the named files, or not a valid skill is refused before anything is written", () => {
  const parsedOf = (raw: unknown) => parseSkillPayload(raw);
  for (const bad of [null, {}, { ...(payload(GOOD) as object), kind: "template" }, { ...(payload(GOOD) as object), hash: "abc" }, payload(GOOD, { name: "Bad Name" }), payload(GOOD, { id: "../x" }), payload(GOOD, { version: 0 }), { ...(payload(GOOD) as object), files: [{ path: "SKILL.md", executable: false, content: "not base64 !!", encoding: "base64" }] }, { ...(payload(GOOD) as object), files: [{ path: "SKILL.md", content: MD() }] }])
    assert.equal(parsedOf(bad), null);
  const check = (raw: unknown) => {
    const parsed = parsedOf(raw);
    assert.ok(parsed);
    return checkSkillPayload(parsed);
  };
  const wrong = check(payload(GOOD, {}, "0".repeat(64)));
  assert.ok(!wrong.ok && wrong.why === "wrong-hash");
  const renamed = check(payload(GOOD, { name: "other-name" }));
  assert.ok(!renamed.ok && renamed.why === "invalid" && /sent as other-name/.test(renamed.problems.join()));
  for (const entries of [[["SKILL.md", MD()], ["../../.bashrc", "x"]], [["SKILL.md", MD()], ["env.md", "api_key: Zx81kQpL0mNv27\n"]], [["notes.md", "x"]], [["SKILL.md", MD()], ["controlclaw.yaml", "steps:\n  - id: x\n    run: { apply: a.sh, verify: b.sh }\n"]]] as Entry[][]) {
    const refused = check(payload(entries));
    assert.ok(!refused.ok && refused.why === "invalid", entries[1]?.[0] ?? "no SKILL.md");
  }
  assert.ok(isSkillPayloadId("sks-abcdefgh1234") && !isSkillPayloadId("org-abcdefgh1234") && !isSkillPayloadId("sks-ABC"));
  // A skill at its limit fits what the agent reads, as base64.
  assert.ok(SKILL_PAYLOAD_MAX_BYTES > (1_000_000 * 4) / 3 && SKILL_PAYLOAD_MAX_BYTES < 2 * 1024 * 1024);
});

test("the same files a template already installed are not taken as the directory's: kept, and the record stays the template's", async () => {
  const b = box();
  const { loadTemplate } = await import("./load.js");
  const { runTemplate } = await import("./runner.js");
  const { folder } = await import("./testing.js");
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.skill: { name: house-style, from: files/skills/house-style }\n", "t/files/skills/house-style/SKILL.md": MD() });
  const { options } = testRun(join(b.home, ".."), b.openclaw);
  assert.equal((await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" })).result, "changed");
  const report = await b.install(payload([["SKILL.md", MD()]]));
  assert.equal(report.result, "ok");
  assert.equal(publicReport(report).steps.at(-1)?.message, "kept as it is");
  assert.equal(JSON.parse(readFileSync(join(b.dir, ".controlclaw.json"), "utf8")).source, "template");
  // The same files with no record at all are taken: the record is written, and it is the organization's.
  const bare = box();
  mkdirSync(bare.dir, { recursive: true });
  writeFileSync(join(bare.dir, "SKILL.md"), MD());
  const taken = await bare.install(payload([["SKILL.md", MD()]]));
  assert.equal(taken.result, "changed");
  assert.equal(JSON.parse(readFileSync(join(bare.dir, ".controlclaw.json"), "utf8")).source, "organization");
});

test("a template's own run still replaces only a template's copy, never the directory's", async () => {
  const b = box();
  await b.install(payload(GOOD));
  const { loadTemplate } = await import("./load.js");
  const { runTemplate } = await import("./runner.js");
  const { folder } = await import("./testing.js");
  const root = folder({ "t/template.yaml": "name: t\nsteps:\n  - id: s\n    openclaw.skill: { name: house-style, from: files/skills/house-style }\n", "t/files/skills/house-style/SKILL.md": MD("The template's text.") });
  const { options } = testRun(join(b.home, ".."), b.openclaw);
  const report = await runTemplate(loadTemplate(join(root, "t")), { ...options, mode: "run" });
  assert.equal(report.steps[0]?.message, "skill house-style was changed on this agent, kept as it is (on)");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD());
});

test("a copy that was changed on the agent is kept, and replaced only when that was asked for; never a folder that is not the organization's", async () => {
  const b = box();
  await b.install(payload(GOOD));
  writeFileSync(join(b.dir, "SKILL.md"), MD("The agent's own words."));
  // The next version, as an ordinary install: the agent's changes stay.
  const next = payload([["SKILL.md", MD("Version two.")]]);
  const kept = await b.install(next);
  assert.equal(publicReport(kept).steps.at(-1)?.message, "kept as it is");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD("The agent's own words."));
  // Asked for by name: the check says what would happen, the run replaces it and writes the record again.
  const would = await b.install(next, "check", true);
  assert.match(String(would.steps.at(-1)?.message), /was changed on this agent and is replaced/);
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD("The agent's own words."));
  const done = await b.install(next, "run", true);
  assert.equal(done.result, "changed");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD("Version two."));
  assert.equal(JSON.parse(readFileSync(join(b.dir, ".controlclaw.json"), "utf8")).source, "organization");
  // A folder of that name with no record of the organization's (the agent's own skill): not replaced, asked for or not.
  const own = box();
  mkdirSync(own.dir, { recursive: true });
  writeFileSync(join(own.dir, "SKILL.md"), MD("Mine."));
  const left = await own.install(next, "run", true);
  assert.equal(publicReport(left).steps.at(-1)?.message, "kept as it is");
  assert.equal(readFileSync(join(own.dir, "SKILL.md"), "utf8"), MD("Mine."));
});

test("the switch: an update told to keep it leaves a skill that was switched off here off; a folder that was kept is not switched either", async () => {
  const configWrites = (b: ReturnType<typeof box>) => b.openclaw.writes().filter((c) => c[0] === "config").map((c) => c.slice(1, 4).join(" "));
  const b = box();
  await b.install(payload(GOOD, { enabled: false }));
  assert.deepEqual(configWrites(b), ["set skills.entries.house-style.enabled false"]);
  // The next version, sent as "on" like every install, with the switch left alone: new files, still off.
  const next = payload([["SKILL.md", MD("Version two.")]]);
  const done = await b.install(next, "run", false, true);
  assert.equal(done.result, "changed");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD("Version two."));
  assert.deepEqual(configWrites(b), ["set skills.entries.house-style.enabled false"]);
  // Without that, the same install switches it on.
  await b.install(payload([["SKILL.md", MD("Version three.")]]));
  assert.deepEqual(configWrites(b).at(-1), "set skills.entries.house-style.enabled true");

  // The agent's own folder of that name, switched off: kept, said as kept, and its switch is not the directory's to turn.
  const own = box();
  mkdirSync(own.dir, { recursive: true });
  writeFileSync(join(own.dir, "SKILL.md"), MD("Mine."));
  await own.install(payload(GOOD, { enabled: false }));
  const before = configWrites(own).length;
  const kept = await own.install(next);
  assert.deepEqual([publicReport(kept).steps.at(-1)?.message, configWrites(own).length], ["kept as it is", before]);
});

test("a put back writes only over the version it is a put back of: a newer one that landed in between stays", async () => {
  const b = box();
  const one = payload(GOOD);
  await b.install(one);
  const v1 = JSON.parse(readFileSync(join(b.dir, ".controlclaw.json"), "utf8")).installedHash as string;
  writeFileSync(join(b.dir, "SKILL.md"), MD("The agent's own words."));
  // The record still names version 1: put back.
  const back = await b.install(one, "run", true, true, v1);
  assert.equal(back.result, "changed");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD());
  // Version 2 is installed, and then changed. A put back of version 1 that arrives now finds another hash in the record: nothing is written.
  await b.install(payload([["SKILL.md", MD("Version two.")]]));
  writeFileSync(join(b.dir, "SKILL.md"), MD("Version two, edited here."));
  const late = await b.install(one, "run", true, true, v1);
  assert.equal(publicReport(late).steps.at(-1)?.message, "kept as it is");
  assert.equal(readFileSync(join(b.dir, "SKILL.md"), "utf8"), MD("Version two, edited here."));
});
