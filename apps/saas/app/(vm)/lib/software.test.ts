/**
 * Parsing what a box says it is running, and deciding whether it is worth a write.
 * Run: npx tsx "app/(vm)/lib/software.test.ts"
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { VmSoftware } from "@/lib/db/schema/vm";
import {
  agentBuildLabel,
  hasReported,
  parseBoxSoftware,
  reportedMeetingsOff,
  releaseLabel,
  releaseTitle,
  shortCommit,
  featuresChanged,
  softwareChanged,
  softwareDate,
  softwareView,
} from "./software.schema";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

const AGENT = { version: "0.1.0", commit: "6297c00", builtAt: "2026-09-18T10:00:00Z" };
const RELEASE = { commit: "8ae4a29406707fc8510c7027356e374a3b19f1c1", commitDate: "2026-09-19T08:11:00Z", installedAt: "2026-09-19T09:02:44Z" };
const FULL: VmSoftware = { agent: AGENT, release: RELEASE, openclaw: "2026.9.14" };

// ---- parsing ----
t("Meetings page capability survives the console report filter", () => {
  assert.deepEqual(parseBoxSoftware({ ...FULL, features: ["open_v1", "meetings_page"] })?.features, ["open_v1", "meetings_page"]);
  assert.deepEqual(parseBoxSoftware({ ...FULL, features: ["console_mcp"] })?.features, ["console_mcp"]);
});

t("features: open_v1 is kept, a name this control plane does not know is dropped", () => {
  assert.deepEqual(parseBoxSoftware({ agent: AGENT, release: RELEASE, openclaw: "2026.9.14", features: ["open_v1", "root_shell"] }), { ...FULL, features: ["open_v1"] });
  assert.deepEqual(parseBoxSoftware({ agent: AGENT, release: RELEASE, openclaw: "2026.9.14", features: [] }), FULL);
});

t("features: which build runs (rust_runtime) and a fallback to Node (runtime_fallback) are kept", () => {
  assert.deepEqual(parseBoxSoftware({ ...FULL, features: ["rust_runtime", "runtime_fallback"] })?.features, ["rust_runtime", "runtime_fallback"]);
});

t("a box that only gained a feature has the same version, but its features changed", () => {
  const next = { ...FULL, features: ["open_v1"] };
  assert.equal(softwareChanged(FULL, next), false);
  assert.equal(featuresChanged(FULL, next), true);
  assert.equal(featuresChanged(next, { ...FULL, features: ["open_v1"] }), false);
});

t("a full report from an agent box comes through unchanged", () => {
  assert.deepEqual(parseBoxSoftware({ agent: AGENT, release: RELEASE, openclaw: "2026.9.14" }), FULL);
});

t("a firewall's report (no openclaw) is filled in as null, not dropped", () => {
  assert.deepEqual(parseBoxSoftware({ agent: AGENT, release: RELEASE }), { agent: AGENT, release: RELEASE, openclaw: null });
});

t("a box with no release file still reports its daemon build", () => {
  assert.deepEqual(parseBoxSoftware({ agent: AGENT, release: null }), { agent: AGENT, release: null, openclaw: null });
});

t("an empty report is nothing, not three blank lines", () => {
  // A box that said nothing must read as "not reported", or the console draws a Software section
  // with three empty values in it.
  assert.equal(parseBoxSoftware({}), null);
  assert.equal(parseBoxSoftware({ agent: null, release: null, openclaw: null }), null);
});

t("a report that is not an object is rejected", () => {
  assert.equal(parseBoxSoftware(undefined), null);
  assert.equal(parseBoxSoftware(null), null);
  assert.equal(parseBoxSoftware("8ae4a29"), null);
  assert.equal(parseBoxSoftware([RELEASE]), null);
});

t("a half-filled release is rejected rather than stored half-empty", () => {
  assert.equal(parseBoxSoftware({ release: { commit: "8ae4a29" } }), null);
});

t("a field of the wrong type is rejected", () => {
  assert.equal(parseBoxSoftware({ agent: { version: 1, commit: "x", builtAt: "y" } }), null);
});

t("a box cannot push a megabyte through this field", () => {
  assert.equal(parseBoxSoftware({ openclaw: "x".repeat(65) }), null);
  assert.deepEqual(parseBoxSoftware({ openclaw: "x".repeat(64) })?.openclaw, "x".repeat(64));
});

t("keys the control plane does not know about are dropped", () => {
  const parsed = parseBoxSoftware({ agent: AGENT, release: RELEASE, openclaw: "2026.9.14", extra: "x".repeat(9999) });
  assert.deepEqual(parsed, FULL);
});

// ---- only when it changed ----

t("nothing stored means the first report is a change", () => {
  assert.equal(softwareChanged(null, FULL), true);
  assert.equal(softwareChanged(undefined, FULL), true);
});

t("the same report again is not a change", () => {
  // The firewall sends this every five seconds; a false positive here is a write per beat.
  assert.equal(softwareChanged(FULL, { ...FULL }), false);
  assert.equal(softwareChanged(FULL, parseBoxSoftware({ agent: AGENT, release: RELEASE, openclaw: "2026.9.14" })!), false);
});

t("a new release commit is a change", () => {
  assert.equal(softwareChanged(FULL, { ...FULL, release: { ...RELEASE, commit: "0000000" } }), true);
});

t("re-installing the same commit is a change, because the install time moved", () => {
  assert.equal(softwareChanged(FULL, { ...FULL, release: { ...RELEASE, installedAt: "2026-09-20T09:02:44Z" } }), true);
});

t("a new daemon build is a change", () => {
  assert.equal(softwareChanged(FULL, { ...FULL, agent: { ...AGENT, commit: "abcdef0" } }), true);
});

t("a new OpenClaw version is a change", () => {
  assert.equal(softwareChanged(FULL, { ...FULL, openclaw: "2026.10.1" }), true);
});

t("losing a part is a change", () => {
  assert.equal(softwareChanged(FULL, { ...FULL, release: null }), true);
  assert.equal(softwareChanged({ ...FULL, release: null }, FULL), true);
});

// ---- what the page shows ----

t("nothing stored renders as nothing", () => {
  assert.equal(softwareView(null, null), null);
});

t("a box that could only name its OpenClaw version has still reported", () => {
  // parseBoxSoftware keeps a report with ANY of the three parts, so the render gate has to accept
  // the same set. Gating on release-or-agent told such a box it "was created before versions were
  // tracked" and to update it — wrong, and updating would not have changed what it says.
  const view = softwareView(parseBoxSoftware({ openclaw: "2026.9.14" }), new Date())!;
  assert.equal(hasReported(view), true);
});

t("only a release, or only a daemon build, is still a report", () => {
  assert.equal(hasReported(softwareView(parseBoxSoftware({ release: RELEASE }), new Date())), true);
  assert.equal(hasReported(softwareView(parseBoxSoftware({ agent: AGENT }), new Date())), true);
});

t("what a vm-agent reports about meetings: off, on, or nothing when it does not check", () => {
  assert.equal(reportedMeetingsOff(["meet_check", "meetings_off"]), true);
  assert.equal(reportedMeetingsOff(["meet_check"]), false);
  assert.equal(reportedMeetingsOff(["meetings_page", "meetings_off"]), undefined);
  assert.equal(reportedMeetingsOff(null), undefined);
});

t("meetings off is what a vm-agent that checks says, and absent when it does not check", () => {
  const view = (features: string[]) => softwareView(parseBoxSoftware({ openclaw: "2026.12.6", features }), new Date())!;
  assert.equal(view(["meet_check", "meetings_off"]).meetingsOff, true);
  assert.equal(view(["meet_check"]).meetingsOff, false);
  assert.equal("meetingsOff" in view(["meetings_page"]), false);
  assert.equal("meetingsOff" in view(["meetings_off"]), false, "not without meet_check");
});

t("a box that never reported has not reported", () => {
  assert.equal(hasReported(null), false);
  assert.equal(hasReported(undefined), false);
  assert.equal(hasReported(softwareView(parseBoxSoftware({}), new Date())), false);
});

t("the view carries a short commit alongside the full one", () => {
  const view = softwareView(FULL, new Date("2026-09-19T09:03:00Z"))!;
  assert.equal(view.release?.shortCommit, "8ae4a29");
  assert.equal(view.release?.commit, RELEASE.commit);
  assert.equal(view.reportedAt, "2026-09-19T09:03:00.000Z");
});

t("a commit that is not a SHA is shown as the box sent it", () => {
  // The box's word, not ours: truncating "main" to "main" is right, and inventing a SHA is not.
  assert.equal(shortCommit("main"), "main");
  assert.equal(shortCommit("8ae4a29406707fc8510c7027356e374a3b19f1c1"), "8ae4a29");
});

t("dates are formatted in UTC, the same in Node and in the browser", () => {
  assert.equal(softwareDate("2026-09-19T08:11:00Z"), "19 Sep 2026");
});

t("a date that will not parse is shown rather than turned into Invalid Date", () => {
  assert.equal(softwareDate("last tuesday"), "last tuesday");
});

t("the two labels read as a person would say them", () => {
  const view = softwareView(FULL, new Date())!;
  // A box too old to report a version: its build date, never its commit (that is the tooltip).
  assert.equal(releaseLabel(view), "19 Sep build");
  assert.equal(releaseLabel(view, "1.0.0"), "1.0.0", "a name the console worked out wins over the date");
  assert.equal(releaseTitle(view), "Build 8ae4a29, 19 Sep 2026");
  assert.equal(agentBuildLabel(view), "daemon 0.1.0");
  const versioned = softwareView({ ...FULL, release: { ...FULL.release!, version: "1.4.0" } }, new Date())!;
  assert.equal(releaseLabel(versioned, "1.0.0"), "1.4.0", "what the box reports wins");
});

t("a release version is kept when it looks like one, dropped otherwise", () => {
  const ok = parseBoxSoftware({ ...FULL, release: { ...FULL.release!, version: "1.4.0" } });
  assert.equal(ok?.release?.version, "1.4.0");
  for (const version of ["1.4", "v1.4.0", 140, "x".repeat(500)]) {
    const parsed = parseBoxSoftware({ ...FULL, release: { ...FULL.release!, version } });
    assert.ok(parsed?.release, "the release itself is still reported");
    assert.equal("version" in parsed!.release!, false);
  }
  assert.equal("version" in parseBoxSoftware(FULL)!.release!, false, "an older box stores no version key");
});

t("a new version on the same commit is a change", () => {
  const before = parseBoxSoftware(FULL)!;
  const after = parseBoxSoftware({ ...FULL, release: { ...FULL.release!, version: "1.0.0" } })!;
  assert.equal(softwareChanged(before, after), true);
});

t("a long feature list never costs a box its report: names past any count are cut, odd entries dropped", () => {
  // What a real agent sent on 12 October 2026: 21 names, one more than the list used to take, and
  // its whole report was refused, so the console showed the software it had before its update.
  const many = ["speech_realtime", "speech_live", "speech_wake", "console_mcp", "doctor_v1", "logs_page", "whatsapp_page", "meetings_page", "phone_page", "phone_voice_edit", "meetings_autojoin", "meeting_followup", "templates", "templates_apply", "templates_org", "templates_review", "templates_capture", "skills_start", "skills_remove", "open_v1", "fw_tokens_bound"];
  const parsed = parseBoxSoftware({ ...FULL, features: many });
  assert.ok(parsed, "the report was refused");
  assert.ok(parsed.features?.includes("fw_tokens_bound") && parsed.features.includes("templates_capture"));
  // Kept, or the console would never know an agent asks for a confirmation code (template-code.server.ts).
  assert.deepEqual(parseBoxSoftware({ ...FULL, features: ["templates_code"] })?.features, ["templates_code"]);
  // Kept for the count that says when the vm-agent's old port can go (docs/ops/t-vmagent-port-3102.md).
  assert.deepEqual(parseBoxSoftware({ ...FULL, features: ["agent_port_3102"] })?.features, ["agent_port_3102"]);
  // Kept for the count of agents that still ask the console for their approvals directly.
  assert.deepEqual(parseBoxSoftware({ ...FULL, features: ["approvals_via_firewall"] })?.features, ["approvals_via_firewall"]);
  assert.equal(parsed.release?.commit, RELEASE.commit);
  // A name that is not a text, or is too long, is dropped on its own.
  assert.deepEqual(parseBoxSoftware({ ...FULL, features: ["open_v1", 7, "x".repeat(80), null] })?.features, ["open_v1"]);
  assert.ok(parseBoxSoftware({ ...FULL, features: Array.from({ length: 5000 }, (_, i) => `f${i}`) }));
});

t("a daemon built from an unknown commit says only its version", () => {
  const view = softwareView({ ...FULL, agent: { ...AGENT, commit: "unknown" } }, new Date())!;
  assert.equal(agentBuildLabel(view), "daemon 0.1.0");
});

/**
 * Every feature name the console reads from a box's software report, found by reading the code:
 * each `features.includes(...)` (also `features?.includes`), with constants and the two tables of
 * names resolved. Reads of the firewall's heartbeat (`beat.features`) are another list and another
 * parser, and are left out.
 */
