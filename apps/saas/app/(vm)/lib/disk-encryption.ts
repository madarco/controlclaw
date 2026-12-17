import { db, cuid } from "@/lib/db";
import { vm, orgBackupSettings, agentActivity } from "@/lib/db/schema";
import type { VmRole } from "@/lib/db/schema/vm";
// `cuid` is the repo's id generator (lib/db), so activity rows here look like every other one.
import { and, eq, ne, sql } from "drizzle-orm";
// A leaf module, so this file stays importable by anything that cannot load `server-only` —
// `scripts/mitm-e2e.ts` builds a real pair and needs `luksVars`.
import { ProvisioningError } from "./provisioning-error";
import { protectionOffSwitch } from "@/lib/runtime-env";
import type { RecoveryKeyRequirement } from "@/app/(backups)/lib/backups.schema";
import { NOT_A_PARTNER, diskOpenLine, firstBootPartner } from "./disk-open";

export type { RecoveryKeyRequirement };

/**
 * Encryption at rest: what the control plane has to do about it.
 *
 * The box side is in the Ansible repo (`disk-encryption.yml`, `cc-secure`, `cc-secure-daemon`); the
 * design and its honest limits are in `docs/plans/disk-encryption.md`. From here there are only four
 * jobs, and none of them involves holding a key:
 *
 *   1. pass the organization's recovery PUBLIC key at provisioning, so the box can seal its own
 *      passphrase to something only the owner can open (`luksVars`);
 *   2. refuse to create an org's first secured box until that key exists (`assertRecoveryKeyForFirstBox`);
 *   3. tell each box which partners to bind a keyslot to, and which to drop (`partnersFor`);
 *   4. relay ciphertext when an owner unlocks a box whose partners are all down.
 *
 * What the control plane never has: the passphrase, the container's contents, or any way to open a
 * disk. The sealed blob it mirrors is ciphertext to us.
 */

/** For `pairingOf` (`disk-pairing.ts`): where new boxes get no encrypted disk, a box that says nothing about a disk has none. */
export const pairingOpts = (): { encryption: boolean } => ({ encryption: !protectionOffSwitch("ENABLE_DISK_ENCRYPTION") });

/** Is disk encryption on for a box we are about to create? Follows `secured`, with no separate switch. */
export function diskEncryptionEnabled(opts: { secured: boolean }): boolean {
  // Deliberately tied to `secured` rather than given a flag of its own. An unsecured dev box has no
  // firewall, so it would have no partner, so every reboot would need a human — on the one kind of box
  // whose whole point is speed. A second switch would only be a way for the two to drift apart.
  if (!opts.secured) return false;
  // `ENABLE_DISK_ENCRYPTION=false` is ignored on a self-hosted console that is not a dev one. A box a
  // dev console made with it off would then read as an encrypted box that never reported; no such
  // box exists outside development, since SELF_HOSTED arrived with this rule.
  return !protectionOffSwitch("ENABLE_DISK_ENCRYPTION");
}

/**
 * The organization's recovery key, X25519 public half. The box seals its disk passphrase to this and
 * to nothing else, so without it there is no way into a box whose partners are all down.
 */
export async function orgRecoveryPublicKey(organizationId: string): Promise<string | null> {
  const settings = await db.query.orgBackupSettings.findFirst({
    where: eq(orgBackupSettings.organizationId, organizationId),
    columns: { recoveryPublicKey: true },
  });
  return settings?.recoveryPublicKey ?? null;
}

/**
 * Where an organization stands on the recovery key its next secured box needs. The states are
 * described on `RecoveryKeyRequirement` (`backups.schema.ts`, so the browser can read the type).
 */
