import assert from "node:assert/strict";
import { poolTarget, readyPoolEnvironment, poolLabels, poolLabelsMatch, poolBackoffMs, poolPaymentEligible, CLAIM_WATCH_DELAYS_S, POOL_CLAIM_TIMEOUT_MS, describeClaimProgress, silentClaimMembers, POOL_CLAIM_SILENT_MS, claimOutcome, type ClaimMemberFacts, type ClaimSummary, type PoolStats } from "./ready-pool";
import { poolCloudInit, deletePoolResource, handoffPoolFirewall } from "./ready-pool-provider";
import { firstProvisionVars } from "./provisioning-vars";

process.env.VM_PROXY_IP = "203.0.113.9";

const stats: PoolStats = { asOf: new Date().toISOString(), hourly: [], level: { ready: 0, warming: 0, creating: 0, claimed: 0, retiring: 0 } };
const target = (enabled: boolean, targetCount: number) => poolTarget({ size: "small", location: "nbg1", now: new Date(), stats, config: { enabled, targetCount } });
assert.equal(target(false, 4), 0);
assert.equal(target(true, 2), 2);
assert.equal(target(true, 50), 4);
assert.equal(target(true, -1), 0);
assert.equal(readyPoolEnvironment({ VERCEL_ENV: "production", READY_POOL_ENVIRONMENT: "dev-foo" }), "production");
for (const name of [undefined, "production", "dev-", "dev-ONE", "dev-one/another", "preview-one.two"]) assert.equal(readyPoolEnvironment({ READY_POOL_ENVIRONMENT: name }), null);
assert.equal(readyPoolEnvironment({ READY_POOL_ENVIRONMENT: "preview-pr-260" }), "preview-pr-260");
const labels = poolLabels("dev-one", "pair-one", "box-one");
assert.ok(poolLabelsMatch(labels, "dev-one", "pair-one", "box-one"));
assert.ok(!poolLabelsMatch(labels, "production", "pair-one"));
assert.ok(!poolLabelsMatch(labels, "dev-one", "pair-two"));
assert.ok(!poolLabelsMatch(labels, "dev-one", "pair-one", "box-two"));
assert.deepEqual([1, 2, 3, 9].map(poolBackoffMs), [300000, 900000, 3600000, 3600000]);
// The claim watcher: five-second checks through the 60-second target, eleven minutes in all, past
// the claim deadline, in at most 38 checks (the flat five seconds took 133).
const watched = CLAIM_WATCH_DELAYS_S.reduce((a, b) => a + b, 0);
assert.equal(watched, 660);
assert.ok(CLAIM_WATCH_DELAYS_S.slice(0, 12).every((s) => s === 5));
assert.ok(watched * 1000 > POOL_CLAIM_TIMEOUT_MS);
assert.equal(CLAIM_WATCH_DELAYS_S.length + 1, 38);
const cloud = poolCloudInit({ boxId: "box-one", token: "f".repeat(64), role: "mitm", neutralName: "p-box-one", domainSuffix: "vm.controlclaw.com", appUrl: "https://app.test",
  image: { id: 1, commit: "a".repeat(40), repo: "https://code.test/repo.git", branch: "main" } });
const config = JSON.parse(cloud.slice("#cloud-config\n".length));
assert.equal(config.write_files[0].permissions, "0600");
const envelope = JSON.parse(config.write_files[0].content);
assert.equal(envelope.pool_proxy_ip, "203.0.113.9");
assert.deepEqual(Object.keys(envelope).sort(), ["pool_api_url", "pool_box_id", "pool_branch", "pool_commit", "pool_repo", "pool_role", "pool_token", "pool_hostname", "pool_proxy_ip", "pool_firewall_ip"].sort());
assert.ok(!/vm_hostname|vm_private_key|saas_private_key|bootstrap_token|luks_recovery|org_id/.test(cloud));
assert.ok(cloud.includes("pool.yml"));
assert.deepEqual(config.ssh_genkeytypes, []);
const vars = firstProvisionVars({ role: "mitm", vmId: "vm", organizationId: "org", hostname: "mitm.test", appUrl: "https://app.test",
  bootstrapToken: "bootstrap", saasPublicKey: "public", proxyIp: "1.2.3.4", updatePin: {}, encryption: { disk_encryption: "true" } });