function featuresTheConsoleReads(): Map<string, string> {
  const root = join(__dirname, "..", "..", "..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) files.push(path);
    }
  };
  for (const dir of ["app", "lib", "components"]) walk(join(root, dir));
  const sources = new Map(files.map((file) => [file, readFileSync(file, "utf8")]));
  // `export const X_FEATURE = "name"`, wherever it is.
  // A name declared twice with two values is not one this scan can resolve: it is left out here, and a read by it fails the test below.
  const declared = new Map<string, Set<string>>();
  for (const text of sources.values()) for (const m of text.matchAll(/const ([A-Z][A-Z0-9_]*) = "([a-z0-9_]+)"/g)) declared.set(m[1]!, (declared.get(m[1]!) ?? new Set()).add(m[2]!));
  const constants = new Map([...declared].filter(([, values]) => values.size === 1).map(([name, values]) => [name, [...values][0]!]));
  const found = new Map<string, string>();
  const unresolved: string[] = [];
  for (const [file, text] of sources) {
    const at = file.slice(root.length + 1);
    for (const line of text.split("\n")) {
      if (/\bbeat\.features/.test(line)) continue;
      for (const m of line.matchAll(/features\)?\??\.includes\(([^)]*)\)/g)) {
        const arg = m[1]!.trim();
        const literal = /^"([a-z0-9_]+)"$/.exec(arg)?.[1];
        if (literal) found.set(literal, at);
        else if (constants.has(arg)) found.set(constants.get(arg)!, at);
        // The speech families, one feature each (`speech.ts`).
        else if (arg === "`speech_${f}`") for (const f of ["realtime", "live"]) found.set(`speech_${f}`, at);
        // What a box must serve for each Open destination (`open-link.server.ts`, `BOX_NEEDS`).
        else if (arg === "needs") for (const n of [...(/const BOX_NEEDS[^=]*= \{([^}]*)\}/.exec(text)?.[1] ?? "").matchAll(/"([a-z0-9_]+)"/g)]) found.set(n[1]!, at);
        else unresolved.push(`${at}: features.includes(${arg})`);
      }
    }
  }
  assert.deepEqual(unresolved, [], "a feature is read by a name this test cannot resolve: teach it the name");
  return found;
}

t("every feature the console reads from a box's report survives the report's parser", () => {
  const read = featuresTheConsoleReads();
  // The reads this test must find, so it cannot pass by finding nothing.
  for (const name of ["templates_org", "open_v1", "logs_page", "speech_live", "console_mcp", "skills_start", "notes_start"]) assert.ok(read.has(name), `the test no longer finds the read of ${name}`);
  const dropped = [...read].filter(([name]) => !parseBoxSoftware({ agent: AGENT, features: [name] })?.features?.includes(name)).map(([name, file]) => `${name} (read in ${file})`);
  assert.deepEqual(dropped, [], "read by the console and dropped by parseBoxSoftware: add the name to KNOWN_FEATURES");
});

t("a new agent's report says it can start with skills and notes, and the parser keeps both", () => {
  const parsed = parseBoxSoftware({ agent: AGENT, features: ["templates", "skills_start", "skills_remove", "notes_start", "not_a_feature"] });
  assert.deepEqual(parsed?.features, ["templates", "skills_start", "skills_remove", "notes_start"]);
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
