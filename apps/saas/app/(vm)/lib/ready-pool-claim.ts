import "server-only";
import { poolPublicFactsSchema } from "./ready-pool-public";
import type { PoolPublicFacts } from "@/lib/db/schema/ready-pool";
import { and, eq, gt, inArray, isNotNull, or } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { readyPoolPair as pair, readyPoolBox as box, readyPoolSettings as settings, readyPoolEvent as event } from "@/lib/db/schema/ready-pool";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { organization } from "@/lib/db/schema/auth";
import { subscription } from "@/lib/db/schema/payments";
import { orgBackupSettings } from "@/lib/db/schema/backups";
import { agentHostname, handleHostname, hostLabels } from "@/app/(agents)/lib/agent-domain";
import { isReservedAgentSlug } from "@/app/(agents)/lib/agents.schema";
import { generateBootstrapToken, generateEd25519Keypair, hashBootstrapToken, timingSafeEqualHex } from "./crypto";
import { boxSize, DEFAULT_BOX_SIZE, DEFAULT_LOCATION, regionOf, type ServerTypeName } from "./box-sizes";
import { getFirewallId, getProxyIp } from "./hetzner";
import { assertRecoveryKeyForFirstBox, luksVars } from "./disk-encryption";
import { ansibleSourceRow, mitmProvisioningEnabled, isUniqueViolation, ProvisioningError, AGENT_NAME_TAKEN, type ProvisionOpenclawVmInput } from "./provisioning";
import { firstProvisionVars } from "./provisioning-vars";
import { POOL_CLAIM_TIMEOUT_MS, POOL_IDLE_FRESH_MS, POOL_PROTOCOL, poolPaymentEligible, readyPoolEnvironment } from "./ready-pool";
import * as provider from "./ready-pool-provider";
import { poolEvent } from "./ready-pool-store";
import { consoleCallbackUrl } from "./callback-url";
import { protectionOffSwitch } from "@/lib/runtime-env";

