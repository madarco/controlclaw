/**
 * DB-backed test for Remote access with Tailscale (docs/features/tailscale.md, "Remote access to a
 * console on one machine"): an agent turned on, or joining at create, queues a Serve join with a
 * key from the stored credential; the firewall joins itself; a plain join is what it always was; the
 * cloud gets none of it.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(tailscale)/lib/remote-access.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { member, user } from "@/lib/db/schema/auth";
import { consoleTailnet } from "@/lib/db/schema/console-tailnet";
import { agentTailscale } from "@/lib/db/schema/tailscale";
import { decryptSecret, encryptSecret } from "@/lib/secrets-crypto";
import { setConsoleTailnetOrigin } from "@/lib/console-browser";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { runJoinTailscale } from "./tailscale.server";
import { disconnectRemoteAccess, forgetTailnetMachine, getRemoteAccess, joinNewAgentTailnet, remoteAccessFor, turnOnAgentTailnet } from "./remote-access.server";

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
const ocId = cuid();
const oc2Id = cuid();
const USER = `test-user-remote-access-${cuid().slice(0, 8)}`;
const OWNER = { userId: USER, memberRole: "owner" };
const STORED = "tskey-auth-kReuse1234-reusablesecretvalue";
const CLIENT_SECRET = "tskey-client-kClient1-clientsecretvalue";
const MINTED = "tskey-auth-kMinted1-mintedkeyvalue";

/** Tailscale's API, as the console calls it: a token, a key per box, the device list and deletes. */
const api = { keys: 0, deleted: [] as string[], devices: [] as { nodeId: string; name: string; tags: string[] }[] };
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (!url.startsWith("https://api.tailscale.com/")) return realFetch(input, init);
  if (url.endsWith("/oauth/token")) return Response.json({ access_token: "tok" });
  if (url.endsWith("/tailnet/-/keys")) return api.keys++, Response.json({ key: MINTED });
  if (url.endsWith("/tailnet/-/devices")) return Response.json({ devices: api.devices });
  if (init?.method === "DELETE") return api.deleted.push(url.split("/").pop()!), new Response(null, { status: 200 });
  return new Response("unexpected", { status: 500 });
}) as typeof fetch;
const TS = "https://controlclaw.tail1234.ts.net";

async function beat(features: string[], results: unknown[] = []) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(
    new Request("http://x/api/vm-agent/firewall", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ proxy: "active", features, results }),
    }),
  );
  assert.equal(res.status, 200);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

async function lastCommand() {
  const rows = await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG), orderBy: (c, { desc }) => [desc(c.createdAt)], limit: 1 });
  return rows[0]!;
}

async function clearCommands() {
  await db.delete(firewallCommand).where(eq(firewallCommand.organizationId, ORG));
}

