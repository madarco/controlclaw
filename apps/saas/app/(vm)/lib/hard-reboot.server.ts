import { NOT_FOR_ADOPTED } from "@/app/(vm)/lib/adopted";
import "server-only";
import { and, eq } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { emit as defaultEmit, type EmitInput } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { rebootServer } from "./hetzner";
import { HARD_REBOOT_REFUSED } from "./hard-reboot";
import { assertPairedOrConfirmed, recoverableDisk } from "./disk-pairing";
import { confirmPairing } from "./disk-pairing.server";
import { pairingOpts } from "./disk-encryption";

/**
 * Hard reboot: reboot the server itself at Hetzner, for a box that Restart cannot reach (its
 * network is gone, its vm-agent is hung). Restart only restarts OpenClaw or the proxy service.
 *
 * One helper for every caller — an agent's page, the Firewall page, the Brain page and the system
 * admin panel — so the checks and the Hetzner call are in one place. Hetzner's `reboot` sends the
 * server an ACPI reboot, the same as pressing its power button: the disk, the keys and every file
 * survive. See "Hard reboot" in apps/saas/docs/features/agent-settings.md and firewall.md.
 */


export type HardRebootTarget = {
  id: string;
  name: string | null;
  status: string;
  hetznerServerId: number | null;
  /** `adopted`: a machine the organization runs; there is nothing of ours to reboot. */
  provider?: string | null;
  /** For the pairing check (`disk-pairing.ts`). Left out, the box is treated as paired. */
  role?: string | null;
  diskState?: "none" | "locked" | "unlocked" | null;
  diskPartners?: number | null;
  diskSeenAt?: Date | null;
  secured?: boolean | null;
  createdAt?: Date | null;
  software?: { features?: string[] } | null;
  /** With these two the question knows whether the recovery key could open the disk afterwards (`recoverableDisk`). */
  diskRecoveryBlob?: unknown;
  diskUnlockIdentity?: string | null;
};

export type HardRebootDeps = {
  reboot?: (serverId: number) => Promise<void>;
  /** The person was told the disk is not paired and that the agent comes back locked, and said to go on. */
  confirmUnpaired?: boolean;
  /** The agent's name as they typed it, which is asked for when nothing could open the disk afterwards. */
  confirmName?: string | null;
  /** The caller already asked the pairing question with the database (`confirmPairing`), and it passed. */
  pairingAsked?: boolean;
  /** A tool call: a box that never reported is not asked whether it is locked. */
  noProbe?: boolean;
};

/**
 * Reboot one box's server. Throws an `ORPCError` with a sentence a person can read when the box
 * cannot be rebooted, and a generic one when Hetzner refused (the detail goes to the log).
 */
/** What refuses a hard reboot outright, whatever anyone confirms. Before the pairing question, so nobody is asked about a reboot that will not happen. */
export function assertRebootable(box: Pick<HardRebootTarget, "hetznerServerId" | "status" | "provider">): void {
  if (box.provider === "adopted") throw new ORPCError("PRECONDITION_FAILED", { message: NOT_FOR_ADOPTED });
  const refusedFirst = HARD_REBOOT_REFUSED[box.status];
  // A box in Docker has no server id: `docker restart` (runHardRebootAgent's Docker branch).
  if (box.provider === "docker") {
    if (refusedFirst) throw new ORPCError("PRECONDITION_FAILED", { message: refusedFirst });
    return;
  }
  if (!box.hetznerServerId) {
    throw new ORPCError("PRECONDITION_FAILED", { message: "This box has no server to reboot yet." });
  }
  const refused = HARD_REBOOT_REFUSED[box.status];
  if (refused) throw new ORPCError("PRECONDITION_FAILED", { message: refused });
}

/** The same, as a yes or no. */
export function rebootable(box: Pick<HardRebootTarget, "hetznerServerId" | "status" | "provider">): boolean {
  if (box.provider === "docker") return !HARD_REBOOT_REFUSED[box.status];
  return box.provider !== "adopted" && !!box.hetznerServerId && !HARD_REBOOT_REFUSED[box.status];
}