assert.equal(vars.org_id, "org");
assert.equal(vars.disk_encryption, "true");
assert.ok(!("vm_private_key" in vars));

async function main() {
  const real = globalThis.fetch;
  process.env.CONTROLCLAW_HCLOUD_TOKEN = "stub";
  const calls: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    calls.push(init?.method ?? "GET");
    return Response.json({ server: { labels: poolLabels("production", "pair-one") } });
  }) as typeof fetch;
  try {
    await assert.rejects(() => deletePoolResource("dev-one", "pair-one", "servers", 1), /scope/);
    assert.deepEqual(calls, ["GET"], "wrong environment must never reach provider DELETE");
    const attached = new Set([2]);
    const writes: string[] = [];
    globalThis.fetch = (async (input, init) => {
      assert.ok(init?.signal, "pool provider calls have a deadline");
      const path = new URL(String(input)).pathname;
      if (path === "/v1/servers/1") return Response.json({ server: { labels, public_net: { firewalls: [...attached].map((id) => ({ id })) } } });
      writes.push(path);
      if (path === "/v1/firewalls/3/actions/apply_to_resources") attached.add(3);
      else if (path === "/v1/firewalls/2/actions/remove_from_resources") attached.delete(2);
      else throw new Error("Unexpected firewall action");
      return Response.json({ actions: [] });
    }) as typeof fetch;
    await handoffPoolFirewall("dev-one", "pair-one", "box-one", 1, 3, 2);
    await handoffPoolFirewall("dev-one", "pair-one", "box-one", 1, 3, 2);
    assert.equal(writes.length, 2, "a handoff retry must not detach an already removed firewall");
    await assert.rejects(() => handoffPoolFirewall("production", "pair-one", "box-one", 1, 3, 2), /scope/);
    assert.equal(writes.length, 2, "a foreign environment cannot change attachments");
  } finally { globalThis.fetch = real; }
  console.log("ready-pool policy, cloud-init scope, and destructive provider guard passed");
}
main().catch((e) => { console.error(e); process.exit(1); });

// Pool names reserve precisely the generated CUID2 namespace.
import { isReservedAgentSlug } from "@/app/(agents)/lib/agents.schema";
assert.equal(isReservedAgentSlug("p-ops"), false);
assert.equal(isReservedAgentSlug("p-a" + "b".repeat(23)), true);
assert.equal(isReservedAgentSlug("p-" + "a".repeat(23)), false);
assert.equal(isReservedAgentSlug("p-" + "a".repeat(25)), false);

for (const ONBOARDING_SKIP_PAYMENT of ["false", "true"]) {
  const env = { VERCEL_ENV: "production", ONBOARDING_SKIP_PAYMENT };
  assert.equal(poolPaymentEligible("paid", false, env), false);
  assert.equal(poolPaymentEligible("configured", true, env), false);
  assert.equal(poolPaymentEligible("paid", true, env), true);
}
assert.equal(poolPaymentEligible("paid", false, { ONBOARDING_SKIP_PAYMENT: "true" }), true);

// A failed claim names where each box stopped, and a box that went silent after delivery fails the
// claim at a minute rather than at the three-minute deadline (T-poolclaim).
const delivered = new Date(1_000_000);
const quiet: ClaimMemberFacts = { role: "agent", deliveredAt: delivered, report: null, errored: false, registered: false, diskReported: false, diskSealed: false, proved: false, started: false };
assert.equal(describeClaimProgress([{ ...quiet, role: "firewall", deliveredAt: null }, quiet]),
  "firewall: the claim was never delivered (the box did not poll); agent: the claim was delivered, then nothing (no progress, no key)");
