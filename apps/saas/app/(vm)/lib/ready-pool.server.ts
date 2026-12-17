import "server-only";
import { defaultDomainSuffix } from "@/app/(agents)/lib/agent-domain";
import { and, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { readyPoolSettings as settings, readyPoolConfig as config, readyPoolPair as pair, readyPoolBox as box, readyPoolEvent as event } from "@/lib/db/schema/ready-pool";
import { vm } from "@/lib/db/schema/vm";
import { generateBootstrapToken } from "./crypto";
import { POOL_CLAIM_TIMEOUT_MS, POOL_IDLE_FRESH_MS, POOL_IDLE_STALE_MS, POOL_WARM_TIMEOUT_MS, describeClaimProgress, poolBackoffMs, poolLabelsMatch, poolTarget, readyPoolEnvironment, silentClaimMembers, type ClaimMemberFacts } from "./ready-pool";
import * as provider from "./ready-pool-provider";
import { getPoolStats, initializeReadyPool, poolEvent } from "./ready-pool-store";
import { preparePairHandoff, tryClaimReadyPair } from "./ready-pool-claim";
import { applyEgressLockdown, provisionOpenclawVm, type ProvisionOpenclawVmInput } from "./provisioning";
import { finishVmReady } from "./vm-ready.server";
import { sendWelcomeWhenAgentReady } from "./agent-ready-welcome.server";
import { HetznerApiError, hcloudFetch, deleteFirewallWithRetry } from "./hetzner";
import { consoleCallbackUrl } from "./callback-url";

export function poolFailureCode(error: unknown): string {
  if (error instanceof HetznerApiError) return `provider_${error.code ?? error.status}`;
  return error instanceof Error && /^pool_[a-z_]+$/.test(error.message) ? error.message : "pool_operation_failed";
}
async function markRetiring(id: string, code: string) {
  await db.transaction(async (tx) => {
    const changed = await tx.update(pair).set({ state: "retiring", handoffEnabled: false, error: code })
      .where(and(eq(pair.id, id), inArray(pair.state, ["creating", "warming", "ready"]))).returning({ id: pair.id });
    // A claim can commit after the reconciler reads its inventory snapshot. Only the
    // claim watcher may retire owned stock or revoke that claim's enrollment.
    if (changed.length) await tx.update(box).set({ tokenHash: null }).where(eq(box.pairId, id));
  });
}

async function assertRefillLease(environment: string, owner: string, pairId?: string) {
  const state = await db.query.readyPoolSettings.findFirst({ where: eq(settings.environment, environment) });
  if (!state?.enabled || state.leaseOwner !== owner || !state.leaseExpiresAt || state.leaseExpiresAt.getTime() < Date.now()) throw new Error("pool_refill_fenced");
  if (pairId) {
    const unit = await db.query.readyPoolPair.findFirst({ where: eq(pair.id, pairId) });
    if (!unit || unit.state !== "creating" || unit.generation !== state.generation) throw new Error("pool_refill_fenced");
  }
  if (pairId) await db.update(pair).set({ claimLeaseExpiresAt: new Date(Date.now() + 120_000) }).where(and(eq(pair.id, pairId), eq(pair.claimLeaseOwner, owner)));
  await db.update(settings).set({ leaseExpiresAt: new Date(Date.now() + 120_000) }).where(and(eq(settings.environment, environment), eq(settings.leaseOwner, owner)));
}

/** At most one allocation per tick. Idle verification is asynchronous; no signup waits here. */
async function warmPair(unit: typeof pair.$inferSelect, owner: string, image: provider.PoolImage) {
  const environment = unit.environment;
  try {
    await assertRefillLease(environment, owner, unit.id);
    const networkId = await provider.createPoolNetwork(environment, unit.id, unit.location);
    await db.update(pair).set({ networkId }).where(eq(pair.id, unit.id));
    await assertRefillLease(environment, owner, unit.id);
    const quarantineFirewallId = await provider.createPoolQuarantine(environment, unit.id);
    await db.update(pair).set({ quarantineFirewallId }).where(eq(pair.id, unit.id));
    const appUrl = consoleCallbackUrl();
    let cents = 0;
    let firewallPrivateIp = "";
    for (const role of ["mitm", "openclaw"] as const) {
      await assertRefillLease(environment, owner, unit.id);
      const id = cuid();
      const neutralName = `p-${id}`, domainSuffix = defaultDomainSuffix();
      const token = generateBootstrapToken(unit.expiresAt.getTime() - Date.now());
      await db.insert(box).values({ id, pairId: unit.id, environment, role, neutralName, domainSuffix, tokenHash: token.hash, tokenExpiresAt: unit.expiresAt });
      const created = await provider.createPoolServer({ environment, pairId: unit.id, boxId: id, token: token.token, role, neutralName, domainSuffix, firewallPrivateIp,
        size: role === "mitm" ? "small" : unit.size, location: unit.location, networkId, firewallId: quarantineFirewallId, appUrl, image });
      const server = created.server;
      cents += created.cents;
      if (role === "mitm") firewallPrivateIp = server.private_net.find((n) => n.network === networkId)?.ip ?? "";
      await db.update(box).set({ serverId: server.id, primaryIpId: server.public_net.ipv4?.id,
        ipv4: server.public_net.ipv4?.ip, privateIp: server.private_net.find((n) => n.network === networkId)?.ip,
        serverType: server.server_type.name, diskGb: server.primary_disk_size }).where(eq(box.id, id));
    }
    await assertRefillLease(environment, owner, unit.id);
    await db.update(pair).set({ state: "warming", hourlyCents: cents }).where(and(eq(pair.id, unit.id), eq(pair.state, "creating")));
    await db.update(config).set({ lastTopUpAt: new Date(), lastError: null }).where(eq(config.id, unit.configId));
  } catch (error) {
    const code = poolFailureCode(error);
    await markRetiring(unit.id, code);
    const row = await db.query.readyPoolConfig.findFirst({ where: eq(config.id, unit.configId) });
    const failures = (row?.failures ?? 0) + 1;
    await db.update(config).set({ lastError: code, failures, nextAttemptAt: new Date(Date.now() + poolBackoffMs(failures)) }).where(eq(config.id, unit.configId));
    await poolEvent(environment, "failed", { pairId: unit.id, size: unit.size, location: unit.location, code });
  } finally {
    await db.update(pair).set({ claimLeaseOwner: null, claimLeaseExpiresAt: null }).where(and(eq(pair.id, unit.id), eq(pair.claimLeaseOwner, owner)));
  }
}

/** Idempotent, scoped deletion also finds provider creations whose response was lost. */
export async function retirePoolPair(id: string, ownedClaim = false) {
  const environment = readyPoolEnvironment();
  if (!environment) throw new Error("pool_environment_missing");
  const unit = await db.query.readyPoolPair.findFirst({ where: and(eq(pair.id, id), eq(pair.environment, environment)) });
  if (!unit || unit.state !== "retiring" || (!!unit.organizationId && !ownedClaim)) return;
  if (!ownedClaim && unit.claimLeaseExpiresAt && unit.claimLeaseExpiresAt.getTime() > Date.now()) return;
  const servers = await provider.poolResources(environment, id, "servers");
  for (const server of servers) {
    const refs = await db.select({ id: vm.id, organizationId: vm.organizationId }).from(vm).where(eq(vm.hetznerServerId, server.id));
    if (refs.some((r) => !ownedClaim || r.organizationId !== unit.organizationId || ![unit.agentVmId, unit.firewallVmId].includes(r.id))) throw new Error("pool_delete_owned_server");
    const live = await provider.readPoolServer(server.id);
    // Remove routing and isolate before deletion; a failed delete cannot leave an old handle alive.
    if (live) {
      const labels = { ...live.labels, "cc-role": "ready-pool" };
      delete (labels as Record<string, string>)["cc-host"];
      delete (labels as Record<string, string>)["cc-domain"];
      delete (labels as Record<string, string>)["cc-host-alias"];
      await provider.relabelPoolServer(environment, id, live.labels["cc-pool-box"], server.id, labels, true);
      await provider.deletePoolResource(environment, id, "servers", server.id);
      const primaryIpId = live.public_net.ipv4?.id;
      if (primaryIpId) await db.update(box).set({ primaryIpId }).where(and(eq(box.pairId, id), eq(box.serverId, server.id)));
    }
  }
  // Provider deletion may still be detaching NICs. A later reconciliation resumes here.
  if ((await provider.poolResources(environment, id, "servers")).length) throw new Error("pool_delete_pending");
  if (ownedClaim) {
    const machines = await db.select().from(vm).where(inArray(vm.id, [unit.agentVmId!, unit.firewallVmId!]));
    for (const machine of machines) if (machine.hetznerFirewallId) {
      await deleteFirewallWithRetry(machine.hetznerFirewallId);
      await db.update(vm).set({ hetznerFirewallId: null }).where(eq(vm.id, machine.id));
    }
  }
  for (const kind of ["networks", "firewalls"] as const) {
    for (const resource of await provider.poolResources(environment, id, kind)) await provider.deletePoolResource(environment, id, kind, resource.id);
  }
  const members = await db.select().from(box).where(eq(box.pairId, id));
  for (const member of members) {
    if (!member.primaryIpId) continue;
    try {
      const { primary_ip } = await hcloudFetch<{ primary_ip: { assignee_id: number | null } }>(`/primary_ips/${member.primaryIpId}`);
      if (primary_ip.assignee_id) throw new Error(primary_ip.assignee_id === member.serverId ? "pool_delete_pending" : "pool_ip_reassigned");
      await hcloudFetch(`/primary_ips/${member.primaryIpId}`, { method: "DELETE" });
    } catch (error) { if (!(error instanceof HetznerApiError && error.status === 404)) throw error; }
  }
  await db.update(pair).set({ state: ownedClaim ? "fallback" : "deleted", finishedAt: new Date() }).where(and(eq(pair.id, id), eq(pair.state, "retiring")));
}

async function refreshWarmPair(unit: typeof pair.$inferSelect, image: provider.PoolImage | null) {
  if (unit.expiresAt.getTime() < Date.now() || image && (unit.imageId !== image.id || unit.ansibleCommit !== image.commit)) {
    await markRetiring(unit.id, "pool_stale"); return;
  }
  if (unit.state === "creating") {
    // Never replay ambiguous creates with fresh tokens. A dead allocator's partial pair is retired.
    if (Date.now() - unit.createdAt.getTime() > 120_000) await markRetiring(unit.id, "pool_create_interrupted");
    return;
  }
  const members = await db.select().from(box).where(eq(box.pairId, unit.id));
  if (unit.state === "warming" && Date.now() - unit.createdAt.getTime() > POOL_WARM_TIMEOUT_MS) { await markRetiring(unit.id, "pool_warm_timeout"); return; }
  if (unit.state === "ready" && (members.length !== 2 || members.some((b) => !b.lastSeenAt ||
    Date.now() - b.lastSeenAt.getTime() > POOL_IDLE_STALE_MS))) {
    await markRetiring(unit.id, "pool_idle_stale"); return;
  }
  if (!image) return; // Only image drift needs a successful lookup; liveness deadlines do not.
  for (const member of members) {
    if (!member.serverId) return;
    const server = await provider.readPoolServer(member.serverId);
    if (!server || !poolLabelsMatch(server.labels, unit.environment, unit.id, member.id)) { await markRetiring(unit.id, "pool_server_missing"); return; }
    const ip = server.private_net.find((n) => n.network === unit.networkId)?.ip;
    if (!ip || server.status !== "running") return;
    await db.update(box).set({ privateIp: ip }).where(eq(box.id, member.id));
  }
  if (members.length === 2 && members.every((b) => b.ready && b.lastSeenAt && b.lastSeenAt.getTime() > Date.now() - POOL_IDLE_FRESH_MS)) {
    await db.update(pair).set({ state: "ready", readyAt: unit.readyAt ?? new Date() }).where(and(eq(pair.id, unit.id), inArray(pair.state, ["warming", "ready"])));
    await db.update(config).set({ lastSuccessAt: new Date(), lastError: null, failures: 0, nextAttemptAt: null }).where(eq(config.id, unit.configId));
  }
}

async function cleanClaimQuarantine(unit: typeof pair.$inferSelect) {
  if (!unit.quarantineFirewallId) return;
  await provider.deletePoolResource(unit.environment, unit.id, "firewalls", unit.quarantineFirewallId);
  await db.update(pair).set({ quarantineFirewallId: null }).where(eq(pair.id, unit.id));
}

export async function reconcileReadyPool(owner = cuid()) {
  const environment = readyPoolEnvironment();
  if (!environment) return { disabled: true };
  const control = await db.query.readyPoolSettings.findFirst({ where: eq(settings.environment, environment) });
  if (!control?.enabled) {
    const pending = await db.query.readyPoolPair.findFirst({ where: and(eq(pair.environment, environment), or(
      inArray(pair.state, ["creating", "warming", "ready", "retiring", "claimed", "fallback"]),
      and(eq(pair.state, "active"), isNotNull(pair.quarantineFirewallId)),
    )) });
    if (!pending) return { disabled: true };
  }
  await initializeReadyPool(environment);
  const acquired = await db.update(settings).set({ leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + 120_000) })
    .where(and(eq(settings.environment, environment), or(sql`${settings.leaseExpiresAt} is null`, lt(settings.leaseExpiresAt, new Date())))).returning();
  if (!acquired.length) return { busy: true };
  try {
    const state = acquired[0];
    let image: provider.PoolImage | null = null;
    let imageError: string | null = null;
    if (state.enabled) try { image = await provider.currentPoolImage(); }
    catch (error) { imageError = poolFailureCode(error); }
    const units = await db.select().from(pair).where(and(eq(pair.environment, environment), or(
      inArray(pair.state, ["creating", "warming", "ready", "retiring", "claimed", "fallback"]),
      and(eq(pair.state, "active"), isNotNull(pair.quarantineFirewallId)),
    )));
    const configs = await db.select().from(config).where(eq(config.environment, environment)).orderBy(config.lastTopUpAt);
    for (const unit of units) {
      if (unit.state === "active") {
        await cleanClaimQuarantine(unit).catch(async (e) => { await db.update(pair).set({ error: poolFailureCode(e) }).where(eq(pair.id, unit.id)); });
        continue;
      }
      if (["claimed", "fallback"].includes(unit.state) || unit.state === "retiring" && unit.organizationId) {
        await advancePoolClaim(unit.id).catch(async (e) => { await db.update(pair).set({ error: poolFailureCode(e) }).where(eq(pair.id, unit.id)); }); continue;
      }
      if (unit.state === "retiring") { await retirePoolPair(unit.id).catch(async (e) => { await db.update(pair).set({ error: poolFailureCode(e) }).where(eq(pair.id, unit.id)); }); continue; }
      const target = configs.find((c) => c.id === unit.configId)?.targetCount ?? 0;
      const older = units.filter((u) => u.configId === unit.configId && ["creating", "warming", "ready"].includes(u.state) && u.createdAt <= unit.createdAt);
      if (!state.enabled || !target || older.length > target) await markRetiring(unit.id, "pool_target_reduced");
      else await refreshWarmPair(unit, image);
    }
    if (state.enabled && image) {
      for (const cfg of configs) {
        if (!cfg.targetCount || cfg.nextAttemptAt && cfg.nextAttemptAt > new Date()) continue;
        const stats = await getPoolStats(environment, cfg.size, cfg.location);
        const target = poolTarget({ size: cfg.size, location: cfg.location, now: new Date(), stats, config: { enabled: true, targetCount: cfg.targetCount } });
        const reserved = await db.transaction(async (tx) => {
          const [live] = await tx.select().from(settings).where(eq(settings.environment, environment)).for("update");
          if (!live.enabled || live.leaseOwner !== owner || live.generation !== state.generation) return null;
          const [freshConfig] = await tx.select().from(config).where(eq(config.id, cfg.id));
          if (freshConfig.targetCount !== cfg.targetCount) return null;
          const all = await tx.select().from(pair).where(and(eq(pair.environment, environment), inArray(pair.state, ["creating", "warming", "ready", "retiring"])));
          const countHere = all.filter((p) => p.configId === cfg.id && p.state !== "retiring").length;
          const budget = cfg.size === "small" ? 8 : 11;
          if (countHere >= target || all.length >= live.maxPairs || all.reduce((n, p) => n + p.hourlyCents, 0) + budget > live.maxHourlyCents) return null;
          const [created] = await tx.insert(pair).values({ id: cuid(), environment, configId: cfg.id, size: cfg.size, location: cfg.location,
            claimLeaseOwner: owner, claimLeaseExpiresAt: new Date(Date.now() + 120_000),
            generation: live.generation, imageId: image.id, ansibleCommit: image.commit, ansibleRepo: image.repo, ansibleBranch: image.branch,
            hourlyCents: budget, expiresAt: new Date(Date.now() + cfg.maxAgeHours * 3600_000) }).returning();
          return created;
        });
        if (reserved) { await warmPair(reserved, owner, image); break; }
      }
    }
    await db.delete(event).where(and(eq(event.environment, environment), lt(event.createdAt, new Date(Date.now() - 30 * 86400_000))));
    await db.update(settings).set({ lastReconciledAt: new Date(), lastError: imageError }).where(and(eq(settings.environment, environment), eq(settings.leaseOwner, owner)));
    return { reconciled: true };
  } catch (error) {
    await db.update(settings).set({ lastError: poolFailureCode(error) }).where(eq(settings.environment, environment));
    throw error;
  } finally {
    await db.update(settings).set({ leaseOwner: null, leaseExpiresAt: null }).where(and(eq(settings.environment, environment), eq(settings.leaseOwner, owner)));
  }
}

