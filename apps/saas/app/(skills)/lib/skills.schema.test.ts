import assert from "node:assert/strict";
import { test } from "node:test";
import { groupSkills, notesRows, parseSkillsReport, setSkillEnabledSchema } from "./skills.schema";

const HASH = "a".repeat(64);
const OTHER = "b".repeat(64);
const skill = (over: Record<string, unknown>) => ({ name: "weather", where: "openclaw", enabled: true, eligible: true, missing: [], ...over });

test("a report from an agent: what passes is kept, the rest is dropped", () => {
  const report = parseSkillsReport({
    at: "2026-10-12T08:00:00.000Z",
    truncated: false,
    skills: [
      skill({}),
      skill({ name: "house-style", where: "managed", currentHash: HASH, description: "<b>content</b>" }),
      // Dropped: a name that is not one, a place that is not one, a skill sent twice, not an object.
      skill({ name: "<img src=x onerror=alert(1)>" }),
      skill({ name: "a.b" }),
      skill({ name: "x".repeat(65) }),
      skill({ name: "ok", where: "somewhere" }),
      skill({ name: "ok2", enabled: "yes" }),
      skill({}),
      "weather",
      null,
    ],
  });
  assert.deepEqual(report?.skills.map((s) => s.name), ["weather", "house-style"]);
  assert.equal("description" in (report?.skills[1] ?? {}), false);
  assert.equal(report?.truncated, false);
});

test("a field that does not pass is dropped, and the skill is kept", () => {
  const [a, b, c] =
    parseSkillsReport({
      skills: [skill({ name: "a", where: "managed", currentHash: "nope" }), skill({ name: "b", missing: ["bin:op", "<script>"] }), skill({ name: "c", where: "managed", currentHash: HASH, hidden: "yes" })],
    })?.skills ?? [];
  assert.equal(a?.currentHash, undefined);
  assert.deepEqual(b?.missing, []);
  assert.deepEqual([c?.currentHash, c?.hidden], [HASH, undefined]);
});

test("what is not a report is refused, and a long one is cut", () => {
  for (const bad of [null, "x", [], {}, { skills: "all" }]) assert.equal(parseSkillsReport(bad), null);
  const long = parseSkillsReport({ skills: Array.from({ length: 400 }, (_, i) => skill({ name: `s${i}` })) });
  assert.deepEqual([long?.skills.length, long?.truncated], [300, true]);
  assert.equal(parseSkillsReport({ skills: [], truncated: true })?.truncated, true);
});

const EXPECTED = { controlclaw: { "apify-scraping": HASH, agentmail: HASH }, organization: { "house-style": HASH } };
const grouped = (skills: unknown[]) => groupSkills(parseSkillsReport({ skills })?.skills ?? [], EXPECTED);
const names = (groups: ReturnType<typeof grouped>) => Object.fromEntries(groups.map((g) => [g.id, g.skills.map((s) => `${s.name}:${s.state}${s.changed ? ":changed" : ""}`)]));

test("the four groups, and each skill's state", () => {
  assert.deepEqual(
    names(
      grouped([
        skill({ name: "apify-scraping", where: "managed", currentHash: HASH }),
        skill({ name: "agentmail", where: "managed", eligible: false, missing: ["config:plugins.entries.agentmail.config.apiKey"], currentHash: OTHER }),
        skill({ name: "house-style", where: "managed", currentHash: HASH }),
        skill({ name: "notes", where: "managed", eligible: false, hidden: true, currentHash: HASH }),
        skill({ name: "notes", where: "workspace" }),
        skill({ name: "drafted", where: "workshop" }),
        skill({ name: "weather", enabled: false, eligible: false }),
        skill({ name: "1password", eligible: false, missing: ["bin:op"] }),
      ]),
    ),
    {
      controlclaw: ["agentmail:not-ready:changed", "apify-scraping:ready"],
      organization: ["house-style:ready"],
      agent: ["drafted:ready", "notes:hidden", "notes:ready"],
      openclaw: ["1password:not-ready", "weather:off"],
    },
  );
});