assert.equal(describeClaimProgress([{ ...quiet, report: { stage: "failed", task: "Ready-pool claim refused by the box: invalid organization", rc: 1 } }]),
  "agent: failed: Ready-pool claim refused by the box: invalid organization (exit 1)");
assert.equal(describeClaimProgress([{ ...quiet, report: { stage: "started", task: "Sealing" }, registered: true, diskReported: true, diskSealed: true }]),
  "agent: disk sealed to the recovery key, no completion proof");
assert.equal(describeClaimProgress([{ ...quiet, report: { stage: "done" }, registered: true, diskReported: true, diskSealed: true, proved: true, started: true }]), "agent: ready");
assert.equal(describeClaimProgress([{ ...quiet, report: { stage: "started", task: "Sealing existing disk" } }]), "agent: activating (Sealing existing disk), key not registered");
assert.equal(describeClaimProgress([{ ...quiet, errored: true, registered: true }]), "agent: marked failed by the console");
assert.equal(describeClaimProgress([{ ...quiet, report: { stage: "failed", task: "bad\nline\u0007 two", rc: 1 } }]), "agent: failed: bad line two (exit 1)",
  "the box's text reaches the log and the page as one printable line");
const at = delivered.getTime();
assert.deepEqual(silentClaimMembers([quiet], at + POOL_CLAIM_SILENT_MS), [], "not before the minute is up");
assert.deepEqual(silentClaimMembers([quiet], at + POOL_CLAIM_SILENT_MS + 1), [quiet]);
assert.deepEqual(silentClaimMembers([{ ...quiet, deliveredAt: null }], at + 10 * POOL_CLAIM_SILENT_MS), [], "an undelivered claim waits for the deadline");
for (const said of [{ report: { stage: "started" } }, { errored: true }, { registered: true }, { diskReported: true }, { proved: true }, { started: true }]) {
  assert.deepEqual(silentClaimMembers([{ ...quiet, ...said }], at + 10 * POOL_CLAIM_SILENT_MS), [], JSON.stringify(said));
}
// Organization ids are Better Auth's (a-z, A-Z, 0-9) and reach the box as they are.
assert.equal(firstProvisionVars({ role: "mitm", vmId: "vm", organizationId: "Qx7mR2pLk9TzWb4NvC8sJd1HfY6gAe3U", hostname: "mitm.test", appUrl: "https://app.test",
  bootstrapToken: "bootstrap", saasPublicKey: "public", proxyIp: "1.2.3.4", updatePin: {}, encryption: {} }).org_id, "Qx7mR2pLk9TzWb4NvC8sJd1HfY6gAe3U");

// The admin list decides a failed claim by its claim-failed event, not by `error`: the reconciler also
// records errors of passes that did not fail the claim (a quarantine cleanup, a lease another pass held).
const claim = (c: Partial<ClaimSummary>): ClaimSummary => ({ state: "active", claimedAt: new Date(0), finishedAt: new Date(13_200), error: null, failedCode: null, ...c });
assert.equal(claimOutcome(claim({})), "ready in 13 s");
assert.equal(claimOutcome(claim({ error: "provider_locked" })), "ready in 13 s (last error provider_locked)", "a cleanup error after the claim finished is not a failure");
assert.equal(claimOutcome(claim({ state: "claimed", finishedAt: null, error: "pool_claim_lease_lost" })), "in progress (last error pool_claim_lease_lost)");
assert.equal(claimOutcome(claim({ error: "provider_locked", failedCode: "pool_claim_box_silent" })), "failed (pool_claim_box_silent), agent built new instead",
  "the code shown is the failure's, not a later pass's");
assert.equal(claimOutcome(claim({ state: "retiring", finishedAt: null, error: "pool_delete_pending", failedCode: "pool_claim_timeout" })), "failed (pool_claim_timeout), removing the pool servers");
assert.equal(claimOutcome(claim({ state: "fallback", finishedAt: null, failedCode: "pool_claim_failed" })), "failed (pool_claim_failed), building a new pair");