export async function tryClaimReadyPair(input: ProvisionOpenclawVmInput): Promise<{ pairId: string; vmId: string; machine: typeof vm.$inferSelect } | null> {
  const environment = readyPoolEnvironment();
  const size = input.size ?? DEFAULT_BOX_SIZE;
  const location = input.location ?? DEFAULT_LOCATION;
  if (!environment || !mitmProvisioningEnabled() || protectionOffSwitch("ENABLE_DISK_ENCRYPTION") || input.secured === false || !["small", "standard"].includes(size)) return null;
  if (isReservedAgentSlug(input.name)) throw new Error("Reserved agent name");
  const pending = and(eq(pair.environment, environment), eq(pair.organizationId, input.organizationId),
    inArray(pair.state, ["claimed", "retiring", "fallback"]));
  const [prior] = await db.select({ pairId: pair.id, vmId: vm.id, machine: vm }).from(pair)
    .innerJoin(vm, and(eq(vm.id, pair.agentVmId), eq(vm.organizationId, pair.organizationId))).where(pending).limit(1);
  if (prior) return prior;
  const state = await db.query.readyPoolSettings.findFirst({ where: eq(settings.environment, environment) });
  if (!state?.enabled) return null;
  await assertRecoveryKeyForFirstBox(input.organizationId, { secured: true });
  let image: provider.PoolImage | null;
  try { image = await provider.currentPoolImage(); } catch { return null; }
  if (!image) return null;
  const now = new Date();
  const claimed = await db.transaction(async (tx) => {
    const [org] = await tx.select().from(organization).where(eq(organization.id, input.organizationId)).for("update");
    if (!org) throw new Error("Organization missing");
    const [existing] = await tx.select({ pairId: pair.id, vmId: vm.id, machine: vm }).from(pair)
      .innerJoin(vm, and(eq(vm.id, pair.agentVmId), eq(vm.organizationId, pair.organizationId))).where(pending).limit(1);
    if (existing) return existing;
    const onboarding = (() => { try { return JSON.parse(org.metadata ?? "{}").onboarding; } catch { return null; } })();
    const [paid] = await tx.select({ id: subscription.id }).from(subscription).where(and(eq(subscription.referenceId, org.id),
      inArray(subscription.status, ["active", "trialing"]), isNotNull(subscription.lastConfirmedPaymentAt))).limit(1);
    if (!poolPaymentEligible(onboarding?.status, !!paid)) return null;
    if ((await tx.select({ id: vm.id }).from(vm).where(eq(vm.organizationId, org.id)).limit(1)).length) return null;
    const [control] = await tx.select().from(settings).where(eq(settings.environment, environment)).for("update");
    if (!control.enabled) return null;
    const [candidate] = await tx.select().from(pair).where(and(eq(pair.environment, environment), eq(pair.state, "ready"),
      eq(pair.size, size as "small" | "standard"), eq(pair.location, location), eq(pair.generation, control.generation),
      eq(pair.imageId, image.id), eq(pair.ansibleCommit, image.commit), eq(pair.ansibleRepo, image.repo),
      gt(pair.expiresAt, new Date(now.getTime() + POOL_CLAIM_TIMEOUT_MS))))
      .orderBy(pair.readyAt).limit(1).for("update");
    if (!candidate) return null;
    const members = await tx.select().from(box).where(eq(box.pairId, candidate.id)).for("update");
    if (members.length !== 2 || members.some((b) => !b.ready || !b.serverId || !b.privateIp || !b.ipv4 || !b.serverType ||
      !b.neutralName || !b.domainSuffix || !b.publicFacts?.vmPublicKey || !b.publicFacts?.tangThumbprint || !b.tokenHash || !b.lastSeenAt || b.lastSeenAt.getTime() < now.getTime() - POOL_IDLE_FRESH_MS)) return null;
    const agentVmId = members.find((b) => b.role === "openclaw")!.id, firewallVmId = members.find((b) => b.role === "mitm")!.id;
    for (const member of members) {
      const id = member.role === "mitm" ? firewallVmId : agentVmId;
      const saas = generateEd25519Keypair();
      await tx.insert(vm).values({ id, organizationId: org.id, name: member.role === "mitm" ? member.neutralName! : input.name,
        domainSuffix: member.domainSuffix!, transportName: member.neutralName, role: member.role, provider: "hetzner", status: "initializing", secured: true,
        ansibleSource: ansibleSourceRow({ secured: true }), ramGb: member.role === "mitm" ? 4 : boxSize(size)!.ramGb,
        zone: regionOf(location), internalZone: location, serverType: member.serverType as ServerTypeName,
        diskGb: member.diskGb, hetznerServerId: member.serverId, hetznerNetworkId: candidate.networkId,
        ipv4: member.ipv4, privateIp: member.privateIp, vmPublicKey: null, vmPrivateKey: null,
        saasPublicKey: saas.publicKey, saasPrivateKey: saas.privateKey,
      });
      await tx.insert(vmConfig).values({ id: cuid(), vmId: id, metadata: member.role === "openclaw" ? input.config ?? null : null });
    }
    await tx.update(pair).set({ state: "claimed", organizationId: org.id, agentVmId, firewallVmId, claimedAt: now,
      claimInput: { name: input.name, config: input.config }, handoffEnabled: false }).where(eq(pair.id, candidate.id));
    const [machine] = await tx.select().from(vm).where(eq(vm.id, agentVmId));
    return { pairId: candidate.id, vmId: agentVmId, machine };
  }).catch((error) => {
    if (isUniqueViolation(error)) throw new ProvisioningError(AGENT_NAME_TAKEN, { cause: error });
    throw error;
  });
  await poolEvent(environment, claimed ? "claimed" : "miss", { pairId: claimed?.pairId, organizationId: input.organizationId, size, location }).catch(() => {});
  return claimed;
}

