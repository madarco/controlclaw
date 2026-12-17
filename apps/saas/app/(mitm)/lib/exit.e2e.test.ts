/**
 * DB-backed test for the residential exit on the control plane: the change round trip, the rule
 * guards, what the box pulls, what the heartbeat writes back, and that no secret is ever kept.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/exit.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";

// The included exit mints its own credential; without a secret that path refuses outright.
process.env.EXIT_RELAY_TOKEN_SECRET ||= "e2e-exit-token-secret";
import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { llmCredential } from "@/lib/db/schema/llm";
import { egressRule, residentialExit, residentialExitChange } from "@/lib/db/schema/mitm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET as rulesGET } from "@/app/(vm)/api/vm-agent/egress-rules/route";
import { handoutNextCommand } from "./firewall-commands.server";
import { EXIT_RELAY_HOST } from "./exit-presets";
import {
  assertNoSwapOverlap,
  domainCovers,
  getOpenExitChange,
  loadExitView,
  onExitCommandResult,
  residentialFromBeat,
  runCancelExit,
  runConnectExit,
  runRemoveExit,
  runUpdateExitSettings,
  ensureIncludedExitCarriesCountry,
  swapDomainsFor,
} from "./exit.server";

let ORG = "";
let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
    if (process.env.TRACE) console.log((e as Error).stack);
  }
}

const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();
const tag = cuid().slice(0, 8);
const admin = { userId: "test-user-admin", memberRole: "admin" as const };
const member = { userId: "test-user-member", memberRole: "member" as const };
const PASSWORD = "sup3r-secret-proxy-pw";

/** The firewall row the settle/heartbeat functions take. Only its id and org are ever read. */
const box = () => ({ id: mitmId, organizationId: ORG }) as never;

/** What the box actually pulls from `/api/vm-agent/egress-rules`. */
async function pullRules(jwt: string): Promise<Array<Record<string, unknown>>> {
  const res = await rulesGET(new Request("http://x/api/vm-agent/egress-rules", { headers: { authorization: `Bearer ${jwt}` } }));
  return ((await res.json()) as { rules: Array<Record<string, unknown>> }).rules;
}

const CONNECT = {
  provider: "oxylabs",
  scheme: "http" as const,
  host: "pr.oxylabs.io",
  port: 7777,
  username: "acme-scraper",
  password: PASSWORD,
  usernameTemplate: "customer-{username}[-sessid-{session}]",
  passwordTemplate: "{password}",
  sticky: true,
};

async function takeCommand(): Promise<{ action: string; payload: Record<string, unknown> }> {
  const c = await handoutNextCommand(mitmId, new Date());
  assert.ok(c, "expected a queued command");
  return { action: c.action, payload: c.payload };
}