export async function recoveryKeyRequirement(organizationId: string, opts: { secured: boolean }): Promise<RecoveryKeyRequirement> {
  if (!diskEncryptionEnabled(opts)) return { state: "not_needed" };
  const settings = await db.query.orgBackupSettings.findFirst({
    where: eq(orgBackupSettings.organizationId, organizationId),
    columns: { recoveryPublicKey: true, recoveryFingerprint: true },
  });
  if (settings?.recoveryPublicKey) return { state: "set", fingerprint: settings.recoveryFingerprint ?? null };

  const boxes = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), ne(vm.status, "deleting")),
    columns: { role: true, diskState: true },
  });
  if (boxes.some((b) => b.diskState !== "none")) return { state: "not_needed" };
  return boxes.some((b) => b.role === "mitm") ? { state: "needed_via_backups" } : { state: "needed" };
}

/**
 * Refuse to create an organization's **first** secured box until it has a recovery key.
 *
 * This is the one place this feature makes the product harder to use, and it is deliberate (the
 * owner's decision, `docs/plans/disk-encryption.md` §15). The alternative is a box whose data is
 * gone the first time every box in the organization is down at once — because the sealed passphrase
 * is the only way in, and there would be nothing to have sealed it to.
 *
 * Onboarding and the create-agent dialog ask for the key before they get here (`recoveryKeyRequirement`),
 * so this is the backstop, not the flow. Only the first box: once one exists, later boxes seal to the
 * same key.
 */
export async function assertRecoveryKeyForFirstBox(organizationId: string, opts: { secured: boolean }): Promise<string | null> {
  const need = await recoveryKeyRequirement(organizationId, opts);
  if (need.state === "not_needed") return null;
  if (need.state === "set") return orgRecoveryPublicKey(organizationId);
  throw new ProvisioningError(
    need.state === "needed_via_backups"
      ? "Set a recovery key in Settings → Backups before creating this agent. Its disk is encrypted. If every box is ever down at once, only the recovery key can open it."
      : "Save a recovery key before creating your first agent. Its disk is encrypted. If every box is ever down at once, only the recovery key can open it.",
  );
}

/**
 * The Ansible vars a box needs to build its container. Nothing secret: a public key and a boolean.
 *
 * **Throws rather than returning `{}`** when encryption is wanted and there is no recovery key. The
 * quiet version of this shipped for about an hour and was wrong in the worst way: a firewall created
 * before the key existed got a PLAIN disk, the caller's assert then refused the agent, and the org
 * ended up — once they added a key — with an encrypted agent behind a permanently unencrypted
 * firewall that nothing would ever rebuild. A box is either encrypted or the call fails.
 */
export function luksVars(opts: { secured: boolean; recoveryPublicKey: string | null }): Record<string, string> {
  if (!diskEncryptionEnabled(opts)) return {};
  if (!opts.recoveryPublicKey) {
    throw new ProvisioningError(
      "Refusing to create a secured box with an unencrypted disk. This organization has no recovery key. A box built now could never be opened if its partners were all down.",
    );
  }
  return { disk_encryption: "true", luks_recovery_pubkey: opts.recoveryPublicKey };
}

export interface TangPartner {
  /** The partner's address on the org private network. The gate checks the source against this. */
  ip: string;
  /** Its tang thumbprint, as the partner reported it. Pinned at bind time; a wrong one is refused. */
  thumbprint: string;
  /** For the owner's activity feed, so an unlock names a box rather than an address. */
  name: string;
  role: VmRole;
}

/**
 * Which roles hold a key to a box of this role.
 *
 * Everything pairs with the firewall and only with the firewall: an agent's disk and the brain's
 * disk are opened by the firewall, and the firewall's disk by any one of the org's agents or its
 * brain (docs/plans/gbrain.md §4). A brain counts as a partner of the firewall for the same reason
 * an agent does: it is a box that is up when the firewall reboots.
 */
export function partnerRolesOf(role: VmRole): VmRole[] {
  return role === "mitm" ? ["openclaw", "gbrain"] : ["mitm"];
}

/**
 * Who should be able to open this box's disk.
 *
 * An agent's partner is the firewall, and so is the brain's. The firewall's partners are the org's
 * agents and its brain — one keyslot each, so any one of them being up is enough.
 *
 * Only boxes that have reported a thumbprint are included: a box that has not said what its tang key
 * is cannot be bound to, and guessing would mean pinning something the control plane made up, which
 * is the one thing the bind-time thumbprint check exists to stop.
 */
