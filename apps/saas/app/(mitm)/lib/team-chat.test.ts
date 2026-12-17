/**
 * Unit tests for Team chat's pure parts: the view, the status line, who may do what, the beat
 * section's parsing, and the Open refusal. No database.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/team-chat.test.ts"
 */
import assert from "node:assert/strict";
import { hasPermission } from "@/lib/permissions";
import { openRefusal, intentName } from "@/app/(vm)/lib/open-link.server";
import { navItemsFor, CONSOLE_PRIMARY } from "@/app/(dashboard)/components/console-nav";
import { CHANNEL_CATALOG, channelName } from "@/app/(channels)/lib/channels.schema";
import { buildTeamChatView, teamChatAgentTone, teamChatStatusLine, type TeamChatRowLike } from "./team-chat.schema";
import { firewallHeartbeatSchema } from "./firewall.schema";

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

const now = new Date("2026-10-04T12:00:00Z");
const fresh = new Date(now.getTime() - 5_000);
const row: TeamChatRowLike = {
  desired: true,
  state: "running",
  message: null,
  pending: null,
  agents: [
    { vmId: "a1", status: "connected", error: null, at: now.toISOString() },
    { vmId: "a2", status: "failed", error: "plugin install failed", at: now.toISOString() },
    { vmId: "other-org", status: "connected", error: null, at: now.toISOString() },
  ],
};
const base = {
  row,
  firewall: { access: { teamChat: true }, lastSeenAt: fresh },
  names: new Map([
    ["a1", "Ada"],
    ["a2", "Grace"],
  ]),
  canManage: true,
  pending: null,
  reachableMs: 30_000,
  now,
};

t("the view names the org's agents and drops the ones it does not know", () => {
  const v = buildTeamChatView(base);
  assert.deepEqual(
    v.agents.map((a) => [a.name, a.status]),
    [
      ["Ada", "connected"],
      ["Grace", "failed"],
    ],
  );
  assert.equal(v.agents[1].error, "plugin install failed");
  assert.equal(v.supported, true);
  assert.equal(v.reachable, true);
  assert.equal(v.codePending, false);
});

t("no row reads as off; an old firewall is not supported; a silent one is not reachable", () => {
  const v = buildTeamChatView({ ...base, row: null, firewall: { access: { teamChat: false }, lastSeenAt: new Date(now.getTime() - 60_000) } });
  assert.equal(v.desired, false);
  assert.equal(v.state, "off");
  assert.deepEqual(v.agents, []);
  assert.equal(v.supported, false);
  assert.equal(v.reachable, false);
  assert.equal(buildTeamChatView({ ...base, firewall: null }).hasFirewall, false);
});

t("a code is pending from our change row, or from the beat until it expires", () => {
  const change = { id: "c", vmId: "fw", summary: "s", status: "awaiting_code" as const, tofu: false, sentVia: null, attemptsLeft: 5, expiresAt: null, error: null, createdAt: now.toISOString(), stuck: false };
  assert.equal(buildTeamChatView({ ...base, pending: change }).codePending, true);
  assert.equal(buildTeamChatView({ ...base, row: { ...row, pending: { changeId: "c", expiresAt: new Date(now.getTime() + 60_000).toISOString() } } }).codePending, true);
  assert.equal(buildTeamChatView({ ...base, row: { ...row, pending: { changeId: "c", expiresAt: new Date(now.getTime() - 1).toISOString() } } }).codePending, false);
});

t("a member never gets the change for the code dialog", () => {
  const change = { id: "c", vmId: "fw", summary: "s", status: "awaiting_code" as const, tofu: false, sentVia: null, attemptsLeft: 5, expiresAt: null, error: null, createdAt: now.toISOString(), stuck: false };
  const v = buildTeamChatView({ ...base, canManage: false, pending: change });
  assert.equal(v.pending, null);
  assert.equal(v.canManage, false);
});