test("who a skill is from is what the console knows, never what the agent's record says", () => {
  // The agent sends a record that says ControlClaw installed it, with a hash that matches its files.
  const claim = { installed: { source: "controlclaw", id: "google-login-helper", version: null, hash: OTHER }, currentHash: OTHER };
  const groups = grouped([
    skill({ name: "google-login-helper", where: "managed", ...claim }),
    // A skill of the organization's by name, with other content: listed as theirs, and marked.
    skill({ name: "house-style", where: "managed", installed: { source: "template", id: "t/house-style", version: null, hash: OTHER }, currentHash: OTHER }),
    // One of ours by name with other content, and a record that says nothing changed.
    skill({ name: "apify-scraping", where: "managed", installed: { source: "controlclaw", id: "apify-scraping", version: null, hash: OTHER }, currentHash: OTHER }),
    // One of ours with no hash sent, and one whose folder can no longer be read as a skill.
    skill({ name: "agentmail", where: "managed" }),
    // A name of ours outside the managed folder is the agent's own.
    skill({ name: "apify-scraping", where: "workspace" }),
  ]);
  assert.deepEqual(names(groups), {
    controlclaw: ["agentmail:ready:changed", "apify-scraping:ready:changed"],
    organization: ["house-style:ready:changed"],
    agent: ["apify-scraping:ready", "google-login-helper:ready"],
    openclaw: [],
  });
  assert.equal("installed" in (parseSkillsReport({ skills: [skill({ where: "managed", ...claim })] })?.skills[0] ?? {}), false);
  assert.deepEqual(names(grouped([skill({ name: "agentmail", where: "managed", currentHash: null })])).controlclaw, ["agentmail:ready:changed"]);
  // A name every object has is no skill of anyone's.
  assert.deepEqual(names(grouped([skill({ name: "constructor", where: "managed", currentHash: HASH })])).agent, []);
});

test("the switch takes a skill name and nothing that could be more of a config path", () => {
  assert.equal(setSkillEnabledSchema.safeParse({ vmId: "v", name: "weather", enabled: false }).success, true);
  for (const name of ["a.b", "weather.enabled", "../x", "", "a b", "x".repeat(65), "constructor", "__proto__", "toString"]) assert.equal(setSkillEnabledSchema.safeParse({ vmId: "v", name, enabled: false }).success, false, name);
  assert.equal(setSkillEnabledSchema.safeParse({ vmId: "v", name: "weather", enabled: "false" }).success, false);
});

test("a skill the directory installed: listed under the organization, removable, and an earlier version is not a changed copy", () => {
  const managed = (name: string, currentHash: string | null) => ({ name, where: "managed" as const, enabled: true, eligible: true, missing: [], currentHash });
  const OLD = "c".repeat(64);
  const expected = { controlclaw: { agentmail: HASH }, organization: { "from-template": OTHER }, directory: { "house-style": { hash: HASH, known: [OLD, HASH] }, agentmail: { hash: OTHER, known: [OTHER] } } };
  const rows = Object.fromEntries(groupSkills([managed("house-style", HASH), managed("from-template", OTHER), managed("agentmail", HASH), managed("by-hand", HASH)], expected).flatMap((g) => g.skills.map((s) => [s.name, `${g.id}:${s.changed}:${s.removable}`])));
  // One of ours stays ours, whatever the directory's records say about its name.
  assert.deepEqual(rows, { "house-style": "organization:false:true", "from-template": "organization:false:false", agentmail: "controlclaw:false:false", "by-hand": "agent:false:false" });
  const state = (hash: string | null) => groupSkills([managed("house-style", hash)], expected)[1]!.skills[0]!.changed;
  assert.deepEqual([state(HASH), state(OLD), state("d".repeat(64)), state(null)], [false, false, true, true]);
  // The agent's own skill of that name, in its workspace, is the agent's and is not removable.
  const own = groupSkills([{ name: "house-style", where: "workspace", enabled: true, eligible: true, missing: [] }], expected);
  assert.deepEqual(own.map((g) => g.skills.map((s) => s.removable)), [[], [], [false], []]);
});