/** Called after ownership commits, never before. Idempotent provider changes survive step retries. */
export async function preparePairHandoff(pairId: string) {
  const environment = readyPoolEnvironment();
  if (!environment) throw new Error("Pool environment missing");
  const owned = await db.query.readyPoolPair.findFirst({ where: and(eq(pair.id, pairId), eq(pair.environment, environment)) });
  if (!owned || owned.state !== "claimed" || !owned.organizationId || !owned.networkId) throw new Error("Pair is not claimed");
  const image = await provider.currentPoolImage();
  if (!image || image.id !== owned.imageId || image.commit !== owned.ansibleCommit) throw new Error("pool_image_changed");
  const members = await db.select().from(box).where(eq(box.pairId, owned.id));
  // Recheck on every watcher pass, even after handoff. A missing server or image
  // change is a conclusive failure, not a reason to wait for the claim deadline.
  if (members.length !== 2) throw new Error("pool_server_missing");
  for (const member of members) {
    const server = member.serverId ? await provider.readPoolServer(member.serverId) : null;
    if (!server) throw new Error("pool_server_missing");
  }
  if (owned.handoffEnabled) return;
  await provider.renamePoolNetwork(environment, owned.id, owned.networkId, owned.organizationId, members.map((b) => b.serverId!));
  for (const member of members) {
    const row = await db.query.vm.findFirst({ where: eq(vm.id, member.role === "mitm" ? owned.firewallVmId! : owned.agentVmId!) });
    if (!row || row.hetznerServerId !== member.serverId || row.organizationId !== owned.organizationId) throw new Error("pool_vm_scope");
    await provider.relabelPoolServer(environment, owned.id, member.id, member.serverId!, {
      ...hostLabels(row), "cc-role": member.role === "mitm" ? "mitm" : "agent", "cc-org": owned.organizationId,
    });
    await provider.handoffPoolFirewall(environment, owned.id, member.id, member.serverId!, getFirewallId(), owned.quarantineFirewallId);
  }
  // Check the lease's state again after network IO; a retiring pair must never receive credentials.
  await db.update(pair).set({ handoffEnabled: true }).where(and(eq(pair.id, owned.id), eq(pair.state, "claimed")));
}