export async function partnersFor(box: { id: string; organizationId: string; role: VmRole }): Promise<TangPartner[]> {
  return (await diskReportReply(box)).partners;
}

/**
 * How long a box should wait before reporting again, in milliseconds.
 *
 * Normally a minute, which is the right beat for a settled organization: the partner list only
 * changes when a box is created or deleted. But it is exactly wrong in the minutes that matter.
 * A box that has just been created is not in its partner's list yet, so the partner turns its
 * first request away — a grey "Disk pairing with <agent> waited for it to finish setting up" on
 * the owner's Activity page, and up to a minute of a new agent's life spent waiting for a list
 * the control plane could have handed over immediately.
 *
 * The control plane is the one that knows a box was just made, so it is the one that decides. Five
 * seconds for as long as anything in the organization is new, a minute after that.
 */
export const DISK_REPORT_FAST_MS = 5_000;
export const DISK_REPORT_SLOW_MS = 60_000;
/** How long a box counts as new. Comfortably longer than a provision, which is the window that matters. */
export const DISK_REPORT_FAST_WINDOW_MS = 10 * 60_000;

export interface DiskReportReply {
  partners: TangPartner[];
  nextReportMs: number;
}

/**
 * What to tell a box that has just reported: who may open its disk, and when to come back.
 *
 * One query for both answers, because they are read off the same rows and this runs on every
 * box's report.
 */
export async function diskReportReply(
  box: { id: string; organizationId: string; role: VmRole },
  now: Date = new Date(),
): Promise<DiskReportReply> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, box.organizationId), ne(vm.status, "deleting")),
    columns: { id: true, name: true, role: true, privateIp: true, diskTangThumbprint: true, createdAt: true },
  });
  const wanted = partnerRolesOf(box.role);
  const partners = rows
    .filter((r) => r.id !== box.id && wanted.includes(r.role) && r.privateIp && r.diskTangThumbprint)
    .map((r) => ({ ip: r.privateIp!, thumbprint: r.diskTangThumbprint!, name: r.name, role: r.role }));

  // Any box in the organization, not only a partner of this one: the agent being created is what
  // makes the FIREWALL's list stale, and the firewall is the box that has to come back for it.
  const cutoff = now.getTime() - DISK_REPORT_FAST_WINDOW_MS;
  const somethingIsNew = rows.some((r) => r.createdAt.getTime() > cutoff);
  return { partners, nextReportMs: somethingIsNew ? DISK_REPORT_FAST_MS : DISK_REPORT_SLOW_MS };
}

/** What a box reports about its disk, on its heartbeat or when the control plane asks. */
export interface DiskReport {
  locked: boolean;
  thumbprint?: string | null;
  /** The passphrase sealed to the org's recovery key. Ciphertext; mirrored so the console can offer an unlock. */
  sealed?: unknown;
  unlockIdentity?: string | null;
  unlockFingerprint?: string | null;
  /** How many partners the disk is bound to. Sent by newer boxes, and only while the disk is open. */
  partners?: unknown;
}

/** The count a box reported, when it is one: a whole number a disk could have. */
export function reportedPartners(report: Pick<DiskReport, "locked" | "partners">): number | null {
  // A locked box cannot read its own key slots, so what it would say is not the count.
  if (report.locked || typeof report.partners !== "number" || !Number.isInteger(report.partners) || report.partners < 0 || report.partners > 64) return null;
  return report.partners;
}