/** Each member of a claimed pair as the console sees it: delivery, the box's reports, the proofs. */
function claimMemberFacts(unit: typeof pair.$inferSelect, members: (typeof box.$inferSelect)[], machines: (typeof vm.$inferSelect)[],
  proofs: { kind: string; code: string | null }[]): ClaimMemberFacts[] {
  return (["mitm", "openclaw"] as const).map((role) => {
    const member = members.find((b) => b.role === role);
    const machine = machines.find((v) => v.id === (role === "mitm" ? unit.firewallVmId : unit.agentVmId));
    const has = (kind: string) => !!member && proofs.some((e) => e.kind === kind && e.code === member.id);
    return { role: role === "mitm" ? "firewall" as const : "agent" as const, deliveredAt: member?.consumedAt ?? null,
      report: machine?.provision ?? null, errored: machine?.status === "error", registered: !!machine?.vmPublicKey,
      diskReported: !!machine?.diskSeenAt || machine?.diskState === "unlocked", diskSealed: !!machine?.diskRecoveryBlob,
      proved: has("box_ready"), started: has("box_started") };
  });
}

/** The same facts read fresh, for a claim that just failed. */
async function loadClaimMemberFacts(unit: typeof pair.$inferSelect): Promise<ClaimMemberFacts[]> {
  const [members, machines, proofs] = await Promise.all([
    db.select().from(box).where(eq(box.pairId, unit.id)),
    db.select().from(vm).where(inArray(vm.id, [unit.agentVmId!, unit.firewallVmId!])),
    db.select({ kind: event.kind, code: event.code }).from(event).where(and(eq(event.pairId, unit.id), eq(event.environment, unit.environment),
      inArray(event.kind, ["box_ready", "box_started"]))),
  ]);
  return claimMemberFacts(unit, members, machines, proofs);
}