async function main() {
  ORG = await createThrowawayOrg("exit");
  console.log(`== setup under ${ORG} ==`);
  await db.insert(vm).values({
    id: mitmId, organizationId: ORG, name: `mitm-exit-${tag}`, provider: "hetzner", status: "running",
    role: "mitm", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: mitmKeys.publicKey,
  });
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  let changeId = "";

  await check("nothing is configured to start with", async () => {
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.configured, false);
    assert.equal(v.hasFirewall, true);
    assert.equal(v.canManage, true);
  });

  await check("a member cannot connect one", async () => {
    await assert.rejects(() => runConnectExit(ORG, member, CONNECT), /Insufficient permissions/);
  });

  await check("connecting queues the account for the firewall, password and all", async () => {
    ({ changeId } = await runConnectExit(ORG, admin, CONNECT));
    const c = await takeCommand();
    assert.equal(c.action, "exit.propose");
    assert.equal(c.payload.kind, "add");
    assert.equal(c.payload.host, "pr.oxylabs.io");
    assert.equal(c.payload.usernameTemplate, CONNECT.usernameTemplate);
    // The secret half is merged into the hand-out (flat, as `handoutNextCommand` spreads it) and
    // wiped from the row in the same update.
    assert.equal(c.payload.password, PASSWORD);
    assert.equal(c.payload.username, CONNECT.username);
  });

  await check("and the control plane keeps no trace of the password", async () => {
    const change = (await db.query.residentialExitChange.findFirst({ where: eq(residentialExitChange.id, changeId) }))!;
    assert.equal(JSON.stringify(change).includes(PASSWORD), false, "the password is on the change row");
    assert.equal((change.desired as Record<string, unknown>).usernameHint, "acme-scr…", "only a hint of the account name is kept");
    assert.equal((change.desired as Record<string, unknown>).capBytes, 5 * 1024 ** 3, "a first connect gets the default ceiling");
    const cmd = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.mitmVmId, mitmId) }))!;
    assert.equal(cmd.payloadCiphertext, null, "the handed-out command still holds the secret");
    assert.equal(JSON.stringify(cmd.payload).includes(PASSWORD), false);
  });

  await check("a connect still in flight is NOT an exit yet", async () => {
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.configured, false, "the console offered an exit the firewall had not confirmed");
    assert.equal(await db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, ORG) }), undefined);
  });

  await check("the firewall's own wording replaces the console's when it asks for a code", async () => {
    await onExitCommandResult({ id: mitmId, organizationId: ORG } as never, {
      action: "exit.propose",
      payload: { changeId },
      result: { ok: true, status: "awaiting_code", message: "", data: { summary: "Send some sites out through Oxylabs (acme-scr…) instead of your firewall", sentVia: "telegram:Marco", attemptsLeft: 5, expiresAt: new Date(Date.now() + 600_000).toISOString() } },
    });
    const change = (await getOpenExitChange(ORG))!;
    assert.equal(change.status, "awaiting_code");
    assert.equal(change.sentVia, "telegram:Marco");
    assert.match(change.summary, /Oxylabs/);
  });

  await check("applying it turns the exit on", async () => {
    await onExitCommandResult({ id: mitmId, organizationId: ORG } as never, {
      action: "exit.confirm",
      payload: { changeId },
      result: { ok: true, status: "applied", message: "", data: { configured: true, sticky: true, reachable: true, exitIp: "98.42.1.7" } },
    });
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.configured, true);
    assert.equal(v.state, "active");
    assert.equal(v.providerName, "Oxylabs");
    assert.equal(v.sticky, true);
  });

  await check("the heartbeat is what says whether it works and from where", async () => {
    await residentialFromBeat({ id: mitmId, organizationId: ORG } as never, {
      residential: {
        configured: true, sticky: true, hint: "acme-scr…", cap_bytes: 5 * 1024 ** 3,
        last_check: { at: Math.floor(Date.now() / 1000), ok: true, exit_ip: "98.42.1.7", error: null },
        usage: { month: "2026-09", bytes_in: 1_500_000, bytes_out: 400_000 },
      },
    });
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.check?.ok, true);
    assert.equal(v.check?.exitIp, "98.42.1.7");
    assert.equal(v.usage.bytesIn, 1_500_000);
    assert.equal(v.usage.month, "2026-09");
  });

  await check("a beat that says nothing about the exit does not wipe what it said", async () => {
    await residentialFromBeat({ id: mitmId, organizationId: ORG } as never, {});
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.check?.exitIp, "98.42.1.7");
  });

  await check("a cancelled first connect leaves nothing behind", async () => {
    const { changeId: doomed } = await runConnectExit(ORG, admin, { ...CONNECT, host: "wrong.example" });
    await takeCommand();
    await runCancelExit(ORG, admin, doomed);
    await takeCommand(); // the exit.cancel that goes to the firewall
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.configured, true, "the exit that WAS confirmed is untouched");
    assert.equal(v.host, "pr.oxylabs.io", "a cancelled change must not rewrite the live account");
  });

  await check("a failed settings change does not mark the exit broken", async () => {
    const { changeId: settingsId } = await runUpdateExitSettings(ORG, admin, { sticky: false });
    await takeCommand();
    await onExitCommandResult({ id: mitmId, organizationId: ORG } as never, {
      action: "exit.propose",
      payload: { changeId: settingsId },
      result: { ok: false, status: "failed", message: "the firewall said no", data: {} },
    });
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.state, "active", "a refused settings change painted the exit as failed");
    assert.equal(v.sticky, true, "and it must not have been applied either");
  });

  await check("a replace wipes the old account's check and byte totals", async () => {
    const { changeId: replaceId } = await runConnectExit(ORG, admin, { ...CONNECT, provider: "iproyal", host: "geo.iproyal.com", port: 12321, username: "other-account" });
    await takeCommand();
    await onExitCommandResult({ id: mitmId, organizationId: ORG } as never, {
      action: "exit.confirm",
      payload: { changeId: replaceId },
      result: { ok: true, status: "applied", message: "", data: { configured: true } },
    });
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.host, "geo.iproyal.com");
    assert.equal(v.check, null, "the previous account's reachability was shown against the new one");
    assert.equal(v.usage.bytesIn, 0, "and so were its bytes, against the new one's cap");
  });

  // ---- the rules ----
  const ruleId = cuid();
  await check("a rule can be marked residential and the box is told", async () => {
    await db.insert(egressRule).values({
      id: ruleId, organizationId: ORG, name: "scrape", matchDomain: "*.shop.test",
      effect: "allow", exit: "residential", priority: 10, enabled: true,
    });
    const res = await rulesGET(new Request("http://x/api/vm-agent/egress-rules", { headers: { authorization: `Bearer ${token}` } }));
    const { rules } = (await res.json()) as { rules: Array<Record<string, unknown>> };
    const rule = rules.find((r) => r.name === "scrape")!;
    assert.equal(rule.exit, "residential");
  });

  await check("an ordinary rule carries no exit at all", async () => {
    await db.insert(egressRule).values({
      id: cuid(), organizationId: ORG, name: "github", matchDomain: "api.github.com", effect: "allow", priority: 20, enabled: true,
    });
    const res = await rulesGET(new Request("http://x/api/vm-agent/egress-rules", { headers: { authorization: `Bearer ${token}` } }));
    const { rules } = (await res.json()) as { rules: Array<Record<string, unknown>> };
    assert.equal("exit" in rules.find((r) => r.name === "github")!, false);
  });

  await check("the card counts the rules that would break if it were removed", async () => {
    assert.equal((await loadExitView(ORG, "admin")).ruleCount, 1);
  });

  await check("a domain whose key the firewall swaps is refused", async () => {
    await db.insert(llmCredential).values({
      id: cuid(), organizationId: ORG, provider: "anthropic", kind: "api_key", hint: "…abcd",
      placeholder: "sk-cc-x", state: "active", isDefault: true,
    });
    assert.deepEqual(await swapDomainsFor(ORG), ["api.anthropic.com"]);
    // Both the exact host and a wildcard that swallows it.
    assert.equal(domainCovers("api.anthropic.com", "api.anthropic.com"), true);
    assert.equal(domainCovers("*.anthropic.com", "api.anthropic.com"), true);
    assert.equal(domainCovers("*", "api.anthropic.com"), true);
    assert.equal(domainCovers("*.shop.test", "api.anthropic.com"), false);
    // The guard itself: a rule over that host, or over anything that swallows it, is refused
    // rather than quietly downgraded — a relayed flow cannot have a key swapped into it, so the
    // agent's call would fail with a placeholder in its hand.
    await assert.rejects(() => assertNoSwapOverlap(ORG, "api.anthropic.com"), /swaps in one of your keys/);
    await assert.rejects(() => assertNoSwapOverlap(ORG, "*.anthropic.com"), /swaps in one of your keys/);
    await assert.rejects(() => assertNoSwapOverlap(ORG, "*"), /swaps in one of your keys/);
    await assertNoSwapOverlap(ORG, "*.shop.test"); // unrelated domains are fine
  });

  await check("removing it puts every rule back on the firewall", async () => {
    const { changeId: removeId } = await runRemoveExit(ORG, admin);
    await takeCommand();
    await onExitCommandResult({ id: mitmId, organizationId: ORG } as never, {
      action: "exit.propose",
      payload: { changeId: removeId },
      result: { ok: true, status: "applied", message: "", data: { configured: false } },
    });
    const v = await loadExitView(ORG, "admin");
    assert.equal(v.configured, false);
    const rule = (await db.query.egressRule.findFirst({ where: eq(egressRule.id, ruleId) }))!;
    assert.equal(rule.exit, "firewall", "a rule pointing at an exit that is gone would fail closed forever");
  });

  await check("settings need an exit to exist", async () => {
    await assert.rejects(() => runUpdateExitSettings(ORG, admin, { sticky: false }), /No residential exit/);
  });

  // ---- country (T-37) ----

  await check("a country travels with the account and lands on apply", async () => {
    const { changeId } = await runConnectExit(ORG, admin, {
      ...CONNECT,
      provider: "apify",
      username: "",
      usernameTemplate: "groups-RESIDENTIAL[,country-{country}][,session-{session}]",
      country: "de",
    });
    const cmd = await handoutNextCommand(mitmId, new Date());
    const payload = cmd!.payload as Record<string, unknown>;
    assert.equal(payload.country, "DE", "a lower-case code reaches the firewall uppercase");
    await onExitCommandResult(box(), { action: "exit.propose", payload: { changeId }, result: { ok: true, status: "applied", message: "", data: {} } });
    const view = await loadExitView(ORG, admin.memberRole);
    assert.equal(view.country, "DE");
    assert.equal(view.supportsCountry, true, "the card judged country support off the live templates");
    // Apify has no user name to give, so the console shows the provider and nothing else.
    assert.equal(view.usernameHint, null);
  });

  await check("a settings change moves the country, and one that says nothing leaves it", async () => {
    const moved = await runUpdateExitSettings(ORG, admin, { country: "US" });
    const cmd = await handoutNextCommand(mitmId, new Date());
    assert.equal((cmd!.payload as Record<string, unknown>).country, "US");
    const change = await getOpenExitChange(ORG, new Date(), moved.changeId);
    assert.match(change!.summary, /come out in/, `the code message said "${change!.summary}"`);
    await onExitCommandResult(box(), { action: "exit.propose", payload: { changeId: moved.changeId }, result: { ok: true, status: "applied", message: "", data: {} } });
    assert.equal((await loadExitView(ORG, admin.memberRole)).country, "US");

    const quiet = await runUpdateExitSettings(ORG, admin, { sticky: true });
    const quietCmd = await handoutNextCommand(mitmId, new Date());
    assert.ok(!("country" in (quietCmd!.payload as Record<string, unknown>)), "a sticky toggle carried a country it was not given");
    await onExitCommandResult(box(), { action: "exit.propose", payload: { changeId: quiet.changeId }, result: { ok: true, status: "applied", message: "", data: {} } });
    assert.equal((await loadExitView(ORG, admin.memberRole)).country, "US", "a sticky toggle wiped the country");
  });

  await check("a country is refused on an exit whose credential cannot carry one", async () => {
    await db.update(residentialExit).set({ usernameTemplate: "{username}", passwordTemplate: "{password}" }).where(eq(residentialExit.organizationId, ORG));
    await assert.rejects(() => runUpdateExitSettings(ORG, admin, { country: "FR" }), /no country/i);
    assert.equal((await loadExitView(ORG, admin.memberRole)).supportsCountry, false);
    await db
      .update(residentialExit)
      .set({ usernameTemplate: "groups-RESIDENTIAL[,country-{country}][,session-{session}]", passwordTemplate: "{password}" })
      .where(eq(residentialExit.organizationId, ORG));
  });

  await check("a rule's own country is what the box is told, and only on a residential rule", async () => {
    await db.update(egressRule).set({ exit: "residential", exitCountry: "GB" }).where(eq(egressRule.id, ruleId));
    let rules = await pullRules(token);
    assert.equal(rules.find((r) => r.name === "scrape")!.exit_country, "GB");

    // Back on the firewall: the choice is kept in the row, so flipping the exit on again does not
    // lose it, but it is not sent — the proxy would have nowhere to use it.
    await db.update(egressRule).set({ exit: "firewall" }).where(eq(egressRule.id, ruleId));
    rules = await pullRules(token);
    assert.ok(!("exit_country" in rules.find((r) => r.name === "scrape")!), "a firewall rule carried a country");
    const kept = await db.query.egressRule.findFirst({ where: eq(egressRule.id, ruleId) });
    assert.equal(kept!.exitCountry, "GB", "the rule's country was thrown away when it went back to the firewall");
    await db.update(egressRule).set({ exit: "residential" }).where(eq(egressRule.id, ruleId));
  });

  await check("an included exit from before countries is taught the new shape, credential intact", async () => {
    // The included exit's template lives in the firewall's own store. ControlClaw owns both ends
    // of that credential, so the shape can be corrected in place: no new token, no rotated salt,
    // nobody reconnecting anything.
    await db
      .update(residentialExit)
      .set({ provider: "controlclaw", usernameTemplate: "[session-{session}]", passwordTemplate: "{password}" })
      .where(eq(residentialExit.organizationId, ORG));
    assert.equal((await loadExitView(ORG, admin.memberRole)).supportsCountry, true, "the included exit hid a control it can always offer");

    const { changeId } = await runUpdateExitSettings(ORG, admin, { country: "FR" });
    const cmd = await handoutNextCommand(mitmId, new Date());
    const payload = cmd!.payload as Record<string, unknown>;
    assert.equal(payload.kind, "settings", "a shape fix minted a whole new credential");
    assert.equal(payload.country, "FR");
    const templates = payload.templates as Record<string, string>;
    assert.match(templates.usernameTemplate, /\{country\}/, "the box was not told the new shape");
    assert.ok(!("password" in payload), "a settings change carried a credential");

    await onExitCommandResult(box(), { action: "exit.propose", payload: { changeId }, result: { ok: true, status: "applied", message: "", data: {} } });
    const view = await loadExitView(ORG, admin.memberRole);
    assert.equal(view.country, "FR");
    assert.equal(view.provider, "controlclaw", "the included exit lost its provider on apply");
    assert.match((await db.query.residentialExit.findFirst({ where: eq(residentialExit.organizationId, ORG) }))!.usernameTemplate, /\{country\}/);
  });

  await check("a country on a single rule teaches the included exit too", async () => {
    // "First country use" is a rule as much as it is the Exit card, and a rule that fails closed
    // later with nothing on screen to explain it is the outcome this avoids.
    await db
      .update(residentialExit)
      .set({ provider: "controlclaw", usernameTemplate: "[session-{session}]", passwordTemplate: "{password}", country: null })
      .where(eq(residentialExit.organizationId, ORG));
    await db.delete(residentialExitChange).where(eq(residentialExitChange.organizationId, ORG));

    await ensureIncludedExitCarriesCountry(ORG, admin);
    const queued = await getOpenExitChange(ORG);
    assert.ok(queued, "setting a rule's country left the exit unable to carry one");
    const cmd = await handoutNextCommand(mitmId, new Date());
    assert.equal(cmd!.action, "exit.propose");
    assert.match(String(((cmd!.payload as Record<string, unknown>).templates as Record<string, string>).usernameTemplate), /\{country\}/);

    // Best effort: with a change already open it must not throw, because it is a side effect of
    // saving a rule.
    await ensureIncludedExitCarriesCountry(ORG, admin);

    await onExitCommandResult(box(), { action: "exit.propose", payload: { changeId: queued!.id }, result: { ok: true, status: "applied", message: "", data: {} } });
    // Now current, so it does nothing at all.
    await db.delete(residentialExitChange).where(eq(residentialExitChange.organizationId, ORG));
    await ensureIncludedExitCarriesCountry(ORG, admin);
    assert.equal(await getOpenExitChange(ORG), null, "an exit already carrying countries was changed again for nothing");
  });

  await check("the firewall's own country and observed country are mirrored back", async () => {
    await residentialFromBeat(box(), {
      residential: {
        configured: true, sticky: true, hint: null, cap_bytes: null, country: "US",
        last_check: { at: 1_700_000_500, ok: true, exit_ip: "72.1.2.3", exit_country: "US", error: null },
      },
    });
    const view = await loadExitView(ORG, admin.memberRole);
    assert.equal(view.country, "US");
    assert.equal(view.check!.exitCountry, "US", "the console cannot say whether the country took");
  });

  await db.delete(residentialExitChange).where(eq(residentialExitChange.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main().catch(async (e) => {
  console.error(e);
  if (ORG) await deleteThrowawayOrg(ORG).catch(() => undefined);
  process.exit(1);
});