export class PoolEnrollmentDenied extends Error {}
export async function pollReadyPool(input: { boxId: string; protocol: number; ready: boolean; facts?: PoolPublicFacts }, token: string) {
  const environment = readyPoolEnvironment();
  if (input.facts && !poolPublicFactsSchema.safeParse(input.facts).success) throw new PoolEnrollmentDenied();
  if (!environment || !/^[0-9a-f]{64}$/.test(token) || input.protocol !== POOL_PROTOCOL) throw new PoolEnrollmentDenied();
  return db.transaction(async (tx) => {
    const [ref] = await tx.select({ pairId: box.pairId }).from(box).where(and(eq(box.id, input.boxId), eq(box.environment, environment)));
    if (!ref) throw new PoolEnrollmentDenied();
    // Pair before box, matching claim, retirement and kill-switch lock order.
    const [unit] = await tx.select().from(pair).where(and(eq(pair.id, ref.pairId), eq(pair.environment, environment))).for("update");
    const [member] = await tx.select().from(box).where(and(eq(box.id, input.boxId), eq(box.environment, environment))).for("update");
    if (!member?.tokenHash || member.consumedAt || member.tokenExpiresAt.getTime() < Date.now() ||
      !timingSafeEqualHex(member.tokenHash, hashBootstrapToken(token))) throw new PoolEnrollmentDenied();
    if (!unit || !["creating", "warming", "ready", "claimed"].includes(unit.state)) throw new PoolEnrollmentDenied();
    const facts = input.facts ?? member.publicFacts;
    // Public identity is write-once even while no org owns the box.
    if (member.publicFacts && input.facts && (member.publicFacts.vmPublicKey !== input.facts.vmPublicKey ||
      member.publicFacts.tangThumbprint && member.publicFacts.tangThumbprint !== input.facts.tangThumbprint ||
      member.publicFacts.ca && JSON.stringify(member.publicFacts.ca) !== JSON.stringify(input.facts.ca))) throw new PoolEnrollmentDenied();
    const ready = input.ready && !!facts?.vmPublicKey && !!facts.tangThumbprint && (member.role !== "mitm" || !!facts.ca);
    await tx.update(box).set({ ready, publicFacts: facts, lastSeenAt: new Date() }).where(eq(box.id, member.id));
    const peers = await tx.select().from(box).where(eq(box.pairId, unit.id));
    const peer = peers.find((b) => b.id !== member.id);
    if (unit.state !== "claimed" || !unit.handoffEnabled) return { action: "wait" as const,
      peer: peer?.publicFacts && peer.privateIp ? { id: peer.id, ip: peer.privateIp, name: peer.neutralName, ...peer.publicFacts } : null };
    if (!unit.organizationId || !unit.claimedAt || Date.now() - unit.claimedAt.getTime() > POOL_CLAIM_TIMEOUT_MS) throw new PoolEnrollmentDenied();
    const id = member.role === "mitm" ? unit.firewallVmId : unit.agentVmId;
    const [owned] = await tx.select().from(vm).where(and(eq(vm.id, id!), eq(vm.organizationId, unit.organizationId))).for("update");
    if (!owned || owned.hetznerServerId !== member.serverId || owned.vmPublicKey || owned.status !== "initializing") throw new PoolEnrollmentDenied();
    const [recovery] = await tx.select().from(orgBackupSettings).where(eq(orgBackupSettings.organizationId, unit.organizationId));
    if (!recovery?.recoveryPublicKey) throw new PoolEnrollmentDenied();
    const [firewall] = await tx.select().from(vm).where(eq(vm.id, unit.firewallVmId!));
    const boot = generateBootstrapToken(10 * 60_000);
    const progress = generateBootstrapToken(10 * 60_000);
    await tx.update(vm).set({ bootstrapTokenHash: boot.hash, bootstrapTokenExpiresAt: boot.expiresAt, provisionTokenHash: progress.hash, provisionTokenExpiresAt: progress.expiresAt }).where(eq(vm.id, owned.id));
    await tx.update(box).set({ tokenHash: null, consumedAt: new Date() }).where(eq(box.id, member.id));
    const appUrl = consoleCallbackUrl();
    const vars = firstProvisionVars({ role: member.role, vmId: owned.id, organizationId: unit.organizationId,
      hostname: agentHostname(owned), appUrl, bootstrapToken: boot.token, saasPublicKey: owned.saasPublicKey!,
      proxyIp: getProxyIp(), firewallPrivateIp: firewall.privateIp!, firewallPublicKey: firewall.vmPublicKey ?? peers.find((b) => b.role === "mitm")?.publicFacts?.vmPublicKey ?? "",
      updatePin: { ansible_repo_url: unit.ansibleRepo, ansible_branch: unit.ansibleBranch, update_allow_unverified: "false" },
      encryption: luksVars({ secured: true, recoveryPublicKey: recovery.recoveryPublicKey }),
    });
    return { action: "claim" as const, vars: { ...vars, handle_hostname: handleHostname(owned), org_id: unit.organizationId, ssh_debug: "false" } as Record<string, string>,
      progress: { url: `${appUrl}/api/vm-agent/provision`, token: progress.token, vmId: owned.id } };
  });
}

/** Keep the console and secret pushes pending until both members prove their claim is complete. */
export async function poolReadyGate(machine: typeof vm.$inferSelect): Promise<200 | 202 | 409> {
  const environment = readyPoolEnvironment();
  if (!environment) return 200;
  const owned = await db.query.readyPoolPair.findFirst({ where: and(eq(pair.environment, environment),
    eq(pair.organizationId, machine.organizationId), or(eq(pair.agentVmId, machine.id), eq(pair.firewallVmId, machine.id))) });
  if (!owned || owned.state === "active") return 200;
  const original = await db.query.readyPoolBox.findFirst({ where: and(eq(box.pairId, owned.id), eq(box.serverId, machine.hetznerServerId ?? -1)) });
  if (!original) return 200; // The replacement cold pair has its own normal readiness path.
  if (owned.state !== "claimed") return 409;
  // This route is called only after the normal agent bootstrap has installed its CA,
  // configured egress and waited for its gateway. A completed Ansible play is not that proof.
  await db.insert(event).values({ id: `pool-started:${original.id}`, environment, pairId: owned.id,
    organizationId: machine.organizationId, size: owned.size, location: owned.location,
    kind: "box_started", code: original.id }).onConflictDoNothing();
  // The leased watcher alone finalizes a claim, including the provider egress transition.
  // Otherwise /ready can race that same transition and detach its default firewall twice.
  return 202;
}
