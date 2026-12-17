/**
 * DB-backed test for the model-provider control-plane logic: keys become firewall commands with
 * the secret encrypted, the ChatGPT device login runs against a fake OpenAI, results from the
 * heartbeat move the rows, new agents get the default provider.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(llm)/lib/llm.e2e.test.ts"
 *      (needs the local Postgres and SECRETS_ENCRYPTION_KEY)
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { agentLlmBinding, llmChange, llmCredential } from "@/lib/db/schema/llm";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { POST as readyPOST } from "@/app/(vm)/api/vm-agent/ready/route";
import {
  runAddCredential,
  runBindAgent,
  runConfirmLlmChange,
  runGetLlmChange,
  runListAgentLlm,
  runListProviders,
  runNewAgentModel,
  runRemoveCredential,
  runCancelLlmChange,
  runCheckLlmCredential,
  onLlmCheckLanding,
  runStartCodexLogin,
  runUnbindAgent,
  setOpenAIFetch,
  syncAgentLlmFromBox,
} from "./llm.server";
import { decodeJwtPayload } from "./codex-device-flow";
import { LLM_REBIND_HISTORY_ROWS, NEW_AGENT_SENT_VIA } from "./llm.schema";
import { LLM_CONFIRM_GRACE_MS } from "./box-sync";
import { LEGACY_DOMAIN_SUFFIX } from "@/app/(agents)/lib/agent-domain";

/** A box that answered, and said no. */
const REFUSED = "openclaw rejected the config: exit 1";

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
// Agents for the re-bind sweep: they never talk to us, so they need no keypair of their own.
const oc3Id = cuid();
const oc4Id = cuid();
const oc5Id = cuid();
const USER = "test-user-llm";
const ADMIN = { userId: USER, memberRole: "admin" };
const KEY = "sk-proj-abcdefghijklmnopqrstuvwxyzA1B2";
let agentName = "";