test("a newer version and a changed copy, as the agent's page is told: update, put back, both or neither", () => {
  const OLD = "c".repeat(64);
  const update = { skillId: "skl-abcdefgh12345678", has: 1, latest: 2 };
  const on = (hash: string | null, more: Record<string, unknown> = {}) =>
    groupSkills([{ name: "house-style", where: "managed", enabled: true, eligible: true, missing: [], currentHash: hash }], { controlclaw: {}, organization: {}, directory: { "house-style": { hash: HASH, known: [HASH, OLD], ...more } } })[1]!.skills[0]!;
  // As installed, and the organization has a newer one: an update, nothing to put back.
  assert.deepEqual([on(HASH, { update }).update, on(HASH, { update }).canRestore, on(HASH, { update }).changed], [update, false, false]);
  // Changed on the agent: it can be put back. With a newer version too, both are offered.
  assert.deepEqual([on("d".repeat(64)).canRestore, on("d".repeat(64)).update], [true, null]);
  assert.deepEqual([on("d".repeat(64), { update }).canRestore, on("d".repeat(64), { update }).update], [true, update]);
  // An earlier version of the same skill is not a change of the agent's: no put back.
  assert.equal(on(OLD).canRestore, false);
  // Deleted from the organization's skills: said, and neither an update nor a put back is offered, changed or not.
  assert.deepEqual([on("d".repeat(64), { update, deleted: true }).deleted, on("d".repeat(64), { update, deleted: true }).canRestore, on("d".repeat(64), { update, deleted: true }).update], [true, false, null]);
  // A skill that is not the directory's (a template's, ControlClaw's) has neither.
  const template = groupSkills([{ name: "playbook", where: "managed", enabled: true, eligible: true, missing: [], currentHash: OTHER }], { controlclaw: {}, organization: { playbook: HASH } })[1]!.skills[0]!;
  assert.deepEqual([template.changed, template.canRestore, template.update], [true, false, null]);

  // Notes: the update is said for a set the console put there, not for one a template carries or the agent wrote.
  const rows = notesRows([{ name: "handbook", hash: HASH }, { name: "glossary", hash: HASH }, { name: "mine", hash: HASH }], { organization: { handbook: HASH }, template: { glossary: HASH }, updates: { handbook: update, glossary: update, mine: update } });
  assert.deepEqual(rows.map((r) => [r.name, r.update?.latest ?? null]), [["glossary", null], ["handbook", 2], ["mine", null]]);
  // A locked disk: nothing is offered.
  assert.deepEqual(notesRows([], { organization: { handbook: HASH }, template: {}, updates: { handbook: update } }, true).map((r) => [r.state, r.update]), [["locked", null]]);
});

test("a skill the agent wrote can be saved only when it is in the workspace's own skills folder, and is nobody else's", () => {
  const rows = (skill: Record<string, unknown>, expected = {}) => groupSkills([{ enabled: true, eligible: true, missing: [], ...skill } as never], { controlclaw: {}, organization: {}, ...expected }).flatMap((g) => g.skills);
  assert.equal(rows({ name: "invoice-follow-up", where: "workspace", own: true })[0]!.savable, true);
  // Kept in some other folder (the agent reports no `own`), in the Workshop, managed, or OpenClaw's: not offered.
  assert.equal(rows({ name: "invoice-follow-up", where: "workspace" })[0]!.savable, false);
  assert.equal(rows({ name: "draft-skill", where: "workshop", own: true })[0]!.savable, false);
  assert.equal(rows({ name: "weather", where: "openclaw" })[0]!.savable, false);
  assert.equal(rows({ name: "house-style", where: "managed", currentHash: HASH }, { directory: { "house-style": { hash: HASH, known: [HASH] } } })[0]!.savable, false);
  // What an agent says about `own` is a flag or nothing.
  assert.equal(parseSkillsReport({ at: "2026-10-12T08:00:00.000Z", truncated: false, skills: [skill({ name: "x-skill", where: "workspace", own: "yes" })] })!.skills[0]!.own, undefined);
});
