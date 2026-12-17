/**
 * DB-backed test for the web search control-plane logic: a key becomes a firewall command with the
 * key encrypted, results from the heartbeat move the rows, a new box gets a push, removing the key
 * puts the boxes back on the default provider.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(web-search)/lib/web-search.e2e.test.ts"
 *      (needs the local Postgres and SECRETS_ENCRYPTION_KEY)
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { webSearchAgentState, webSearchChange, webSearchCredential } from "@/lib/db/schema/web-search";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { POST as readyPOST } from "@/app/(vm)/api/vm-agent/ready/route";
import { queueWebSearchForget, runAddWebSearchKey, runCancelWebSearchChange, runConfirmWebSearchChange, runGetWebSearch, runGetWebSearchChange, runRemoveWebSearchKey } from "./web-search.server";

let ORG = "";
let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();
const ocKeys = generateEd25519Keypair();
const ocId = cuid();
const oc2Keys = generateEd25519Keypair();
const oc2Id = cuid();
const USER = "test-user-websearch";
const ADMIN = { userId: USER, memberRole: "admin" };
const TAVILY_KEY = "tvly-dev-abcdefghijklmnopqrstuvwx";
const BRAVE_KEY = "BSAabcdefghijklmnopqrstuvwxyz";

function req(url: string, body: unknown, token?: string): Request {
  return new Request(`http://x${url}`, {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function beat(results: unknown[] = []) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(req("/api/vm-agent/firewall", { proxy: "active", results }, token));
  assert.equal(res.status, 200);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

const change = async (id: string) => (await db.query.webSearchChange.findFirst({ where: eq(webSearchChange.id, id) }))!;
const cred = async () => db.query.webSearchCredential.findFirst({ where: eq(webSearchCredential.organizationId, ORG) });
const agentState = async (vmId: string) => db.query.webSearchAgentState.findFirst({ where: eq(webSearchAgentState.vmId, vmId) });
async function lastEvent(type: string) {
  const rows = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, type))).orderBy(desc(event.createdAt)).limit(1);
  return rows[0];
}
/** The one `search.*` command queued for the firewall, by action. */
async function command(id: string) {
  return (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, id) }))!;
}