function req(url: string, body: unknown, token?: string, method = "POST"): Request {
  return new Request(`http://x${url}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}

async function beat(results: unknown[] = [], extra: Record<string, unknown> = {}) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(req("/api/vm-agent/firewall", { proxy: "active", results, ...extra }, token));
  assert.equal(res.status, 200);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

const change = async (id: string) => (await db.query.llmChange.findFirst({ where: eq(llmChange.id, id) }))!;
const cred = async (provider: "openai" | "openai_codex" | "anthropic") =>
  db.query.llmCredential.findFirst({ where: and(eq(llmCredential.organizationId, ORG), eq(llmCredential.provider, provider)) });
/** The `llm.check` commands queued for one credential. */
const llmChecks = async (credentialId: string) =>
  (await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "llm.check")) })).filter((r) => r.payload.credentialId === credentialId).length;
/** Every check so far asked over a minute ago, so the next one is a new check. */
const ageChecks = async () =>
  db.update(firewallCommand).set({ createdAt: new Date(Date.now() - 2 * 60_000) }).where(and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "llm.check")));
const bindings = async (vmId: string) => db.query.agentLlmBinding.findMany({ where: eq(agentLlmBinding.vmId, vmId) });
async function lastEvent(type: string) {
  const rows = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, type))).orderBy(desc(event.createdAt)).limit(1);
  return rows[0];
}

// ---- fake OpenAI: device login ----
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const ACCESS = `${b64({ alg: "RS256" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_42", chatgpt_plan_type: "plus" }, "https://api.openai.com/profile": { email: "marco@example.com" } })}.sig`;
let pollsUntilReady = 1;
const openaiCalls: string[] = [];
setOpenAIFetch((async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  openaiCalls.push(u);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (u.endsWith("/deviceauth/usercode")) return json(200, { device_auth_id: "dev-1", user_code: "ABCD-EFGH", interval: 5 });
  if (u.endsWith("/deviceauth/token")) {
    const body = JSON.parse(String(init?.body)) as { device_auth_id: string; user_code: string };
    assert.equal(body.device_auth_id, "dev-1");
    if (pollsUntilReady-- > 0) return json(403, { error: "authorization_pending" });
    return json(200, { authorization_code: "code-1", code_verifier: "ver-1" });
  }
  if (u.endsWith("/oauth/token")) {
    const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
    assert.equal(form.grant_type, "authorization_code");
    assert.equal(form.code, "code-1");
    assert.equal(form.code_verifier, "ver-1");
    return json(200, { access_token: ACCESS, refresh_token: "refresh-1", expires_in: 3600 });
  }
  return json(404, {});
}) as typeof fetch);

async function main() {
  ORG = await createThrowawayOrg("llm");
  console.log(`== setup: mitm + openclaw rows under ${ORG} ==`);
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-llm-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
    { id: ocId, organizationId: ORG, name: `llm-bot-${ocId.slice(0, 6)}`, status: "off", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: ocKeys.publicKey, ...box },
  ]);

  agentName = (await db.query.vm.findFirst({ where: eq(vm.id, ocId) }))!.name;

  await check("a fresh org lists every provider unset, one agent without a model", async () => {
    const v = await runListProviders(ORG, "admin");
    assert.equal(v.providers.length, 6);
    assert.ok(v.providers.every((p) => p.credential === null));
    // The AI Gateway key is the firewall's own (AI review), never an agent's.
    assert.deepEqual(v.providers.filter((p) => !p.forAgents).map((p) => p.provider), ["vercel_gateway"]);
    assert.equal(v.firewall.reachable, true);
    assert.deepEqual(v.agents.map((a) => a.primary), [null]);
    assert.equal(v.canManage, true);
  });

  await check("members without the permission cannot add; a bad key is refused before anything is stored", async () => {
    await assert.rejects(runAddCredential(ORG, { userId: USER, memberRole: "viewer" }, { provider: "openai", kind: "api_key", secret: KEY, replace: false }), /Insufficient/);
    await assert.rejects(runAddCredential(ORG, ADMIN, { provider: "openai", kind: "api_key", secret: "not-a-key-at-all", replace: false }), /does not look like/);
    assert.equal(await cred("openai"), undefined);
  });

  let changeId = "";
  let commandId = "";
  await check("adding the first key: pending default credential, the agent auto-bound, the key only as ciphertext", async () => {
    ({ changeId } = await runAddCredential(ORG, ADMIN, { provider: "openai", kind: "api_key", secret: KEY, label: "Team", replace: false }));
    const c = await change(changeId);
    assert.equal(c.status, "queued");
    assert.equal(c.kind, "add");
    assert.equal(c.summary, "Add OpenAI key (…A1B2)");
    commandId = c.commandId!;
    const cmd = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId) }))!;
    assert.equal(cmd.action, "llm.propose");
    assert.ok(cmd.payloadCiphertext);
    assert.ok(!JSON.stringify(cmd.payload).includes(KEY));
    assert.ok(!cmd.payloadCiphertext!.includes(KEY));
    assert.equal(cmd.payload.provider, "openai");
    assert.equal(cmd.payload.profileId, "openai:controlclaw");
    assert.deepEqual(cmd.payload.swap, { matchDomain: "api.openai.com", locations: ["header:authorization"] });
    assert.match(String(cmd.payload.placeholder), /^sk-cc-openai-[A-Za-z0-9]{12,}$/);
    assert.deepEqual(
      (cmd.payload.agents as Array<Record<string, unknown>>).map((a) => ({ vmId: a.vmId, model: a.model, role: a.role, isPrimary: a.isPrimary })),
      [{ vmId: ocId, model: "openai/gpt-6.1-sol@openai:controlclaw", role: "primary", isPrimary: true }],
    );
    const row = (await cred("openai"))!;
    assert.equal(row.state, "pending");
    assert.equal(row.isDefault, true);
    assert.equal(row.hint, "…A1B2");
    assert.equal(row.label, "Team");
    const b = await bindings(ocId);
    assert.equal(b.length, 1);
    assert.equal(b[0].state, "pending");
    assert.equal(b[0].role, "primary");
    assert.equal((await lastEvent("llm.proposed"))?.actorUserId, USER);
  });

  await check("a second change while one is open is refused", async () => {
    await assert.rejects(runAddCredential(ORG, ADMIN, { provider: "google", kind: "api_key", secret: "AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ", replace: false }), /in progress/);
  });

  await check("the heartbeat hands the command out with the key decrypted, and wipes it", async () => {
    const h = await beat();
    assert.equal(h.command?.id, commandId);
    assert.deepEqual(h.command?.payload.secret, { apiKey: KEY });
    const cmd = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId) }))!;
    assert.equal(cmd.status, "sent");
    assert.equal(cmd.payloadCiphertext, null);
  });

  await check("an applied (TOFU) result activates the credential and the binding, and emits llm.applied", async () => {
    await beat([{ command_id: commandId, ok: true, status: "applied", message: "", data: { changeId, summary: "Add OpenAI key (…A1B2)", tofu: true, mode: "placeholder", applied: [ocId], failed: [] } }]);
    const c = await change(changeId);
    assert.equal(c.status, "applied");
    assert.equal(c.tofu, true);
    const row = (await cred("openai"))!;
    assert.equal(row.state, "active");
    assert.equal(row.mode, "placeholder");
    assert.equal((await bindings(ocId))[0].state, "active");
    const ev = await lastEvent("llm.applied");
    assert.equal((ev?.payload as { tofu: boolean }).tofu, true);
    const v = await runListProviders(ORG, "admin");
    assert.equal(v.providers.find((p) => p.provider === "openai")?.credential?.agents, 1);
    assert.equal(v.agents[0].primary, "openai/gpt-6.1-sol");
    assert.equal(v.agents[0].fallback, null);
  });

  await check("moving the only provider to the fallback slot is refused: the agent would answer with nothing", async () => {
    const openai = (await cred("openai"))!;
    await assert.rejects(runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id, role: "secondary" }), /without a main model/);
    assert.equal((await bindings(ocId))[0].role, "primary");
  });

  await check("replacing the key needs a code once someone is approved; the old hint stays until applied", async () => {
    ({ changeId } = await runAddCredential(ORG, ADMIN, { provider: "openai", kind: "api_key", secret: "sk-proj-newkeyzzzzzzzzzzzzzzzzzzzzZ9Z9", replace: true }));
    const c = await change(changeId);
    assert.equal(c.kind, "replace");
    const h = await beat();
    commandId = h.command!.id;
    assert.equal((h.command!.payload.agents as unknown[]).length, 1, "bound agents get the new key");
    await beat([{ command_id: commandId, ok: true, status: "awaiting_code", message: "", data: { changeId, summary: "Replace the OpenAI key (…Z9Z9)", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } }]);
    const w = await runGetLlmChange(ORG, changeId);
    assert.equal(w.status, "awaiting_code");
    assert.equal(w.sentVia, "telegram:Marco");
    assert.equal((await cred("openai"))!.hint, "…A1B2");
  });

  await check("a wrong code counts down; the right one applies the new hint and placeholder", async () => {
    await runConfirmLlmChange(ORG, ADMIN, changeId, "000000");
    let h = await beat();
    assert.equal(h.command?.action, "llm.confirm");
    assert.deepEqual(h.command?.payload, { changeId, code: "000000" });
    await beat([{ command_id: h.command!.id, ok: false, status: "invalid_code", message: "Wrong code.", data: { changeId, attemptsLeft: 4 } }]);
    assert.equal((await runGetLlmChange(ORG, changeId)).attemptsLeft, 4);
    await runConfirmLlmChange(ORG, ADMIN, changeId, "123456");
    h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, summary: "Replace the OpenAI key (…Z9Z9)", tofu: false, sentVia: "telegram:Marco", mode: "placeholder", applied: [ocId], failed: [] } }]);
    const c = await change(changeId);
    assert.equal(c.status, "applied");
    assert.equal(c.tofu, false);
    const row = (await cred("openai"))!;
    assert.equal(row.hint, "…Z9Z9");
    assert.equal(row.state, "active");
  });

  let codexId = "";
  await check("the ChatGPT login starts at OpenAI and shows the code; polling is paced by the interval", async () => {
    openaiCalls.length = 0;
    const started = await runStartCodexLogin(ORG, ADMIN);
    changeId = started.id;
    assert.equal(started.status, "awaiting_login");
    assert.deepEqual(started.login, { userCode: "ABCD-EFGH", verifyUrl: "https://auth.openai.com/codex/device" });
    const row = await change(changeId);
    assert.ok(row.loginCiphertext && !row.loginCiphertext.includes("dev-1"), "the device auth id is encrypted");
    const again = await runGetLlmChange(ORG, changeId);
    assert.equal(again.status, "awaiting_login");
    assert.deepEqual(openaiCalls, ["https://auth.openai.com/api/accounts/deviceauth/usercode"], "no poll before the interval");
  });

  await check("once approved, the tokens go to the firewall as a proposal with a JWT-shaped placeholder", async () => {
    await db.update(llmChange).set({ loginLastPollAt: new Date(Date.now() - 60_000) }).where(eq(llmChange.id, changeId));
    let c = await runGetLlmChange(ORG, changeId);
    assert.equal(c.status, "awaiting_login", "first poll: pending");
    await db.update(llmChange).set({ loginLastPollAt: new Date(Date.now() - 60_000) }).where(eq(llmChange.id, changeId));
    c = await runGetLlmChange(ORG, changeId);
    assert.equal(c.status, "queued");
    assert.equal(c.summary, "Connect ChatGPT (marco@example.com)");
    const row = (await cred("openai_codex"))!;
    codexId = row.id;
    assert.equal(row.state, "pending");
    assert.equal(row.kind, "oauth");
    assert.equal(row.isDefault, false, "openai stays the default");
    assert.equal(row.hint, "marco@example.com (plus)");
    const payload = decodeJwtPayload(row.placeholder!)!;
    assert.deepEqual(payload["https://api.openai.com/auth"], { chatgpt_account_id: "acct_42" });
    assert.equal((await change(changeId)).loginCiphertext, null, "wiped after the exchange");
    const h = await beat();
    assert.equal(h.command?.action, "llm.propose");
    assert.equal(h.command?.payload.credKind, "oauth");
    assert.deepEqual(h.command?.payload.oauth, { tokenEndpoint: "https://auth.openai.com/oauth/token", clientId: "app_EMoamEEZ73f0CkXaXp7hrann" });
    const secret = h.command?.payload.secret as { oauth: Record<string, unknown> };
    assert.equal(secret.oauth.access, ACCESS);
    assert.equal(secret.oauth.refresh, "refresh-1");
    assert.equal(secret.oauth.accountId, "acct_42");
    assert.equal(secret.oauth.email, "marco@example.com");
    assert.deepEqual(h.command?.payload.agents, [], "not the default: nobody auto-bound");
    const cmd = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, h.command!.id) }))!;
    assert.ok(!JSON.stringify(cmd.payload).includes("refresh-1"));
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, sentVia: "telegram:Marco", mode: "placeholder", applied: [], failed: [] } }]);
    assert.equal((await cred("openai_codex"))!.state, "active");
  });

  await check("making ChatGPT the main model moves OpenAI down to the fallback slot, but only once applied", async () => {
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: codexId, role: "primary" }));
    const c = await change(changeId);
    assert.equal(c.kind, "bind");
    assert.equal(c.vmId, ocId);
    assert.equal(c.summary, `Use ChatGPT gpt-6.1-sol on ${agentName} as the main model`);
    // The boxes still answer with OpenAI, so the rows still say OpenAI is the main model.
    const before = await bindings(ocId);
    assert.equal(before.find((x) => x.credentialId !== codexId)!.role, "primary");
    assert.equal(before.find((x) => x.credentialId === codexId)!.role, null, "the new binding holds no slot until the firewall applies it");

    const h = await beat();
    const a = (h.command!.payload.agents as Array<Record<string, unknown>>)[0];
    assert.equal(a.model, "openai/gpt-6.1-sol@openai:controlclaw-chatgpt");
    assert.equal(a.role, "primary");
    assert.equal(a.isPrimary, true, "firewalls from before the two slots read this one");
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
    const b = await bindings(ocId);
    const codex = b.find((x) => x.credentialId === codexId)!;
    assert.equal(codex.state, "active");
    assert.equal(codex.role, "primary");
    assert.equal(b.find((x) => x.credentialId !== codexId)!.role, "secondary", "the old main model is the fallback, not unbound");
    const v = await runListAgentLlm(ORG, ocId, "admin");
    assert.deepEqual(v.bindings.map((x) => x.role).sort(), ["primary", "secondary"]);
    assert.equal(v.live.boxRead, "unreachable", "the test box answers nothing, and the read was asked for");
    const p = await runListProviders(ORG, "admin");
    assert.equal(p.agents.find((x) => x.vmId === ocId)!.fallback, "openai/gpt-6.1-sol");
  });

  let googleId = "";
  await check("a third provider takes the main slot while both are full, replacing the main model", async () => {
    // Google: a credential of the org that this agent does not use.
    googleId = cuid();
    await db.insert(llmCredential).values({
      id: googleId,
      organizationId: ORG,
      provider: "google",
      kind: "api_key",
      hint: "…GG99",
      placeholder: "cc-google-xxxx",
      state: "active",
      isDefault: false,
    });

    // Production, 2026-10-08: switching the main model from OpenAI to Anthropic with the included
    // tokens as the fallback was refused with "already has a main model and a fallback".
    const openai = (await cred("openai"))!;
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: googleId, role: "primary" }));
    assert.match((await change(changeId)).summary, /as the main model, replacing ChatGPT/);
    let h = await beat();
    assert.equal(h.command?.payload.replaces, "ChatGPT");
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
    const role = async (id: string) => (await bindings(ocId)).find((x) => x.credentialId === id && x.state !== "removed")?.role ?? null;
    assert.equal(await role(googleId), "primary");
    assert.equal(await role(openai.id), "secondary", "the fallback stays where it was");
    assert.equal(await role(codexId), null, "the old main model is out");

    // ChatGPT back as the main model for the checks that follow.
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: codexId, role: "primary" }));
    h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
    assert.equal(await role(codexId), "primary");
    assert.equal(await role(openai.id), "secondary");
    assert.equal(await role(googleId), null);
  });

  await check("choosing another fallback replaces the one in the slot, and the code message says whom", async () => {
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: googleId, role: "secondary" }));
    assert.equal((await change(changeId)).summary, `Use Google Gemini gemini-3.1-pro-preview on ${agentName} as the fallback, replacing OpenAI`);
    const h = await beat();
    assert.equal(h.command?.payload.replaces, "OpenAI", "the firewall repeats it in the code message");
    assert.equal((await bindings(ocId)).filter((x) => x.state !== "removed").length, 3, "nothing is dropped before the firewall applies it");
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
    const live = (await bindings(ocId)).filter((x) => x.state !== "removed");
    assert.deepEqual(
      live.map((x) => `${x.credentialId === googleId ? "google" : x.credentialId === codexId ? "codex" : "openai"}:${x.role}`).sort(),
      ["codex:primary", "google:secondary"],
      "the old fallback is out, the main model untouched",
    );

    // Put OpenAI back in the fallback slot so the rest of the run reads as before.
    const openai = (await cred("openai"))!;
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id, role: "secondary" }));
    const h2 = await beat();
    await beat([{ command_id: h2.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
    await db.delete(llmCredential).where(eq(llmCredential.id, googleId));
  });

  await check("cancelling a change that would have moved the slots leaves the agent exactly as it was", async () => {
    const openai = (await cred("openai"))!;
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id, role: "primary" }));
    await beat();
    await runCancelLlmChange(ORG, ADMIN, changeId);
    const b = await bindings(ocId);
    assert.equal(b.find((x) => x.credentialId === codexId)!.role, "primary", "still the main model");
    assert.equal(b.find((x) => x.credentialId === openai.id)!.role, "secondary", "still the fallback");
    assert.equal((await change(changeId)).status, "cancelled");
    const h = await beat();
    assert.equal(h.command?.action, "llm.cancel", "the firewall is told to drop it too");
    await beat([{ command_id: h.command!.id, ok: true, status: "cancelled", message: "", data: { changeId } }]);
  });

  await check("unbinding the main model moves the fallback up so the agent still answers", async () => {
    const openai = (await cred("openai"))!;
    ({ changeId } = await runUnbindAgent(ORG, ADMIN, { vmId: ocId, credentialId: codexId }));
    let h = await beat();
    assert.equal(h.command?.payload.kind, "unbind");
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
    let b = await bindings(ocId);
    assert.equal(b.find((x) => x.credentialId === codexId)!.state, "removed");
    assert.equal(b.find((x) => x.credentialId === codexId)!.role, null, "a removed binding holds no slot");
    assert.equal(b.find((x) => x.credentialId === openai.id)!.role, "primary", "the fallback moved up");

    // And back to ChatGPT as the main model for the checks that follow.
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: codexId, role: "primary" }));
    h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
    b = await bindings(ocId);
    assert.equal(b.find((x) => x.credentialId === codexId)!.role, "primary");
    assert.equal(b.find((x) => x.credentialId === openai.id)!.role, "secondary");
  });

  // Production, 2026-10-08: OpenClaw refused both, and both were recorded as applied. "Remove
  // fallback" looked done and the fallback was back after a refresh.
  await check("prod: a change the agent answered no to is failed, says why in plain words, and moves nothing", async () => {
    const openai = (await cred("openai"))!;
    const ARRAY = "agent 500: model: config.patch would remove entries from array path(s): models.providers.controlclaw.models";
    ({ changeId } = await runUnbindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id }));
    let h = await beat();
    let settled = await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [], failed: [{ vmId: ocId, error: ARRAY, refused: true }] } }]);
    let c = await change(changeId);
    assert.equal(c.status, "failed");
    assert.match(c.error ?? "", /could not remove the old setting/);
    assert.doesNotMatch(c.error ?? "", /config\.patch|agent 500/, "no raw error for the customer");
    let b = await bindings(ocId);
    assert.equal(b.find((x) => x.credentialId === openai.id)!.state, "active", "the fallback is still there, as on the box");
    assert.equal(b.find((x) => x.credentialId === openai.id)!.role, "secondary");
    assert.ok(!settled.command, "nothing is pushed: the firewall went back to what the box runs");
    assert.equal(((await lastEvent("llm.failed"))?.payload as { changeId?: string } | undefined)?.changeId, changeId);

    // A firewall from before the `refused` flag: the message is enough.
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id, role: "primary" }));
    h = await beat();
    settled = await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [], failed: [{ vmId: ocId, error: ARRAY.replace("models.providers.controlclaw.models", "agents.defaults.model.fallbacks") }] } }]);
    c = await change(changeId);
    assert.equal(c.status, "failed");
    b = await bindings(ocId);
    assert.equal(b.find((x) => x.credentialId === codexId)!.role, "primary", "the slots did not move");
    assert.equal(b.find((x) => x.credentialId === openai.id)!.role, "secondary");
    assert.equal((await runGetLlmChange(ORG, changeId)).status, "failed");
  });

  await check("a bind the agent box refused leaves no live binding without a slot, and says why", async () => {
    const openai = (await cred("openai"))!;
    // OpenAI is the fallback, so making it the main model has to move ChatGPT: a deferred change.
    // Running for this case only: a push goes only to a box that is up.
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, ocId));
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id, role: "primary" }));
    const h = await beat();
    const settled = await beat([
      { command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [], failed: [{ vmId: ocId, error: REFUSED }] } },
    ]);
    const b = await bindings(ocId);
    assert.equal(b.find((x) => x.credentialId === codexId)!.role, "primary", "the slots did not move");
    assert.equal(b.find((x) => x.credentialId === openai.id)!.role, "secondary");
    assert.ok(!b.some((x) => x.state !== "removed" && x.role === null), "nothing is live without a slot");
    assert.match((await runGetLlmChange(ORG, changeId)).error ?? "", /rejected/, "the history says what the box refused");
    const v = await runListAgentLlm(ORG, ocId, "admin");
    assert.deepEqual(v.bindings.map((x) => x.role).sort(), ["primary", "secondary"]);
    // The firewall holds the model and the box did not take it: a push goes out, so the retry loop
    // behind `/ready` covers this box too (T-103: a new agent can be unreachable for its first bind).
    const p = settled.command ? settled : await beat();
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, ocId));
    assert.equal(p.command?.action, "llm.push");
    assert.equal(p.command?.payload.vmId, ocId);
    await beat([{ command_id: p.command!.id, ok: true, status: "applied", message: "", data: { vmId: ocId, applied: [], failed: [] } }]);
  });

  await check("a slow ChatGPT approval does not get blamed on the firewall", async () => {
    // A change is born when the person starts the login and only becomes queued once they approve
    // at OpenAI, which they have 15 minutes to do. Measuring the firewall's two-minute pickup
    // window from createdAt spent it on their time, so any sign-in slower than two minutes was
    // declared "never picked this up" the instant it was queued — firewall never even asked.
    const { changeId: slow } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: codexId, role: "primary" });
    const row = (await db.query.llmChange.findFirst({ where: eq(llmChange.id, slow) }))!;
    assert.equal(row.status, "queued");
    assert.ok(row.commandId, "queueing recorded the command");

    const longAgo = new Date(Date.now() - 14 * 60_000);
    await db.update(llmChange).set({ createdAt: longAgo }).where(eq(llmChange.id, slow));
    assert.equal((await runGetLlmChange(ORG, slow)).status, "queued", "a fresh command is not stale because the login was slow");

    // The command going unclaimed is what expires it, and only that.
    await db.update(firewallCommand).set({ createdAt: longAgo }).where(eq(firewallCommand.id, row.commandId!));
    const stale = await runGetLlmChange(ORG, slow);
    assert.equal(stale.status, "expired");
    assert.match(stale.error ?? "", /never picked this up/);
  });

  await check("a binding stored under the retired openai-codex prefix is rewritten, not pinned as-is", async () => {
    // What every ChatGPT binding written before 2026-09-17 looks like in the database. Signing in
    // again must not carry that dead prefix onto the new profile.
    await db
      .update(agentLlmBinding)
      .set({ model: "openai-codex/gpt-6.1-sol" })
      .where(and(eq(agentLlmBinding.vmId, ocId), eq(agentLlmBinding.credentialId, codexId)));

    const v = await runListAgentLlm(ORG, ocId, "admin");
    const shown = v.bindings.find((b) => b.credentialId === codexId)!;
    assert.equal(shown.model, "openai/gpt-6.1-sol", "the console offers the live ref, never the retired one");
    const p = await runListProviders(ORG, "admin");
    assert.equal(p.agents.find((x) => x.vmId === ocId)!.primary, "openai/gpt-6.1-sol", "and so does the providers page");

    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: codexId, role: "primary" }));
    const h = await beat();
    const a = (h.command!.payload.agents as Array<Record<string, unknown>>)[0];
    assert.equal(a.model, "openai/gpt-6.1-sol@openai:controlclaw-chatgpt", "the box gets the rewritten ref");
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
  });

  await check("a push failure on one agent marks that binding failed, the credential stays active", async () => {
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: codexId, model: "openai/gpt-5.4-mini", role: "primary" }));
    assert.equal((await change(changeId)).kind, "set_model");
    const h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [], failed: [{ vmId: ocId, error: REFUSED }] } }]);
    const b = (await bindings(ocId)).find((x) => x.credentialId === codexId)!;
    assert.equal(b.state, "failed");
    assert.match(b.lastError ?? "", /rejected/);
    assert.equal((await cred("openai_codex"))!.state, "active");
  });

  // Production, 2026-09-27: a switch to ChatGPT timed out on the firewall after 30 s, the rows were
  // failed and swept away, and the box had applied it — the console showed Kimi, the agent ran ChatGPT.
  await check("a bind the box did not answer in time is confirming, not failed, and the slots follow the firewall", async () => {
    const openai = (await cred("openai"))!;
    // Codex holds the main slot (failed from the check above) and OpenAI the fallback.
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id, role: "primary" }));
    const h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [], failed: [{ vmId: ocId, error: "The agent did not answer in time." }] } }]);
    const b = await bindings(ocId);
    const mine = b.find((x) => x.credentialId === openai.id)!;
    assert.equal(mine.state, "pending", "outcome unknown: not failed");
    assert.equal(mine.lastError, null);
    assert.equal(mine.role, "primary", "the firewall holds the new arrangement, so the rows do too");
    assert.equal(b.find((x) => x.credentialId === codexId)!.role, "secondary");
    const c = await change(changeId);
    assert.equal(c.status, "applied");
    assert.equal(c.error, null, "no error in the history while it is being confirmed");
    const v = await runListAgentLlm(ORG, ocId, "admin");
    assert.equal(v.bindings.find((x) => x.credentialId === openai.id)!.confirming, true);
  });

  await check("the box's report confirms it: pending becomes active, quietly", async () => {
    const openai = (await cred("openai"))!;
    const before = (await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "llm.synced")))).length;
    const changed = await syncAgentLlmFromBox({ id: ocId, name: agentName, domainSuffix: LEGACY_DOMAIN_SUFFIX, organizationId: ORG }, { primary: "openai/gpt-6.1-sol@openai:controlclaw", fallbacks: ["openai/gpt-5.4-mini@openai:controlclaw-chatgpt"] });
    assert.equal(changed, true);
    const b = await bindings(ocId);
    assert.equal(b.find((x) => x.credentialId === openai.id)!.state, "active");
    assert.equal(b.find((x) => x.credentialId === codexId)!.state, "active", "the box runs the fallback too");
    const after = (await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "llm.synced")))).length;
    assert.equal(after, before, "a confirmation is not news");
  });

  await check("rows that drifted from the box follow the box, with a line on the Activity page", async () => {
    const openai = (await cred("openai"))!;
    // The box runs ChatGPT with OpenAI as the fallback; the rows say the opposite.
    const drifted = { primary: "openai/gpt-5.4-mini@openai:controlclaw-chatgpt", fallbacks: ["openai/gpt-6.1-sol@openai:controlclaw"] };
    // A report read before the last change settled is older than the rows: it is not acted on.
    assert.equal(await syncAgentLlmFromBox({ id: ocId, name: agentName, domainSuffix: LEGACY_DOMAIN_SUFFIX, organizationId: ORG }, drifted, new Date(), new Date(Date.now() - 60 * 60_000)), false);
    const changed = await syncAgentLlmFromBox({ id: ocId, name: agentName, domainSuffix: LEGACY_DOMAIN_SUFFIX, organizationId: ORG }, { primary: "openai/gpt-5.4-mini@openai:controlclaw-chatgpt", fallbacks: ["openai/gpt-6.1-sol@openai:controlclaw"] });
    assert.equal(changed, true);
    const b = await bindings(ocId);
    assert.equal(b.find((x) => x.credentialId === codexId)!.role, "primary");
    assert.equal(b.find((x) => x.credentialId === openai.id)!.role, "secondary");
    assert.match(String(((await lastEvent("llm.synced"))?.payload as { summary?: string }).summary), /running ChatGPT gpt-5\.4-mini, falling back to OpenAI gpt-6\.1-sol/);
    // And not while a change for the agent is open.
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id, role: "primary" }));
    assert.equal(await syncAgentLlmFromBox({ id: ocId, name: agentName, domainSuffix: LEGACY_DOMAIN_SUFFIX, organizationId: ORG }, { primary: "openai/gpt-6.1-sol@openai:controlclaw", fallbacks: [] }), false);
    await runCancelLlmChange(ORG, ADMIN, changeId);
    // The proposal and the cancel both go out; drain them so the next check starts on a quiet queue.
    for (let i = 0; i < 2; i++) {
      const q = await beat();
      if (q.command) await beat([{ command_id: q.command.id, ok: true, status: "cancelled", message: "", data: { changeId } }]);
    }
    assert.equal((await bindings(ocId)).find((x) => x.credentialId === codexId)!.role, "primary", "the rows are as the box has them");
  });

  await check("a confirming binding the box never shows is failed after the grace period and pushed again", async () => {
    const openai = (await cred("openai"))!;
    ({ changeId } = await runBindAgent(ORG, ADMIN, { vmId: ocId, credentialId: openai.id, role: "primary" }));
    const h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [], failed: [{ vmId: ocId, error: "The agent did not answer in time.", timedOut: true }] } }]);
    const report = { primary: "openai/gpt-5.4-mini@openai:controlclaw-chatgpt", fallbacks: [] };    assert.equal(await syncAgentLlmFromBox({ id: ocId, name: agentName, domainSuffix: LEGACY_DOMAIN_SUFFIX, organizationId: ORG }, report), false, "still inside the grace period");
    const later = new Date(Date.now() + LLM_CONFIRM_GRACE_MS + 1_000);
    assert.equal(await syncAgentLlmFromBox({ id: ocId, name: agentName, domainSuffix: LEGACY_DOMAIN_SUFFIX, organizationId: ORG }, report, later), true);
    const mine = (await bindings(ocId)).find((x) => x.credentialId === openai.id)!;
    assert.equal(mine.state, "failed");
    assert.match(mine.lastError ?? "", /hasn’t switched/);
    const push = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "llm.push")), orderBy: [desc(firewallCommand.createdAt)] });
    assert.equal(push?.payload.vmId, ocId, "the firewall is asked to send it again");
    // Hand the push out and settle it, so the checks below start from a quiet queue.
    const p = await beat();
    assert.equal(p.command?.action, "llm.push");
    await beat([{ command_id: p.command!.id, ok: true, status: "applied", message: "", data: { vmId: ocId, applied: [openai.id], failed: [] } }]);
  });

  await check("removing the default credential unbinds it everywhere and promotes another default", async () => {
    const openai = (await cred("openai"))!;
    ({ changeId } = await runRemoveCredential(ORG, ADMIN, openai.id));
    const h = await beat();
    assert.equal(h.command?.payload.kind, "remove");
    assert.equal((h.command!.payload.agents as unknown[]).length, 1);
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [ocId], failed: [] } }]);
    assert.equal((await cred("openai"))!.state, "removed");
    assert.equal((await bindings(ocId)).find((x) => x.credentialId === openai.id)!.state, "removed");
    assert.equal((await cred("openai_codex"))!.isDefault, true);
  });

  await check("a refresh failure reported by the firewall marks the credential failed and takes its default flag", async () => {
    assert.equal((await cred("openai_codex"))!.isDefault, true, "it is the organisation's default going in");
    await beat([{ command_id: `llm.refresh:${codexId}`, ok: false, status: "failed", message: "Token refresh refused: revoked. Connect the account again." }]);
    const row = (await cred("openai_codex"))!;
    assert.equal(row.state, "failed");
    assert.match(row.lastError ?? "", /Connect the account again/);
    // A dead credential must not keep the flag: it is not a provider any more, so the org can be
    // offered the included AI tokens and they can become the default that agents are bound to.
    assert.equal(row.isDefault, false);
    assert.equal((await lastEvent("llm.failed"))?.type, "llm.failed");
  });

  await check("the firewall's timed check: a report it works again, and the inventory when a report went missing (T-famfix)", async () => {
    const failedEvents = async () => (await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "llm.failed")))).length;
    const before = await failedEvents();
    // Said again while it is failed: nothing new.
    await beat([{ command_id: `llm.refresh:${codexId}`, ok: false, status: "failed", message: "ChatGPT no longer accepts this sign-in. Sign in again." }]);
    assert.equal(await failedEvents(), before, "a failure already recorded is not recorded twice");
    assert.match((await cred("openai_codex"))!.lastError ?? "", /Connect the account again/);
    // It works again: active, without the error, and Activity says so.
    await beat([{ command_id: `llm.refresh:${codexId}`, ok: true, status: "applied", message: "" }]);
    let row = (await cred("openai_codex"))!;
    assert.equal(row.state, "active");
    assert.equal(row.lastError, null);
    assert.match(String(((await lastEvent("llm.synced"))?.payload as { summary?: string } | undefined)?.summary ?? ""), /sign-in works again/);
    // The report of the next failure is lost; the beat's inventory still says so.
    await beat([], { inventory: { credentials: [{ id: codexId, provider: "openai", failed: true }] } });
    row = (await cred("openai_codex"))!;
    assert.equal(row.state, "failed");
    assert.equal(row.lastError, "This sign-in stopped working. Sign in again.");
    assert.equal(await failedEvents(), before + 1);
    // A firewall from before the check sends no `failed`: nothing is read from it.
    await db.update(llmCredential).set({ state: "active", lastError: null }).where(eq(llmCredential.id, codexId));
    await beat([], { inventory: { credentials: [{ id: codexId, provider: "openai" }] } });
    assert.equal((await cred("openai_codex"))!.state, "active");
    // Back to how the next check expects it.
    await db.update(llmCredential).set({ state: "failed", lastError: "Token refresh refused: revoked. Connect the account again.", isDefault: false }).where(eq(llmCredential.id, codexId));
  });

  await check("reconnecting that account takes the default back from the included tokens", async () => {
    // With the flag cleared above, the org falls to the included tokens — which is the point. But
    // a reconnect goes down the `replace` path, which leaves `isDefault` alone, so without
    // `adoptDefaultAfterRevival` the org would silently stay on the included tokens for every
    // agent it made afterwards, having just fixed its own key.
    // The org fell to the included tokens when the login died, which is the point of that change.
    const standIn = cuid();
    await db
      .insert(llmCredential)
      .values({ id: standIn, organizationId: ORG, provider: "controlclaw_included", kind: "api_key", hint: "Included", placeholder: "vck-cc-included-x", state: "active", isDefault: true });

    changeId = (await runStartCodexLogin(ORG, ADMIN)).id;
    await db.update(llmChange).set({ loginLastPollAt: new Date(Date.now() - 60_000) }).where(eq(llmChange.id, changeId));
    await runGetLlmChange(ORG, changeId);
    await db.update(llmChange).set({ loginLastPollAt: new Date(Date.now() - 60_000) }).where(eq(llmChange.id, changeId));
    assert.equal((await runGetLlmChange(ORG, changeId)).status, "queued");
    assert.equal((await change(changeId)).kind, "replace", "a credential that is not removed is replaced, not added");
    const h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [], failed: [] } }]);

    assert.equal((await cred("openai_codex"))!.state, "active");
    assert.equal((await cred("openai_codex"))!.isDefault, true, "the organisation's own key has the default back");
    assert.equal((await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, standIn) }))!.isDefault, false, "and the included tokens let go of it");
    await db.delete(llmCredential).where(eq(llmCredential.id, standIn));
    pollsUntilReady = 1;
  });

  await check("an agent turning ready queues llm.push for the firewall", async () => {
    await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, ocId));
    const token = await signJwt({ vmId: ocId }, ocKeys.privateKey);
    const res = await readyPOST(req("/api/vm-agent/ready", {}, token));
    assert.equal(res.status, 200);
    const h = await beat();
    assert.equal(h.command?.action, "llm.push");
    assert.equal(h.command?.payload.vmId, ocId);
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { vmId: ocId, applied: [codexId], failed: [] } }]);
    assert.equal((await bindings(ocId)).find((x) => x.credentialId === codexId)!.state, "active");
  });

  await check("a push the box did not answer is sent again on a later beat, and the console says applying meanwhile", async () => {
    await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, ocId));
    const token = await signJwt({ vmId: ocId }, ocKeys.privateKey);
    assert.equal((await readyPOST(req("/api/vm-agent/ready", {}, token))).status, 200);
    const first = await beat();
    assert.equal(first.command?.action, "llm.push");
    const failedBefore = (await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "llm.failed")))).length;
    const timedOut = { vmId: ocId, applied: [], failed: [{ vmId: ocId, error: "The agent did not answer in time." }] };
    const again = await beat([{ command_id: first.command!.id, ok: false, status: "failed", message: "The agent did not answer in time.", data: timedOut }]);
    assert.equal(again.command, null, "not straight away: the box is given 30 s");
    assert.equal((await bindings(ocId)).find((x) => x.credentialId === codexId)!.state, "failed");
    const failedAfter = (await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "llm.failed")))).length;
    assert.equal(failedAfter, failedBefore, "no Activity line for a failure that will be retried");
    const view = await runListAgentLlm(ORG, ocId, "owner");
    assert.equal(view.bindings.find((b) => b.credentialId === codexId)!.retrying, true, "the model page says Applying model…");

    // 30 s later, as far as the plan is concerned.
    await db.update(firewallCommand).set({ updatedAt: new Date(Date.now() - 31_000) }).where(eq(firewallCommand.id, first.command!.id));
    const retry = await beat();
    assert.equal(retry.command?.action, "llm.push", "sent again");
    assert.equal(retry.command?.payload.vmId, ocId);
    await beat([{ command_id: retry.command!.id, ok: true, status: "applied", message: "", data: { vmId: ocId, applied: [codexId], failed: [] } }]);
    assert.equal((await bindings(ocId)).find((x) => x.credentialId === codexId)!.state, "active");
    assert.equal(((await lastEvent("llm.applied"))?.payload as { kind?: string } | undefined)?.kind, "push", "the recovery is on the Activity page");
  });

  await check("the create dialog says what a new agent will answer with, and that no code is needed", async () => {
    assert.deepEqual(await runNewAgentModel(ORG), { providerName: "ChatGPT", model: "gpt-6.1-sol", inUse: true, firewall: "other" });
  });

  await check("a new agent turning ready gets the org default proposed as its main model", async () => {
    await db.insert(vm).values({ id: oc2Id, organizationId: ORG, name: `llm-two-${oc2Id.slice(0, 6)}`, status: "initializing", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: oc2Keys.publicKey, ...box });
    const token = await signJwt({ vmId: oc2Id }, oc2Keys.privateKey);
    const res = await readyPOST(req("/api/vm-agent/ready", {}, token));
    assert.equal(res.status, 200);
    const h = await beat();
    assert.equal(h.command?.action, "llm.propose");
    assert.equal(h.command?.payload.kind, "bind");
    const a = (h.command!.payload.agents as Array<Record<string, unknown>>)[0];
    assert.equal(a.vmId, oc2Id);
    assert.equal(a.model, "openai/gpt-6.1-sol@openai:controlclaw-chatgpt");
    const c = (await db.query.llmChange.findFirst({ where: and(eq(llmChange.organizationId, ORG), eq(llmChange.vmId, oc2Id)) }))!;
    assert.equal(c.requestedByUserId, null);
    assert.equal((await bindings(oc2Id))[0].state, "pending");
  });

  await check("the firewall applies it with the agent's creation: no code, and the history and Activity say so", async () => {
    const c = (await db.query.llmChange.findFirst({ where: and(eq(llmChange.organizationId, ORG), eq(llmChange.vmId, oc2Id)) }))!;
    await beat([{ command_id: c.commandId, ok: true, status: "applied", message: "", data: { changeId: c.id, summary: c.summary, tofu: false, newAgent: true, applied: [oc2Id], failed: [] } }]);
    const row = await change(c.id);
    assert.equal(row.status, "applied");
    assert.equal(row.tofu, false);
    assert.equal(row.sentVia, NEW_AGENT_SENT_VIA);
    const view = await runGetLlmChange(ORG, c.id);
    assert.equal(view.withNewAgent, true);
    assert.equal(view.sentVia, null, "the marker is never shown as a channel");
    const ev = (await lastEvent("llm.applied"))!.payload as { newAgent?: boolean; sentVia?: string | null; tofu?: boolean };
    assert.equal(ev.newAgent, true);
    assert.equal(ev.sentVia, null);
    assert.equal(ev.tofu, false);
    assert.equal((await bindings(oc2Id))[0].state, "active");
  });

  // ---- the firewall's beat puts the included tokens back on agents that have no model ----

  const agentChanges = async (vmId: string) => db.query.llmChange.findMany({ where: eq(llmChange.vmId, vmId) });
  const liveBindings = async (vmId: string) => (await bindings(vmId)).filter((b) => b.state !== "removed");
  async function addAgent(id: string, n: number) {
    await db.insert(vm).values({ id, organizationId: ORG, name: `llm-sweep${n}-${id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: `10.0.0.${n}`, vmPublicKey: generateEd25519Keypair().publicKey, ...box });
  }

  await check("an organisation running on its own key is not swept: an agent with no model stays as it is", async () => {
    // Settle the proposal the previous case left open, or nothing else can be proposed.
    const open = (await db.query.llmChange.findFirst({ where: and(eq(llmChange.organizationId, ORG), eq(llmChange.vmId, oc2Id)) }))!;
    await beat([{ command_id: open.commandId, ok: true, status: "applied", message: "", data: { changeId: open.id, tofu: false, applied: [oc2Id], failed: [] } }]);

    await addAgent(oc3Id, 5);
    assert.equal((await cred("openai_codex"))!.isDefault, true, "the organisation's default is its own ChatGPT login");
    const h = await beat();
    assert.equal(h.command, null);
    assert.deepEqual(await agentChanges(oc3Id), [], "nothing is proposed: an org on its own keys decides for itself");
    assert.equal((await bindings(oc3Id)).length, 0);
  });

  let includedId = "";
  await check("an agent that came up before the included credential was active is bound on a later beat", async () => {
    includedId = cuid();
    await db.update(llmCredential).set({ isDefault: false }).where(eq(llmCredential.organizationId, ORG));
    await db
      .insert(llmCredential)
      .values({ id: includedId, organizationId: ORG, provider: "controlclaw_included", kind: "api_key", hint: "Included", placeholder: "vck-cc-included-xxxx", state: "active", isDefault: true });

    const h = await beat();
    assert.equal(h.command?.action, "llm.propose");
    assert.equal(h.command?.payload.kind, "bind");
    assert.equal(h.command?.payload.provider, "controlclaw");
    const a = (h.command!.payload.agents as Array<Record<string, unknown>>)[0];
    assert.equal(a.vmId, oc3Id);
    assert.equal(a.model, "controlclaw/moonshotai/kimi-k2.6@controlclaw:included");
    const c = (await db.query.llmChange.findFirst({ where: eq(llmChange.vmId, oc3Id) }))!;
    assert.equal(c.requestedByUserId, null, "nobody asked for this; the control plane did");
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId: c.id, tofu: false, applied: [oc3Id], failed: [] } }]);
    assert.equal((await liveBindings(oc3Id))[0].state, "active");
  });

  await check("an agent that already has a binding is left alone, and nothing is swept while another change is open", async () => {
    const count = async () => (await db.query.llmChange.findMany({ where: eq(llmChange.organizationId, ORG) })).length;
    const before = await count();
    await beat();
    assert.equal(await count(), before, "every agent has a model, so the beat writes no row at all");

    await addAgent(oc4Id, 6);
    // Something of this organisation is already with the firewall.
    const busy = cuid();
    await db
      .insert(llmChange)
      .values({ id: busy, organizationId: ORG, provider: "openai", kind: "add", summary: "a key on its way", status: "awaiting_code", expiresAt: new Date(Date.now() + 600_000) });
    await beat();
    assert.deepEqual(await agentChanges(oc4Id), [], "one change at a time per organisation");
    await db.update(llmChange).set({ status: "cancelled" }).where(eq(llmChange.id, busy));
  });

  await check("a code nobody answered is not asked for again once it is cancelled", async () => {
    let h = await beat();
    assert.equal(h.command?.action, "llm.propose", "now that the org is free, the new agent is proposed");
    const auto = (await db.query.llmChange.findFirst({ where: eq(llmChange.vmId, oc4Id) }))!;
    assert.equal(auto.requestedByUserId, null);
    await runCancelLlmChange(ORG, ADMIN, auto.id);
    h = await beat();
    assert.equal(h.command?.action, "llm.cancel");
    await beat([{ command_id: h.command!.id, ok: true, status: "cancelled", message: "", data: { changeId: auto.id } }]);
    await beat();
    assert.equal((await agentChanges(oc4Id)).length, 1, "a person said no; it is not asked again");
    assert.equal((await liveBindings(oc4Id)).length, 0);
  });

  await check("a model taken off on purpose is not put back", async () => {
    ({ changeId } = await runUnbindAgent(ORG, ADMIN, { vmId: oc3Id, credentialId: includedId }));
    const h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, applied: [oc3Id], failed: [] } }]);
    assert.equal((await liveBindings(oc3Id)).length, 0, "the agent has no model now");
    const before = (await agentChanges(oc3Id)).length;
    await beat();
    await beat();
    assert.equal((await agentChanges(oc3Id)).length, before, "and it is left that way");
  });

  await check("an automatic bind that expired is retried once the window has passed, not on the next beat", async () => {
    await addAgent(oc5Id, 7);
    let h = await beat();
    assert.equal(h.command?.action, "llm.propose");
    const auto = (await db.query.llmChange.findFirst({ where: eq(llmChange.vmId, oc5Id) }))!;
    // The firewall sent a code and nobody typed it.
    await db.update(llmChange).set({ status: "expired", error: "The code expired" }).where(eq(llmChange.id, auto.id));
    await db.update(agentLlmBinding).set({ state: "removed", role: null }).where(eq(agentLlmBinding.vmId, oc5Id));
    await beat();
    assert.equal((await agentChanges(oc5Id)).length, 1, "not on the very next beat");

    await db.update(llmChange).set({ createdAt: new Date(Date.now() - 11 * 60_000) }).where(eq(llmChange.id, auto.id));
    h = await beat();
    assert.equal(h.command?.action, "llm.propose");
    assert.equal((await agentChanges(oc5Id)).length, 2, "past the window it asks again");
    const c = (await db.query.llmChange.findFirst({ where: and(eq(llmChange.vmId, oc5Id), eq(llmChange.status, "queued")) }))!;
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId: c.id, tofu: false, applied: [oc5Id], failed: [] } }]);
    assert.equal((await liveBindings(oc5Id))[0].state, "active");
  });

  await check("agents left without a model on purpose do not crowd out a new one", async () => {
    // oc3 (unbound on purpose) and oc4 (cancelled) are both blocked for good. The sweep walks
    // every unbound agent in creation order rather than a window of the first few, so a handful
    // of agents left mute on purpose cannot hide the agents created after them.
    const blockedBefore = [(await agentChanges(oc3Id)).length, (await agentChanges(oc4Id)).length];
    const fresh = cuid();
    await addAgent(fresh, 8);
    const h = await beat();
    assert.equal(h.command?.action, "llm.propose", "the new agent is proposed, not starved behind the blocked ones");
    const c = (await db.query.llmChange.findFirst({ where: eq(llmChange.vmId, fresh) }))!;
    await beat([{ command_id: h.command!.id, ok: true, status: "applied", message: "", data: { changeId: c.id, tofu: false, applied: [fresh], failed: [] } }]);
    assert.equal((await liveBindings(fresh))[0].state, "active");
    assert.deepEqual([(await agentChanges(oc3Id)).length, (await agentChanges(oc4Id)).length], blockedBefore, "and the blocked ones are still left alone");
    assert.equal((await liveBindings(oc3Id)).length, 0);
    assert.equal((await liveBindings(oc4Id)).length, 0);
  });

  await check("a chatty agent's history cannot hide a quiet agent's own", async () => {
    // Reading every candidate's history in one query with a shared row limit looks cheaper and is
    // wrong: the rows are not handed out evenly. Give one unbound agent far more history than the
    // window and the other's would come back empty — and an empty history reads as "nobody ever
    // asked", which is how a model somebody took off on purpose gets put back.
    const noisy = cuid();
    await addAgent(noisy, 9);
    const rows = Array.from({ length: LLM_REBIND_HISTORY_ROWS * 3 }, (_, i) => ({
      id: cuid(),
      organizationId: ORG,
      vmId: noisy,
      provider: "controlclaw_included" as const,
      kind: "bind" as const,
      summary: `noise ${i}`,
      status: "failed" as const,
      requestedByUserId: USER,
      createdAt: new Date(Date.now() - i * 1_000),
    }));
    await db.insert(llmChange).values(rows);

    const before = (await agentChanges(oc3Id)).length;
    await beat();
    await beat();
    assert.equal((await agentChanges(oc3Id)).length, before, "the agent whose model was taken off is still left alone");
    assert.equal((await liveBindings(oc3Id)).length, 0);
  });

  await check("more blocked agents than the per-beat window still cannot hide a new one", async () => {
    // Past the cap the sweep walks a rotating slice, so a crowd of agents left mute on purpose
    // cannot park at the front of the list for good. Eight more blocked agents on top of the ones
    // the checks above left behind, against a window of five: the newcomer, which nobody has ever
    // asked about, still gets its proposal.
    //
    // **How many beats that takes is a wall-clock question, so this waits instead of counting.**
    // The offset is `floor(now / 1000) % candidates` (`llm.server.ts`), so it only moves when the
    // second does — and with a dozen candidates a fixed handful of beats can legitimately miss the
    // newcomer when they land on an unlucky stride of seconds. That is not a fault in the rotation,
    // which is what this case is about; it was the case trying to assert a "within a few beats"
    // property by guessing at the clock. Measured on 2026-09-29, before this file was touched:
    // three runs in five failed this way on `main`.
    const blocked: string[] = [];
    for (let i = 0; i < 8; i++) {
      const id = cuid();
      blocked.push(id);
      await addAgent(id, 20 + i);
      // Each one already carries a person's "no".
      await db.insert(llmChange).values({
        id: cuid(),
        organizationId: ORG,
        vmId: id,
        provider: "controlclaw_included",
        kind: "unbind",
        summary: "someone took the model off",
        status: "applied",
        requestedByUserId: USER,
        createdAt: new Date(Date.now() - 60_000),
      });
    }
    const newcomer = cuid();
    await addAgent(newcomer, 30);

    // Beat until the rotation comes round, sleeping past a second boundary each time so the offset
    // actually moves. Bounded generously — it is normally reached in one to three beats — and the
    // bound is what fails the case if the rotation is broken.
    let proposed = null;
    for (let i = 0; i < 40 && !proposed; i++) {
      const h = await beat();
      if (h.command?.action === "llm.propose") proposed = h.command;
      else await new Promise((r) => setTimeout(r, 1050));
    }
    assert.ok(proposed, "the newcomer was never reached, so the rotation is not rotating");
    assert.equal((proposed!.payload.agents as Array<{ vmId: string }>)[0].vmId, newcomer);
    for (const id of blocked) assert.equal((await liveBindings(id)).length, 0, "and every blocked agent is still left alone");

    const c = (await db.query.llmChange.findFirst({ where: and(eq(llmChange.vmId, newcomer), eq(llmChange.status, "queued")) }))!;
    await beat([{ command_id: proposed!.id, ok: true, status: "applied", message: "", data: { changeId: c.id, tofu: false, applied: [newcomer], failed: [] } }]);
  });

  await check("a live check goes to the firewall, reads back what the provider said, and a sign-in taken again is a provider again", async () => {
    const codex = (await cred("openai_codex"))!;
    await assert.rejects(runCheckLlmCredential(ORG, { userId: USER, memberRole: "member" }, { credentialId: codex.id }), /Insufficient permissions/);
    await assert.rejects(runCheckLlmCredential(ORG, ADMIN, { credentialId: "cred-of-nobody" }), /Provider not found/);
    // The sign-in died: the firewall's refresh was refused.
    await beat([{ command_id: `llm.refresh:${codex.id}`, ok: false, status: "failed", message: "Token refresh refused: revoked. Connect the account again." }]);
    assert.equal((await cred("openai_codex"))!.state, "failed");

    const started = await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id });
    assert.equal(started.state, "pending");
    const commandId = started.state === "pending" ? started.commandId : "";
    const h = await beat();
    assert.equal(h.command?.action, "llm.check");
    assert.deepEqual(h.command?.payload.credentialId, codex.id);
    assert.equal((await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id, commandId })).state, "pending", "handed out, not answered yet");
    await beat([{ command_id: h.command!.id, ok: true, status: "done", message: "", data: { known: true, result: "ok", httpStatus: 200 } }]);
    const done = await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id, commandId });
    assert.equal(done.state, "done");
    if (done.state === "done") {
      assert.equal(done.line.result, "ok");
      assert.equal(done.line.text, "It works. ChatGPT accepted the sign-in just now.");
    }
    const row = (await cred("openai_codex"))!;
    assert.equal(row.state, "active", "the firewall cleared its failure, so the console follows");
    assert.equal(row.lastError, null);
    assert.equal(((await lastEvent("llm.synced"))?.payload as { summary?: string } | undefined)?.summary, "ChatGPT sign-in works again");
    await assert.rejects(runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id, commandId: "not-a-check" }), /That check is gone/);
  });

  await check("a check asked again within a minute takes the one running or its answer, and queues nothing", async () => {
    await ageChecks();
    const key = { id: cuid() };
    await db.insert(llmCredential).values({ id: key.id, organizationId: ORG, provider: "openrouter", kind: "api_key", hint: "…OR11", placeholder: "cc-openrouter-xxxx", state: "active", isDefault: false });
    const first = await runCheckLlmCredential(ORG, ADMIN, { credentialId: key.id });
    assert.equal(first.state, "pending");
    const firstId = first.state === "pending" ? first.commandId : "";
    // An agent calling model_check in a loop: every call gets the same check.
    for (let i = 0; i < 5; i++) {
      const again = await runCheckLlmCredential(ORG, ADMIN, { credentialId: key.id });
      assert.deepEqual(again, { state: "pending", commandId: firstId });
    }
    assert.equal(await llmChecks(key.id), 1, "one command for six checks");
    const h = await beat();
    assert.equal(h.command?.id, firstId);
    await beat([{ command_id: firstId, ok: true, status: "done", message: "", data: { known: true, result: "refused", httpStatus: 401 } }]);
    const answered = await runCheckLlmCredential(ORG, ADMIN, { credentialId: key.id });
    assert.equal(answered.state === "done" && answered.line.result, "refused", "the answer, not a new check");
    assert.equal(await llmChecks(key.id), 1);
    // Another credential has its own check.
    const codex = (await cred("openai_codex"))!;
    assert.equal((await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id })).state, "pending");
    const codexCheck = (await beat()).command!;
    await beat([{ command_id: codexCheck.id, ok: true, status: "done", message: "", data: { known: true, result: "ok", httpStatus: 200 } }]);
    // A minute later it is a new check.
    await ageChecks();
    const later = await runCheckLlmCredential(ORG, ADMIN, { credentialId: key.id });
    assert.equal(later.state, "pending");
    assert.notEqual(later.state === "pending" && later.commandId, firstId);
    assert.equal(await llmChecks(key.id), 2);
    const laterCheck = (await beat()).command!;
    await beat([{ command_id: laterCheck.id, ok: true, status: "done", message: "", data: { known: true, result: "ok", httpStatus: 200 } }]);
    await ageChecks();
    await db.delete(llmCredential).where(eq(llmCredential.id, key.id));
  });

  await check("a sign-in a check took again is active before its check reads as done", async () => {
    await ageChecks();
    const codex = (await cred("openai_codex"))!;
    await beat([{ command_id: `llm.refresh:${codex.id}`, ok: false, status: "failed", message: "Token refresh refused: revoked. Connect the account again." }]);
    assert.equal((await cred("openai_codex"))!.state, "failed");
    const started = await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id });
    const commandId = started.state === "pending" ? started.commandId : "";
    await beat();
    const firewall = (await db.query.vm.findFirst({ where: eq(vm.id, mitmId) }))!;
    const result = { command_id: commandId, ok: true, status: "done", message: "", data: { known: true, result: "ok", httpStatus: 200 } };
    // What the beat does first, on its own: the credential moves while the command is still open.
    await onLlmCheckLanding(firewall, result);
    assert.equal((await cred("openai_codex"))!.state, "active");
    assert.equal((await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId) }))!.status, "sent");
    await beat([result]);
    const done = await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id, commandId });
    assert.equal(done.state === "done" && done.line.result, "ok");
    // A replayed beat finds the command settled and changes nothing.
    await beat([{ command_id: `llm.refresh:${codex.id}`, ok: false, status: "failed", message: "Token refresh refused: revoked. Connect the account again." }]);
    await onLlmCheckLanding(firewall, result);
    assert.equal((await cred("openai_codex"))!.state, "failed");
    await beat([{ command_id: commandId, ok: true, status: "done", message: "", data: { known: true, result: "ok", httpStatus: 200 } }]);
    assert.equal((await cred("openai_codex"))!.state, "failed");
    await db.update(llmCredential).set({ state: "active", lastError: null }).where(eq(llmCredential.id, codex.id));
    await ageChecks();
  });

  await check("a check an older firewall does not know, or never answers, says so", async () => {
    const codex = (await cred("openai_codex"))!;
    await ageChecks();
    const first = await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id });
    const commandId = first.state === "pending" ? first.commandId : "";
    const h = await beat();
    await beat([{ command_id: h.command!.id, ok: false, status: "failed", message: "unknown action llm.check" }]);
    const old = await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id, commandId });
    assert.equal(old.state === "done" && old.line.result, "outdated");
    assert.equal((await cred("openai_codex"))!.state, "active", "and changes nothing");

    await ageChecks();
    const late = await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id });
    const lateId = late.state === "pending" ? late.commandId : "";
    // Asked two minutes ago and still with the firewall, which is up: it did not answer.
    await db.update(firewallCommand).set({ createdAt: new Date(Date.now() - 2 * 60_000) }).where(eq(firewallCommand.id, lateId));
    const answer = await runCheckLlmCredential(ORG, ADMIN, { credentialId: codex.id, commandId: lateId });
    assert.equal(answer.state === "done" && answer.line.result, "timeout");
    await db.update(firewallCommand).set({ status: "expired" }).where(eq(firewallCommand.id, lateId));
  });

  await check("no secret anywhere in the org's tables", async () => {
    const dump = JSON.stringify([
      await db.query.llmCredential.findMany({ where: eq(llmCredential.organizationId, ORG) }),
      await db.query.llmChange.findMany({ where: eq(llmChange.organizationId, ORG) }),
      await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) }),
      await db.select().from(event).where(eq(event.organizationId, ORG)),
    ]);
    for (const s of [KEY, "newkeyzzzz", "refresh-1", ACCESS, "dev-1"]) assert.ok(!dump.includes(s), `found ${s.slice(0, 12)} in the tables`);
  });

  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  if (ORG) await deleteThrowawayOrg(ORG).catch(() => undefined);
  process.exit(1);
});