export async function hardRebootBox(box: HardRebootTarget, deps: HardRebootDeps = {}): Promise<void> {
  assertRebootable(box);
  // A box in Docker (an agent or its firewall): `docker restart`. No disk pairing: no LUKS there.
  if (box.provider === "docker") {
    const row = await db.query.vm.findFirst({ where: eq(vm.id, box.id) });
    if (!row) throw new ORPCError("NOT_FOUND", { message: "This box no longer exists." });
    try {
      const { powerDockerBox } = await import("./docker/docker-provision.server");
      await powerDockerBox(row, "reboot");
    } catch (error) {
      console.error("[hard-reboot] docker restart failed", { vmId: box.id, error });
      throw new ORPCError("BAD_GATEWAY", { message: "Docker did not restart the box. Try again in a moment.", cause: error });
    }
    return;
  }
  if (!box.hetznerServerId) return;
  // An agent whose disk no other box can open would come back locked: asked first, and done when
  // an owner or admin confirms (`disk-pairing.ts`). A hung agent must stay rebootable.
  // A caller that loaded neither disk column is not looked at for "recoverable" (older callers, tests).
  const looked = box.diskRecoveryBlob !== undefined || box.diskUnlockIdentity !== undefined;
  // Not asked twice: the caller's question also asked the box itself, which this one cannot.
  if (!deps.pairingAsked) assertPairedOrConfirmed({ ...box, ...(looked ? { recoverable: recoverableDisk(box) } : {}) }, deps.confirmUnpaired, { ...pairingOpts(), confirmName: deps.confirmName });
  try {
    await (deps.reboot ?? rebootServer)(box.hetznerServerId);
  } catch (error) {
    console.error("[hard-reboot] Hetzner reboot failed", { vmId: box.id, error });
    throw new ORPCError("BAD_GATEWAY", { message: "Hetzner didn’t take the reboot. Try again in a moment.", cause: error });
  }
}

export type HardRebootAgentDeps = HardRebootDeps & {
  load?: (vmId: string, organizationId: string) => Promise<HardRebootTarget | null>;
  emit?: (input: EmitInput) => Promise<void>;
};

/** The columns a hard reboot reads, the disk's among them: a caller that leaves those out skips the pairing question. */
const TARGET = { id: true, name: true, status: true, hetznerServerId: true, provider: true, role: true, organizationId: true, diskState: true, diskPartners: true, diskSeenAt: true, secured: true, createdAt: true, software: true, diskRecoveryBlob: true, diskUnlockIdentity: true } as const;

/** Any box by its id, for the system admin's Hard reboot, which is not scoped to an organization. */
export async function loadHardRebootTarget(vmId: string) {
  return (await db.query.vm.findFirst({ where: eq(vm.id, vmId), columns: TARGET })) ?? null;
}

async function loadAgent(vmId: string, organizationId: string): Promise<HardRebootTarget | null> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
    columns: TARGET,
  });
  return row ?? null;
}

/**
 * Hard reboot an agent from its page. Owners and admins only, like Restart. No confirmation code:
 * a reboot does not weaken zero trust, it only takes the agent away for a minute or two.
 */
export async function runHardRebootAgent(
  organizationId: string,
  actor: { userId: string; memberRole: string | null | undefined },
  vmId: string,
  deps: HardRebootAgentDeps = {},
): Promise<{ ok: true }> {
  if (!hasPermission((actor.memberRole ?? "") as MemberRole, "manageAgents")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can manage agents" });
  }
  const box = await (deps.load ?? loadAgent)(vmId, organizationId);
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This agent no longer exists. Refresh the page." });
  // With the database: a confirmed reboot of a new agent that has not reported its disk is written down as unpaired.
  assertRebootable(box);
  // A box in Docker: `docker restart` in hardRebootBox, with no disk pairing (no LUKS there).
  if (box.provider === "docker") {
    await hardRebootBox(box, deps);
    await (deps.emit ?? defaultEmit)({ type: "vm.hard_reboot", organizationId, actorUserId: actor.userId, payload: { vmId: box.id, name: box.name } });
    return { ok: true };
  }
  if (!deps.load) await confirmPairing({ ...box, organizationId, diskRecoveryBlob: box.diskRecoveryBlob ?? null, diskUnlockIdentity: box.diskUnlockIdentity ?? null }, deps.confirmUnpaired, deps.confirmName, { noProbe: deps.noProbe });
  await hardRebootBox(box, { ...deps, pairingAsked: !deps.load });
  await (deps.emit ?? defaultEmit)({
    type: "vm.hard_reboot",
    organizationId,
    actorUserId: actor.userId,
    payload: { vmId: box.id, name: box.name, ...(deps.confirmUnpaired ? { confirmedUnpaired: true } : {}) },
  });
  return { ok: true };
}