export async function recordDiskReport(vmId: string, report: DiskReport, identity: { publicKey: string | null; unlockIdentity: string | null }): Promise<boolean> {
  const changed = await db
    .update(vm)
    .set({
      diskState: report.locked ? "locked" : "unlocked",
      diskSeenAt: new Date(),
      // Each of these is only ever written when the box actually said something, so a locked box's
      // report (which cannot read anything inside the container) never blanks what we already know.
      //
      // `diskTangAt` is the timestamp half of that, and it exists because the rule above has a
      // cost: a box whose `tangd` died reports `thumbprint: ""` and the column keeps yesterday's
      // value, which is how T-97 went unnoticed until a partner rebooted. Stamped only when a
      // thumbprint actually arrived, so "has this box served a thumbprint since <time>" is exact.
      ...(report.thumbprint ? { diskTangThumbprint: report.thumbprint, diskTangAt: new Date() } : {}),
      ...(report.sealed ? { diskRecoveryBlob: report.sealed as never } : {}),
      ...(reportedPartners(report) !== null ? { diskPartners: reportedPartners(report) } : {}),
      ...(report.unlockIdentity ? { diskUnlockIdentity: report.unlockIdentity } : {}),
      ...(report.unlockFingerprint ? { diskUnlockFingerprint: report.unlockFingerprint } : {}),
    })
    .where(and(eq(vm.id, vmId), sql`${vm.vmPublicKey} is not distinct from ${identity.publicKey}`,
      sql`${vm.diskUnlockIdentity} is not distinct from ${identity.unlockIdentity}`)).returning({ id: vm.id });
  return changed.length > 0;
}


/** One line from a box's tang gate: somebody asked to have this box's disk opened. */
export interface DiskOpen {
  at: string;
  /**
   * `tang.opened` is a disk actually being opened; `tang.refused` is that being turned down.
   * `tang.adv` is a partner reading the public advertisement — which is how a keyslot is BOUND, not
   * how a disk is opened. It is recorded on the box for support, and deliberately kept off the
   * owner's Activity page: it happens on a timer for every partner and would bury the two lines that
   * mean something.
   */
  event: "tang.opened" | "tang.refused" | "tang.adv";
  ip: string;
  name?: string | null;
  why?: string | null;
}

/**
 * Put every disk open, and every refusal, on the owner's Activity page.
 *
 * This is not decoration. `docs/security-design.md` says an operator who can boot a machine inside an
 * organization's network can have that organization's own box open it for them, and that this is an
 * acceptable residual *because the customer sees it happen*. This function is the "sees it happen".
 *
 * Deduped on the box's own timestamp and source, so the at-least-once reporting loop cannot write the
 * same open twice.
 */
export async function recordDiskOpens(box: { id: string; organizationId: string }, opens: DiskOpen[]): Promise<void> {
  const relevant = opens.filter((o) => o.at && o.ip && (o.event === "tang.opened" || o.event === "tang.refused"));
  if (relevant.length === 0) return;
  // The org's own boxes, by private address, for telling a first-boot race from a stranger.
  const own = relevant.some((o) => o.event === "tang.refused" && o.why === NOT_A_PARTNER)
    ? await db.query.vm.findMany({
        where: and(eq(vm.organizationId, box.organizationId), ne(vm.status, "deleting")),
        columns: { id: true, name: true, privateIp: true, createdAt: true },
      })
    : [];
  const rows = relevant
    .map((o) => {
      const at = new Date(o.at);
      const race = o.event === "tang.refused" ? firstBootPartner(o, at, own, box.id) : null;
      const { status, summary } = diskOpenLine(o, race);
      return {
        id: cuid(),
        organizationId: box.organizationId,
        vmId: box.id,
        source: "disk_open",
        status,
        occurredAt: at,
        summary,
        detail: { ip: o.ip, partner: o.name ?? race?.name ?? null, why: o.why ?? null, ...(race ? { firstBoot: true } : {}) },
        dedupeKey: `disk:${box.id}:${o.at}:${o.ip}:${o.event}`,
      };
    })
    .filter((r) => !Number.isNaN(r.occurredAt.getTime()));
  if (rows.length === 0) return;
  await db
    .insert(agentActivity)
    .values(rows)
    .onConflictDoNothing({ target: [agentActivity.organizationId, agentActivity.dedupeKey] });
}