async function main() {
  const env = {
    SELF_HOSTED: process.env.SELF_HOSTED,
    CC_CONSOLE_CONTAINER: process.env.CC_CONSOLE_CONTAINER,
    CC_CONSOLE_NETWORK: process.env.CC_CONSOLE_NETWORK,
    VM_CALLBACK_BASE_URL: process.env.VM_CALLBACK_BASE_URL,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  };
  ORG = await createThrowawayOrg("remote-access");
  await db.insert(user).values({ id: USER, name: "Remote access test", email: `${USER}@test.example.com`, emailVerified: true });
  const box = { provider: "docker", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `fw-ra-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
    { id: ocId, organizationId: ORG, name: `ra-bot-${ocId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", ...box },
    { id: oc2Id, organizationId: ORG, name: `ra-bot2-${oc2Id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", ...box },
  ]);
  console.log("remote access (control plane)");

  await check("the cloud: unavailable, nothing for an agent's section, no join at create", async () => {
    delete process.env.SELF_HOSTED;
    const v = await getRemoteAccess(ORG);
    assert.equal(v.unavailable, "Remote access is for a self-hosted console.");
    assert.equal(v.connected, false);
    assert.equal(await remoteAccessFor(ORG), null);
    await joinNewAgentTailnet(ORG, ocId);
    assert.equal((await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) })).length, 0);
    await assert.rejects(turnOnAgentTailnet(ORG, OWNER, ocId), /self-hosted console/);
  });

  await check("a console with a public address: Remote access is refused (its links already go there)", async () => {
    Object.assign(process.env, { SELF_HOSTED: "true", CC_CONSOLE_CONTAINER: "1", CC_CONSOLE_NETWORK: "controlclaw-console", VM_CALLBACK_BASE_URL: "https://console.example.com" });
    assert.match(String((await getRemoteAccess(ORG)).unavailable), /nothing public/);
  });

  // A console on one machine with nothing public.
  Object.assign(process.env, { SELF_HOSTED: "true", CC_CONSOLE_CONTAINER: "1", CC_CONSOLE_NETWORK: "controlclaw-console" });
  delete process.env.VERCEL_ENV;
  delete process.env.VM_CALLBACK_BASE_URL;
  delete process.env.NEXT_PUBLIC_APP_URL;
  // First a pasted auth key: it stays with the console's own machine, and no box joins with it.
  const encKey = encryptSecret(STORED);
  await db.insert(consoleTailnet).values({
    id: cuid(), organizationId: ORG, credential: "authkey", secretCiphertext: encKey.ciphertext, secretIv: encKey.iv, secretAuthTag: encKey.authTag,
    nodeName: "controlclaw", state: "on", tailnetName: "controlclaw.tail1234.ts.net", httpsOn: true, createdBy: null,
  });
  setConsoleTailnetOrigin(TS);

  await check("an auth key never reaches a box: Turn on is refused, the agent's section says why, nothing queued", async () => {
    await beat(["tailscale", "tailnet_serve"]);
    assert.deepEqual(await remoteAccessFor(ORG), { canServe: false, oauth: false });
    await assert.rejects(turnOnAgentTailnet(ORG, OWNER, ocId), /OAuth client only/);
    assert.equal((await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) })).length, 0);
    assert.equal(api.keys, 0);
  });

  // Then an OAuth client: the console makes a key for each box.
  const enc = encryptSecret(CLIENT_SECRET);
  await db.update(consoleTailnet).set({ credential: "oauth", clientId: "kClient1", secretCiphertext: enc.ciphertext, secretIv: enc.iv, secretAuthTag: enc.authTag }).where(eq(consoleTailnet.organizationId, ORG));

  await check("a firewall that has not said tailnet_serve: Turn on is refused with the update to make, nothing queued", async () => {
    await beat(["tailscale"]);
    assert.deepEqual(await remoteAccessFor(ORG), { canServe: false, oauth: true });
    await assert.rejects(turnOnAgentTailnet(ORG, OWNER, ocId), /firewall needs an update/);
    assert.equal((await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) })).length, 0);
  });

  await check("Turn on: the firewall joins itself first, then the agent, each with a key minted for it in the encrypted half", async () => {
    await beat(["tailscale", "tailnet_serve"]);
    assert.deepEqual(await remoteAccessFor(ORG), { canServe: true, oauth: true });
    await turnOnAgentTailnet(ORG, OWNER, ocId);
    const cmds = await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG), orderBy: (c, { asc }) => [asc(c.createdAt)] });
    assert.equal(cmds.length, 2);
    const [fw, agent] = cmds as [typeof cmds[0], typeof cmds[0]];
    assert.equal(fw.action, "tailscale.propose");
    assert.equal(fw.payload.self, true);
    assert.equal(fw.payload.serve, true);
    assert.equal((fw.payload.agent as { vmId: string }).vmId, mitmId);
    assert.equal(agent.payload.serve, true);
    assert.equal(agent.payload.self, undefined);
    assert.equal(agent.payload.ssh, false);
    assert.equal(agent.payload.consoleOrigin, TS);
    assert.equal((agent.payload.agent as { vmId: string }).vmId, ocId);
    for (const c of cmds) {
      assert.ok(!JSON.stringify(c.payload).includes("tskey"));
      assert.equal(JSON.parse(decryptSecret(JSON.parse(c.payloadCiphertext!))).authKey, MINTED);
    }
    assert.equal(api.keys, 2, "one key per box, minted after the checks");
  });

  await check("the box's word that Serve answers is kept, and Remote access counts the agent", async () => {
    const agentCmd = await lastCommand();
    const handed = await beat(["tailscale", "tailnet_serve"]);
    assert.ok(handed.command);
    // Hand both out and settle the agent's as applied, with Serve on.
    await beat(["tailscale", "tailnet_serve"]);
    await beat(["tailscale", "tailnet_serve"], [{ command_id: agentCmd.id, ok: true, status: "applied", message: "", data: { tofu: true, ssh: false, serve: true, node: { name: "ra-bot.tail1234.ts.net", ip: "100.64.0.3" } } }]);
    const row = await db.query.agentTailscale.findFirst({ where: and(eq(agentTailscale.vmId, ocId), eq(agentTailscale.organizationId, ORG)) });
    assert.equal(row?.state, "joined");
    assert.equal(row?.serve, true);
    assert.equal(row?.viaRemoteAccess, true);
    assert.equal((await getRemoteAccess(ORG)).agentsOn, 1);
  });

  await check("agent links: the tailnet name for a box Serve answers for, nothing for one that did not say so, nothing in the cloud", async () => {
    const { tailnetPagesNames } = await import("./tailnet-pages.server");
    const names = await tailnetPagesNames(ORG, [ocId, oc2Id]);
    assert.equal(names.get(ocId), "ra-bot.tail1234.ts.net");
    assert.equal(names.has(oc2Id), false);
    // A name on another tailnet is never followed, whatever the box reported.
    await db.update(agentTailscale).set({ tailnetName: "ra-bot.evil5678.ts.net" }).where(eq(agentTailscale.vmId, ocId));
    assert.equal((await tailnetPagesNames(ORG, [ocId])).size, 0);
    await db.update(agentTailscale).set({ tailnetName: "ra-bot.tail1234.ts.net" }).where(eq(agentTailscale.vmId, ocId));
    delete process.env.SELF_HOSTED;
    assert.equal((await tailnetPagesNames(ORG, [ocId])).size, 0);
    process.env.SELF_HOSTED = "true";
  });

  await check("a new agent joins at create; a plain join with a pasted key is what it always was", async () => {
    await clearCommands();
    await joinNewAgentTailnet(ORG, oc2Id);
    // No creator on the row: nobody to act as, so nothing is queued (never as a made-up user).
    assert.equal((await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) })).length, 0);
    await db.update(consoleTailnet).set({ createdBy: USER }).where(eq(consoleTailnet.organizationId, ORG));
    // Not a member of the organization (any more): nothing is queued.
    await joinNewAgentTailnet(ORG, oc2Id);
    assert.equal((await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) })).length, 0);
    await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: USER, role: "member", createdAt: new Date() });
    await joinNewAgentTailnet(ORG, oc2Id);
    assert.equal((await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) })).length, 0, "a member now: nothing");
    await db.update(member).set({ role: "owner" }).where(and(eq(member.organizationId, ORG), eq(member.userId, USER)));
    await joinNewAgentTailnet(ORG, oc2Id);
    const joined = await lastCommand();
    assert.equal((joined.payload.agent as { vmId: string }).vmId, oc2Id);
    assert.equal(joined.payload.serve, true);

    await clearCommands();
    await db.update(agentTailscale).set({ state: "off" }).where(eq(agentTailscale.vmId, oc2Id));
    await db.delete((await import("@/lib/db/schema/tailscale")).tailscaleChange).where(eq((await import("@/lib/db/schema/tailscale")).tailscaleChange.vmId, oc2Id));
    await runJoinTailscale(ORG, OWNER, { vmId: oc2Id, authKey: "tskey-auth-kPaste1-pastedsecret", ssh: true });
    const plain = await lastCommand();
    assert.deepEqual(Object.keys(plain.payload).sort(), ["agent", "changeId", "kind", "ssh"]);
  });

  await check("Turn on refuses an agent on a tailnet already (joined by hand), and nothing is queued", async () => {
    await clearCommands();
    const { tailscaleChange } = await import("@/lib/db/schema/tailscale");
    await db.delete(tailscaleChange).where(eq(tailscaleChange.organizationId, ORG));
    await db.update(agentTailscale).set({ state: "joined", serve: false, ssh: true, viaRemoteAccess: false }).where(eq(agentTailscale.vmId, oc2Id));
    await assert.rejects(turnOnAgentTailnet(ORG, OWNER, oc2Id), (e: Error) => /on a Tailscale network already/.test(e.message));
    assert.equal((await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) })).length, 0);
    const row = await db.query.agentTailscale.findFirst({ where: eq(agentTailscale.vmId, oc2Id) });
    assert.equal(row?.ssh, true, "the owner's own node and SSH are untouched");
  });

  await check("Turn off: the agents Remote access joined leave, one joined by hand stays, the console forgets its address", async () => {
    await clearCommands();
    const { tailscaleChange } = await import("@/lib/db/schema/tailscale");
    await db.delete(tailscaleChange).where(eq(tailscaleChange.organizationId, ORG));
    // ocId: joined by Remote access. oc2Id: joined by hand. The firewall: not joined here.
    // The box said Serve did not answer: still Remote access's own join, so it still leaves.
    await db.update(agentTailscale).set({ serve: false }).where(eq(agentTailscale.vmId, ocId));
    // The machines it made, as Tailscale lists them; the owner's own machine of a similar name is not one.
    api.devices = [
      { nodeId: "n-atlas", name: "ra-bot.tail1234.ts.net", tags: ["tag:controlclaw-agent"] },
      { nodeId: "n-console", name: "controlclaw.tail1234.ts.net", tags: ["tag:controlclaw-console"] },
      { nodeId: "n-laptop", name: "ra-bot2.tail1234.ts.net", tags: [] },
    ];
    // A compromised agent says its name is the console's: forgetting it removes nothing of the console's.
    await forgetTailnetMachine(ORG, "controlclaw.tail1234.ts.net", "agent");
    assert.deepEqual(api.deleted, [], "the console's machine is never removed for a box");
    const r = await disconnectRemoteAccess(ORG, OWNER);
    assert.deepEqual(api.deleted.sort(), ["n-atlas", "n-console"], "the agent's and the console's machines, nothing of the owner's");
    assert.equal(r.removed, 2);
    const cmds = await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) });
    assert.deepEqual(cmds.map((c) => [c.payload.kind, (c.payload.agent as { vmId: string }).vmId]), [["leave", ocId]]);
    assert.equal(r.left, 1);
    assert.equal(r.connected, false);
    assert.equal(await db.query.consoleTailnet.findFirst({ where: eq(consoleTailnet.organizationId, ORG) }), undefined);
    assert.equal((await import("@/lib/console-browser")).consoleTailnetOrigin(), null);
  });

  await check("a container firewall's answered code is confirmed by the console at once, and kept as `container`", async () => {
    await clearCommands();
    const { tailscaleChange } = await import("@/lib/db/schema/tailscale");
    const changeId = cuid();
    const cmdId = cuid();
    await db.insert(tailscaleChange).values({ id: changeId, organizationId: ORG, vmId: mitmId, kind: "join", summary: "Put your firewall's pages on your Tailscale network", status: "queued", requestedByUserId: USER });
    await db.insert(firewallCommand).values({ id: cmdId, organizationId: ORG, mitmVmId: mitmId, action: "tailscale.propose", payload: { changeId, kind: "join", self: true, serve: true }, status: "sent" });
    const handed = await beat(["tailscale", "tailnet_serve"], [{ command_id: cmdId, ok: true, status: "awaiting_code", message: "", data: { changeId, sentVia: "container:123456", attemptsLeft: 5 } }]);
    const change = await db.query.tailscaleChange.findFirst({ where: eq(tailscaleChange.id, changeId) });
    assert.equal(change?.status, "awaiting_code");
    assert.equal(change?.sentVia, "container", "the code is never stored on the change");
    const confirm = (await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "tailscale.confirm")) }))[0];
    assert.ok(confirm, "a confirm was queued");
    assert.equal(confirm!.payload.changeId, changeId);
    assert.equal(confirm!.payload.vmId, mitmId);
    // Handed to the firewall on that same beat, with the code it answered.
    assert.equal(handed.command?.action, "tailscale.confirm");
    assert.equal((handed.command?.payload as Record<string, unknown>).code, "123456");
  });

  setConsoleTailnetOrigin(null);
  globalThis.fetch = realFetch;
  Object.assign(process.env, env);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  await deleteThrowawayOrg(ORG);
  await db.delete(user).where(eq(user.id, USER));
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  if (ORG) await deleteThrowawayOrg(ORG).catch(() => undefined);
  process.exit(1);
});