/** The watcher and cron share the DB lease; an Inngest retry can never run fallback twice. */
export async function advancePoolClaim(id: string) {
  const environment = readyPoolEnvironment();
  if (!environment) return true;
  const owner = cuid();
  const [unit] = await db.update(pair).set({ claimLeaseOwner: owner, claimLeaseExpiresAt: new Date(Date.now() + POOL_CLAIM_TIMEOUT_MS) })
    .where(and(eq(pair.id, id), eq(pair.environment, environment), inArray(pair.state, ["claimed", "retiring", "fallback"]),
      or(sql`${pair.claimLeaseExpiresAt} is null`, lt(pair.claimLeaseExpiresAt, new Date())))).returning();
  if (!unit) {
    const pending = await db.query.readyPoolPair.findFirst({ where: and(eq(pair.id, id), eq(pair.environment, environment)) });
    return !pending || ["active", "deleted"].includes(pending.state);
  }
  if (!unit.organizationId) return true;
  try {
    if (unit.state === "claimed") {
      try {
        await preparePairHandoff(id);
        let machines = await db.select().from(vm).where(inArray(vm.id, [unit.agentVmId!, unit.firewallVmId!]));
        const reports = await db.select({ kind: event.kind, code: event.code }).from(event).where(and(eq(event.pairId, id), eq(event.environment, environment),
          inArray(event.kind, ["box_ready", "box_started"])));
        const proofs = reports.filter((e) => e.kind === "box_ready"), started = reports.filter((e) => e.kind === "box_started");
        const complete = new Set(proofs.map((e) => e.code)).size === 2 && new Set(started.map((e) => e.code)).size === 2;
        if (machines.some((v) => v.status === "error" || v.provision?.stage === "failed")) throw new Error("pool_claim_failed");
        // A box that took the claim and went quiet will not finish: a worker that refused or
        // crashed cannot be sent the claim again. Fall back now rather than at the deadline.
        // Only an answer fails the claim: a read that failed here is no evidence of a silent box.
        const members = complete ? null : await db.select().from(box).where(eq(box.pairId, id)).catch(() => null);
        if (members && silentClaimMembers(claimMemberFacts(unit, members, machines, reports), Date.now()).length) throw new Error("pool_claim_box_silent");
        if (complete && machines.length === 2 && machines.every((v) => v.diskState === "unlocked" && v.diskTangThumbprint && v.diskRecoveryBlob)) {
          try {
            const locked = await applyEgressLockdown(machines.find((v) => v.id === unit.agentVmId)!);
            if (!locked) throw new Error("pool_egress_not_ready");
          } catch (error) {
            // Firewall actions are asynchronous. A transient provider refusal remains pending,
            // and the next pass reads the actual attachment set before retrying.
            const pendingAction = error instanceof HetznerApiError && ["locked", "conflict", "firewall_resource_not_found"].includes(error.code ?? "");
            if (pendingAction && unit.claimedAt && Date.now() - unit.claimedAt.getTime() < POOL_CLAIM_TIMEOUT_MS) return false;
            throw error;
          }
          for (const machine of machines) if (machine.status === "initializing") await finishVmReady(machine, null, { egressLocked: true });
          machines = await db.select().from(vm).where(inArray(vm.id, [unit.agentVmId!, unit.firewallVmId!]));
          if (machines.some((v) => v.status !== "running")) throw new Error("pool_claim_failed");
          await db.update(pair).set({ state: "active", finishedAt: new Date() }).where(and(eq(pair.id, id), eq(pair.claimLeaseOwner, owner)));
          await poolEvent(environment, "ready", { pairId: id, size: unit.size, location: unit.location });
          // The ready report above held the welcome email back until the pair was confirmed.
          await sendWelcomeWhenAgentReady(unit.organizationId, unit.agentVmId!);
          // The quarantine is no longer attached to any server.
          // Persisted id lets the cron retry cleanup after a transient provider refusal.
          await cleanClaimQuarantine(unit).catch(() => {});
          return true;
        }
        if (unit.claimedAt && Date.now() - unit.claimedAt.getTime() < POOL_CLAIM_TIMEOUT_MS) return false;
        throw new Error("pool_claim_timeout");
      } catch (error) {
        // Read before the rows below are reset: where each box stopped is the only clue left once
        // the cold path has replaced both servers.
        const detail = await loadClaimMemberFacts(unit).then(describeClaimProgress, () => null);
        console.warn(`[ready-pool] claim of pair ${id} failed (${poolFailureCode(error)}): ${detail ?? "no detail"}`);
        await db.transaction(async (tx) => {
          const fenced = await tx.update(pair).set({ state: "retiring", handoffEnabled: false, error: poolFailureCode(error), errorDetail: detail })
            .where(and(eq(pair.id, id), eq(pair.state, "claimed"), eq(pair.claimLeaseOwner, owner))).returning({ id: pair.id });
          if (!fenced.length) throw new Error("pool_claim_lease_lost");
          await tx.insert(event).values({ id: `claim-failed:${id}`, environment, pairId: id, organizationId: unit.organizationId,
            size: unit.size, location: unit.location, kind: "failed", code: poolFailureCode(error), detail }).onConflictDoNothing();
          await tx.update(box).set({ tokenHash: null }).where(eq(box.pairId, id));
          await tx.update(vm).set({ bootstrapTokenHash: null, bootstrapTokenExpiresAt: null, provisionTokenHash: null,
            vmPublicKey: null, status: "creating" }).where(inArray(vm.id, [unit.agentVmId!, unit.firewallVmId!]));
        });
      }
    }
    const current = await db.query.readyPoolPair.findFirst({ where: eq(pair.id, id) });
    if (current?.state === "retiring") await retirePoolPair(id, true);
    const fresh = await db.query.readyPoolPair.findFirst({ where: eq(pair.id, id) });
    if (fresh?.state !== "fallback") return false;
    // A process can die after persisting a cold server id but before its NIC/IP update.
    // Complete that write from scoped provider facts before the ordinary cold path reuses it.
    const originalMembers = await db.select().from(box).where(eq(box.pairId, id));
    const replacements = await db.select().from(vm).where(inArray(vm.id, [unit.agentVmId!, unit.firewallVmId!]));
    for (const machine of replacements) {
      if (!machine.hetznerServerId || originalMembers.some((b) => b.serverId === machine.hetznerServerId) ||
        machine.privateIp && machine.hetznerNetworkId && machine.ipv4) continue;
      const server = await provider.readPoolServer(machine.hetznerServerId);
      if (!server || !poolLabelsMatch(server.labels, environment, id)) throw new Error("pool_cold_server_scope");
      const nic = server.private_net[0];
      if (!nic?.ip || !server.public_net.ipv4?.ip) return false;
      const network = await provider.readPoolNetwork(nic.network);
      if (!network || !poolLabelsMatch(network.labels, environment, id)) throw new Error("pool_cold_network_scope");
      await db.update(vm).set({ privateIp: nic.ip, hetznerNetworkId: nic.network, ipv4: server.public_net.ipv4.ip,
        ...(machine.status === "creating" ? { status: "initializing" as const } : {}) }).where(eq(vm.id, machine.id));
    }
    // Cleanup is confirmed before reusing names and ids. Persisted ids keep the console on one agent.
    const existing = await db.query.vm.findFirst({ where: eq(vm.id, unit.agentVmId!) });
    if (existing?.hetznerServerId && !(await db.select().from(box).where(and(eq(box.pairId, id), eq(box.serverId, existing.hetznerServerId)))).length) {
      // Cold creation completed before the worker crashed.
      await db.update(pair).set({ state: "active", finishedAt: new Date() }).where(and(eq(pair.id, id), eq(pair.claimLeaseOwner, owner))); return true;
    }
    // A cold provider response can be lost too. Remove only scoped resources without a VM
    // reference before retrying; a completed cold firewall is kept for its cold agent.
    for (const server of await provider.poolResources(environment, id, "servers")) {
      const ref = await db.query.vm.findFirst({ where: eq(vm.hetznerServerId, server.id) });
      if (!ref) await provider.deletePoolResource(environment, id, "servers", server.id);
    }
    for (const network of await provider.poolResources(environment, id, "networks")) {
      const live = await provider.readPoolNetwork(network.id);
      if (live && !live.servers.length) await provider.deletePoolResource(environment, id, "networks", network.id);
    }
    const pooled = await db.select().from(box).where(eq(box.pairId, id));
    const machines = await db.select().from(vm).where(inArray(vm.id, [unit.agentVmId!, unit.firewallVmId!]));
    const disposable = machines.filter((v) => !v.hetznerServerId || pooled.some((b) => b.serverId === v.hetznerServerId)).map((v) => v.id);
    if (disposable.length) await db.transaction(async (tx) => {
      const [lease] = await tx.select().from(pair).where(eq(pair.id, id)).for("update");
      if (lease.state !== "fallback" || lease.claimLeaseOwner !== owner) throw new Error("pool_claim_lease_lost");
      // Keep both rows and all foreign keys. Only facts belonging to the retired
      // physical boxes are cleared; the normal cold path fills these rows again.
      await tx.update(vm).set({ hetznerServerId: null, hetznerNetworkId: null, hetznerFirewallId: null,
        ipv4: null, privateIp: null, transportName: null, handleCertificateReadyAt: null,
        vmPublicKey: null, vmPrivateKey: null, mitmCaCert: null, mitmCaSig: null, diskState: "none",
        diskTangThumbprint: null, diskTangAt: null, diskRecoveryBlob: null, diskUnlockIdentity: null,
        diskUnlockFingerprint: null, diskSeenAt: null, diskPartners: null, lastSeenAt: null, serviceStatus: null, errorMessage: null,
        access: null, software: null, softwareAt: null, bootstrapTokenHash: null,
        bootstrapTokenExpiresAt: null, provisionTokenHash: null, provisionTokenExpiresAt: null,
        provision: null, status: "creating" }).where(inArray(vm.id, disposable));
    });
    await provisionOpenclawVm({ organizationId: unit.organizationId, name: unit.claimInput!.name, size: unit.size,
      location: unit.location, secured: true, config: unit.claimInput?.config,
      provisionIds: { agent: unit.agentVmId!, firewall: unit.firewallVmId!, environment, pairId: id } });
    await db.update(pair).set({ state: "active", finishedAt: new Date() }).where(and(eq(pair.id, id), eq(pair.claimLeaseOwner, owner)));
    await poolEvent(environment, "fallback", { pairId: id, size: unit.size, location: unit.location });
    return true;
  } finally {
    await db.update(pair).set({ claimLeaseOwner: null, claimLeaseExpiresAt: null }).where(and(eq(pair.id, id), eq(pair.claimLeaseOwner, owner)));
  }
}

export async function provisionFirstAgentWithPool(input: ProvisionOpenclawVmInput) {
  const environment = readyPoolEnvironment();
  if (environment) await poolEvent(environment, "requested", { organizationId: input.organizationId, size: input.size ?? "standard", location: input.location ?? "nbg1" });
  const claim = await tryClaimReadyPair(input);
  if (!claim) {
    if (environment) await poolEvent(environment, "miss", { organizationId: input.organizationId, size: input.size ?? "standard", location: input.location ?? "nbg1" });
    return provisionOpenclawVm(input);
  }
  // Once ownership commits, signup is done. Only the durable watcher performs
  // handoff/fallback; cron resumes it even if dispatch fails or the process stops.
  try {
    const [{ jobs }, { readyPoolClaimRequested }] = await Promise.all([import("@/lib/jobs"), import("@/lib/inngest/client")]);
    await jobs.send(readyPoolClaimRequested.create({ pairId: claim.pairId }));
  } catch { /* Reconciliation discovers the committed claim. */ }
  return claim.machine;
}