async function main() {
  ORG = await createThrowawayOrg("websearch");
  console.log(`== setup: mitm + openclaw rows under ${ORG} ==`);
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-ws-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
    { id: ocId, organizationId: ORG, name: `ws-bot-${ocId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: ocKeys.publicKey, ...box },
  ]);

  await check("a fresh org is on the default provider and offers both paid ones", async () => {
    const v = await runGetWebSearch(ORG, "admin");
    assert.equal(v.credential, null);
    assert.equal(v.defaultProvider, "parallel-free");
    assert.deepEqual(
      v.providers.map((p) => p.provider),
      ["tavily", "brave"],
    );
    assert.equal(v.firewall.reachable, true);
    assert.equal(v.canManage, true);
    assert.deepEqual(v.agents.map((a) => a.provider), [null]);
  });

  await check("a read-only member sees the card but cannot manage it", async () => {
    const v = await runGetWebSearch(ORG, "member");
    assert.equal(v.canManage, false);
    await assert.rejects(runAddWebSearchKey(ORG, { userId: USER, memberRole: "member" }, { provider: "tavily", secret: TAVILY_KEY, replace: false }), /Insufficient/);
    assert.equal(await cred(), undefined);
  });

  await check("a key that does not look like the provider's is refused before anything is stored", async () => {
    await assert.rejects(runAddWebSearchKey(ORG, ADMIN, { provider: "tavily", secret: "not-a-tavily-key", replace: false }), /does not look like a Tavily/);
    await assert.rejects(runAddWebSearchKey(ORG, ADMIN, { provider: "brave", secret: TAVILY_KEY, replace: false }), /does not look like a Brave/);
    assert.equal(await cred(), undefined);
  });

  let changeId = "";
  let commandId = "";
  await check("adding the key queues search.propose with the key only as ciphertext", async () => {
    ({ changeId } = await runAddWebSearchKey(ORG, ADMIN, { provider: "tavily", secret: TAVILY_KEY, replace: false }));
    const c = await change(changeId);
    assert.equal(c.status, "queued");
    assert.equal(c.kind, "add");
    assert.equal(c.summary, "Add Tavily web search key (…tuvwx)".replace("tuvwx", TAVILY_KEY.slice(-4)));
    commandId = c.commandId!;
    const cmd = await command(commandId);
    assert.equal(cmd.action, "search.propose");
    assert.ok(cmd.payloadCiphertext);
    assert.ok(!JSON.stringify(cmd.payload).includes(TAVILY_KEY));
    assert.ok(!cmd.payloadCiphertext!.includes(TAVILY_KEY));
    assert.equal(cmd.payload.provider, "tavily");
    assert.deepEqual(cmd.payload.plugin, { id: "tavily", package: "@openclaw/tavily-plugin" });
    assert.equal(cmd.payload.baseUrl, "https://api.tavily.com");
    assert.equal(cmd.payload.defaultProvider, "parallel-free");
    assert.deepEqual(cmd.payload.swap, { matchDomain: "api.tavily.com", locations: ["header:authorization"] });
    assert.match(String(cmd.payload.placeholder), /^tvly-cc-[A-Za-z0-9]{12,}$/);
    assert.deepEqual(
      (cmd.payload.agents as Array<Record<string, unknown>>).map((a) => a.vmId),
      [ocId],
    );
    const row = (await cred())!;
    assert.equal(row.state, "pending");
    assert.equal(row.provider, "tavily");
    assert.equal(row.hint, `…${TAVILY_KEY.slice(-4)}`);
    assert.equal((await lastEvent("websearch.proposed"))?.actorUserId, USER);
  });

  await check("a second change while one is open is refused", async () => {
    await assert.rejects(runAddWebSearchKey(ORG, ADMIN, { provider: "brave", secret: BRAVE_KEY, replace: true }), /in progress/);
  });

  await check("the heartbeat hands the command out with the key decrypted, and wipes it", async () => {
    const h = await beat();
    assert.equal(h.command?.id, commandId);
    assert.deepEqual(h.command?.payload.secret, { apiKey: TAVILY_KEY });
    const cmd = await command(commandId);
    assert.equal(cmd.status, "sent");
    assert.equal(cmd.payloadCiphertext, null);
  });

  await check("an applied (first-use) result activates the key and records the box", async () => {
    await beat([
      { command_id: commandId, ok: true, status: "applied", message: "", data: { changeId, summary: "Use Tavily for web search (key …uvwx)", tofu: true, provider: "tavily", applied: [ocId], failed: [] } },
    ]);
    const c = await change(changeId);
    assert.equal(c.status, "applied");
    assert.equal(c.tofu, true);
    assert.equal(c.summary, "Use Tavily for web search (key …uvwx)");
    assert.equal((await cred())!.state, "active");
    assert.equal((await agentState(ocId))!.provider, "tavily");
    assert.equal((await agentState(ocId))!.state, "active");
    const ev = await lastEvent("websearch.applied");
    assert.equal((ev?.payload as { tofu: boolean }).tofu, true);
    const v = await runGetWebSearch(ORG, "admin");
    assert.equal(v.credential?.provider, "tavily");
    assert.deepEqual(v.agents.map((a) => a.provider), ["tavily"]);
  });

  await check("adding again without replace is refused and says which provider is in use", async () => {
    await assert.rejects(runAddWebSearchKey(ORG, ADMIN, { provider: "brave", secret: BRAVE_KEY, replace: false }), /already uses Tavily/);
  });

  // ---- switching provider, with a code ----
  let switchId = "";
  await check("switching to Brave keeps the Tavily row until it is applied, and names the plugin to clear", async () => {
    ({ changeId: switchId } = await runAddWebSearchKey(ORG, ADMIN, { provider: "brave", secret: BRAVE_KEY, replace: true }));
    const c = await change(switchId);
    assert.equal(c.kind, "replace");
    assert.equal(c.provider, "brave");
    const cmd = await command(c.commandId!);
    assert.equal(cmd.payload.replaces, "Tavily");
    assert.deepEqual(cmd.payload.remove, [{ id: "tavily" }]);
    assert.deepEqual(cmd.payload.config, { mode: "web" });
    // Until the firewall applies it, the console still shows what the boxes have.
    const row = (await cred())!;
    assert.equal(row.provider, "tavily");
    assert.equal(row.state, "active");
  });

  await check("the firewall asks for a code, and the wrong one keeps the change open", async () => {
    const cmd = await change(switchId);
    await beat();
    await beat([
      {
        command_id: cmd.commandId!,
        ok: true,
        status: "awaiting_code",
        message: "",
        data: { changeId: switchId, summary: "Switch web search from Tavily to Brave Search (key …wxyz)", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(), attemptsLeft: 5 },
      },
    ]);
    const c = await change(switchId);
    assert.equal(c.status, "awaiting_code");
    assert.equal(c.sentVia, "telegram:Marco");
    const v = await runGetWebSearch(ORG, "admin");
    assert.equal(v.pending?.status, "awaiting_code");

    await runConfirmWebSearchChange(ORG, ADMIN, switchId, "000000");
    const confirm = await beat();
    assert.equal(confirm.command?.action, "search.confirm");
    assert.deepEqual(confirm.command?.payload, { changeId: switchId, code: "000000" });
    await beat([{ command_id: confirm.command!.id, ok: false, status: "invalid_code", message: "Wrong code.", data: { changeId: switchId, attemptsLeft: 4 } }]);
    const still = await change(switchId);
    assert.equal(still.status, "awaiting_code");
    assert.equal(still.attemptsLeft, 4);
  });

  await check("the right code switches the provider and the hint", async () => {
    await runConfirmWebSearchChange(ORG, ADMIN, switchId, "123456");
    const confirm = await beat();
    await beat([
      {
        command_id: confirm.command!.id,
        ok: true,
        status: "applied",
        message: "",
        data: { changeId: switchId, summary: "Switch web search from Tavily to Brave Search (key …wxyz)", tofu: false, sentVia: "telegram:Marco", provider: "brave", applied: [ocId], failed: [] },
      },
    ]);
    const c = await change(switchId);
    assert.equal(c.status, "applied");
    assert.equal(c.tofu, false);
    const row = (await cred())!;
    assert.equal(row.provider, "brave");
    assert.equal(row.hint, `…${BRAVE_KEY.slice(-4)}`);
    assert.equal((await agentState(ocId))!.provider, "brave");
  });

  await check("a box that refused is shown as such, and keeps the provider it last reported", async () => {
    const { changeId: rotateId } = await runAddWebSearchKey(ORG, ADMIN, { provider: "brave", secret: `${BRAVE_KEY}99`, replace: true });
    const cmd = await change(rotateId);
    await beat();
    await beat([
      {
        command_id: cmd.commandId!,
        ok: true,
        status: "applied",
        message: "",
        data: { changeId: rotateId, summary: "Replace the Brave Search web search key (…yz99)", tofu: true, provider: "brave", applied: [], failed: [{ vmId: ocId, error: "The agent did not answer in time." }] },
      },
    ]);
    const c = await change(rotateId);
    assert.equal(c.status, "applied");
    assert.equal(c.error, "The agent did not answer in time.");
    const s = (await agentState(ocId))!;
    assert.equal(s.state, "failed");
    assert.equal(s.lastError, "The agent did not answer in time.");
    assert.equal(s.provider, "brave"); // not overwritten with something it does not have
    const v = await runGetWebSearch(ORG, "admin");
    assert.equal(v.agents[0].state, "failed");
  });

  await check("a firewall naming a box this org does not have does not break the beat", async () => {
    // The firewall's store can outlive an agent, so `applied` can carry a vmId whose row is gone.
    // `web_search_agent_state.vm_id` is a foreign key: inserting it blindly would throw inside the
    // heartbeat and cost the whole beat, and a vmId from another org would overwrite their row.
    const { changeId: ghostId } = await runAddWebSearchKey(ORG, ADMIN, { provider: "brave", secret: `${BRAVE_KEY}gg`, replace: true });
    const c = await change(ghostId);
    for (let i = 0; i < 5; i++) {
      const h = await beat();
      if (h.command?.id === c.commandId) break;
    }
    const before = (await db.query.webSearchAgentState.findMany({ where: eq(webSearchAgentState.organizationId, ORG) })).length;
    await beat([
      {
        command_id: c.commandId!,
        ok: true,
        status: "applied",
        message: "",
        data: { changeId: ghostId, summary: "Replace the Brave Search web search key (…yzgg)", tofu: true, provider: "brave", applied: [ocId, "vm-that-is-gone"], failed: [] },
      },
    ]);
    assert.equal((await change(ghostId)).status, "applied");
    assert.equal((await db.query.webSearchAgentState.findMany({ where: eq(webSearchAgentState.organizationId, ORG) })).length, before);
    assert.equal(await agentState("vm-that-is-gone"), undefined);
  });

  await check("a cancelled change leaves the rows as the boxes have them", async () => {
    const { changeId: cancelId } = await runAddWebSearchKey(ORG, ADMIN, { provider: "tavily", secret: `${TAVILY_KEY}zz`, replace: true });
    await runCancelWebSearchChange(ORG, ADMIN, cancelId);
    assert.equal((await change(cancelId)).status, "cancelled");
    const row = (await cred())!;
    assert.equal(row.provider, "brave");
    assert.equal(row.state, "active");
    // The firewall is told to forget it too (queued behind whatever is still in the queue).
    const queued = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, mitmId), eq(firewallCommand.action, "search.cancel")) });
    assert.equal(queued.length, 1);
    assert.equal(queued[0].payload.changeId, cancelId);
    assert.equal((await lastEvent("websearch.cancelled"))?.actorUserId, USER);
  });

  await check("a change the firewall never picks up expires with a reason", async () => {
    const { changeId: staleId } = await runAddWebSearchKey(ORG, ADMIN, { provider: "tavily", secret: `${TAVILY_KEY}yy`, replace: true });
    const c = await change(staleId);
    await db.update(firewallCommand).set({ createdAt: new Date(Date.now() - 10 * 60_000) }).where(eq(firewallCommand.id, c.commandId!));
    await db.update(webSearchChange).set({ createdAt: new Date(Date.now() - 10 * 60_000) }).where(eq(webSearchChange.id, staleId));
    const v = await runGetWebSearchChange(ORG, staleId);
    assert.equal(v.status, "expired");
    assert.match(String(v.error), /never picked this up/);
    // The key that was already in use is untouched.
    assert.equal((await cred())!.provider, "brave");
  });

  // ---- a new box comes up ----
  await check("a box reporting ready gets a search push", async () => {
    await db.insert(vm).values({ id: oc2Id, organizationId: ORG, name: `ws-bot2-${oc2Id.slice(0, 6)}`, status: "creating", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: oc2Keys.publicKey, ...box });
    const token = await signJwt({ vmId: oc2Id }, oc2Keys.privateKey);
    const res = await readyPOST(req("/api/vm-agent/ready", {}, token));
    assert.equal(res.status, 200);
    const pushes = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, mitmId), eq(firewallCommand.action, "search.push")) });
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].payload.vmId, oc2Id);
  });

  await check("a push result records the box's provider", async () => {
    const push = (await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.mitmVmId, mitmId), eq(firewallCommand.action, "search.push")) }))!;
    // Drain whatever is queued ahead of it so the push is the command handed out.
    for (let i = 0; i < 5; i++) {
      const h = await beat();
      if (h.command?.id === push.id) break;
    }
    await beat([{ command_id: push.id, ok: true, status: "applied", message: "", data: { vmId: oc2Id, provider: "brave", applied: [oc2Id], failed: [] } }]);
    assert.equal((await agentState(oc2Id))!.provider, "brave");
  });

  // ---- removing ----
  await check("removing the key puts the boxes back on the default provider", async () => {
    const { changeId: removeId } = await runRemoveWebSearchKey(ORG, ADMIN);
    const c = await change(removeId);
    assert.equal(c.kind, "remove");
    const cmd = await command(c.commandId!);
    assert.equal(cmd.action, "search.propose");
    assert.equal(cmd.payloadCiphertext, null); // nothing secret to carry
    assert.equal(cmd.payload.defaultProvider, "parallel-free");
    for (let i = 0; i < 5; i++) {
      const h = await beat();
      if (h.command?.id === cmd.id) break;
    }
    await beat([
      { command_id: cmd.id, ok: true, status: "applied", message: "", data: { changeId: removeId, summary: "Stop using Brave Search for web search", tofu: true, provider: "brave", applied: [ocId, oc2Id], failed: [] } },
    ]);
    const row = (await cred())!;
    assert.equal(row.state, "removed");
    assert.equal(row.hint, null);
    assert.equal(row.placeholder, null);
    assert.equal((await agentState(ocId))!.provider, null);
    const v = await runGetWebSearch(ORG, "admin");
    assert.equal(v.credential, null);
    assert.deepEqual(v.agents.map((a) => a.provider), [null, null]);
    assert.ok(v.recent.length > 0);
  });

  await check("deleting an agent tells the firewall to forget it", async () => {
    await queueWebSearchForget({ id: oc2Id, organizationId: ORG });
    const forgets = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, mitmId), eq(firewallCommand.action, "search.forget")) });
    assert.equal(forgets.length, 1);
    assert.equal(forgets[0].payload.vmId, oc2Id);
    // Its result settles silently: the agent row is already gone by then.
    for (let i = 0; i < 6; i++) {
      const h = await beat();
      if (h.command?.id === forgets[0].id) break;
    }
    await beat([{ command_id: forgets[0].id, ok: true, status: "applied", message: "", data: { vmId: oc2Id, forgotten: true } }]);
  });

  await check("removing when there is nothing to remove is refused", async () => {
    await assert.rejects(runRemoveWebSearchKey(ORG, ADMIN), /no key of yours/);
  });

  await check("the removed row is reused when a key is added again", async () => {
    const before = (await cred())!.id;
    const { changeId: againId } = await runAddWebSearchKey(ORG, ADMIN, { provider: "tavily", secret: TAVILY_KEY, replace: false });
    const row = (await cred())!;
    assert.equal(row.id, before);
    assert.equal(row.provider, "tavily");
    assert.equal(row.state, "pending");
    await runCancelWebSearchChange(ORG, ADMIN, againId);
    // Cancelled before it applied: nothing half set up is left behind.
    assert.equal((await cred())!.state, "removed");
  });

  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  await deleteThrowawayOrg(ORG);
  process.exit(fails ? 1 : 0);
}

void main();