t("the status line says what the person can act on", () => {
  const v = buildTeamChatView(base);
  assert.equal(teamChatStatusLine(v).tone, "ok");
  assert.equal(teamChatStatusLine({ ...v, desired: false, supported: false }).text, "Update your firewall to use Team chat.");
  assert.match(teamChatStatusLine({ ...v, state: "failed", message: "volume locked" }).text, /volume locked/);
  assert.equal(teamChatStatusLine({ ...v, state: "starting" }).tone, "warn");
  assert.equal(teamChatStatusLine({ ...v, codePending: true }).text, "Waiting for the code your firewall sent.");
  assert.equal(teamChatAgentTone("connected"), "allow");
  assert.equal(teamChatAgentTone("failed"), "block");
  assert.equal(teamChatAgentTone(null), "ask");
});

t("every role opens Team chat; only owners and admins turn it on", () => {
  for (const role of ["owner", "admin", "member"] as const) assert.equal(hasPermission(role, "openTeamChat"), true, role);
  assert.equal(hasPermission("member", "manageFirewall"), false);
  assert.ok(navItemsFor(CONSOLE_PRIMARY, "member").some((i) => i.href === "/dashboard/team-chat"));
});

t("Team chat is in the catalog as an automatic channel, not a connection type", () => {
  const entry = CHANNEL_CATALOG.find((c) => c.type === "clickclack");
  assert.equal(entry?.automatic, true);
  assert.equal(entry?.name, "Team chat");
  assert.equal(channelName("telegram"), "Telegram");
});

t("the beat section is parsed strictly, unknown keys stripped, and a bad one dropped", () => {
  const section = {
    enabled: true,
    state: "running",
    message: null,
    pending: null,
    agents: [{ vmId: "a1", status: "connected", error: null, at: now.toISOString(), token: "ccb_secret" }],
    rooms: ["#secret-room"],
  };
  const beat = firewallHeartbeatSchema.parse({ proxy: "active", team_chat: section });
  assert.deepEqual(beat.team_chat, { enabled: true, state: "running", message: null, pending: null, agents: [{ vmId: "a1", status: "connected", error: null, at: now.toISOString() }] });
  const tooMany = { ...section, agents: Array.from({ length: 201 }, (_, i) => ({ vmId: `a${i}`, status: "connected", error: null, at: "x" })) };
  const dropped = firewallHeartbeatSchema.parse({ proxy: "active", team_chat: tooMany });
  assert.equal(dropped.team_chat, undefined, "the rest of the beat still parses");
  assert.equal(firewallHeartbeatSchema.parse({ proxy: "active", team_chat: { ...section, state: "exploded" } }).team_chat, undefined);
  assert.equal(firewallHeartbeatSchema.parse({ proxy: "active", team_chat: { ...section, message: "x".repeat(301) } }).team_chat, undefined);
});

t("openRefusal for team-chat checks only the firewall", () => {
  const box = { secured: false, software: null };
  const ok = { access: { at: "", open: true, teamChat: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 }, lastSeenAt: fresh };
  assert.equal(openRefusal(box, ok, "team-chat", now), null, "the agent-box checks do not apply");
  assert.match(openRefusal(box, null, "team-chat", now)!.message, /no firewall/);
  assert.match(openRefusal(box, { ...ok, access: { ...ok.access, teamChat: false } }, "team-chat", now)!.message, /Update your firewall/);
  assert.match(openRefusal(box, { ...ok, access: { ...ok.access, open: false } }, "team-chat", now)!.message, /Update your firewall/);
  assert.match(openRefusal(box, { ...ok, lastSeenAt: new Date(now.getTime() - 3 * 60_000) }, "team-chat", now)!.message, /isn't answering/);
  // And the other destinations are unchanged: an unsecured agent still cannot be opened.
  assert.match(openRefusal(box, ok, "chat", now)!.message, /no firewall/);
});

t("the intent's name claim is trimmed, capped and null when empty", () => {
  assert.equal(intentName("  Ada Lovelace "), "Ada Lovelace");
  assert.equal(intentName("x".repeat(100))?.length, 80);
  assert.equal(intentName("   "), null);
  assert.equal(intentName(null), null);
});

console.log(fails === 0 ? "\nAll team chat tests passed" : `\n${fails} test(s) failed`);
process.exit(fails === 0 ? 0 : 1);
