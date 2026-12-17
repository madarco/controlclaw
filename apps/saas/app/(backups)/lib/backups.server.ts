import "server-only";
import * as React from "react";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import {
  ARCHIVE_FILE_EXTENSION,
  DAILY_KEEP,
  WEEKLY_KEEP,
  encodeArchivePrelude,
  expiryFor,
  fingerprintOf,
  recoveryKeyFingerprint,
  planRetention,
  type ArchivePrelude,
  recoveryKeyTag,
  sealedTo,
} from "@controlclaw/backup-envelope";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm, vmConfig } from "@/lib/db/schema/vm";
import {
  backup,
  backupChange,
  backupKeyWrap,
  orgBackupSettings,
  type BackupArchive,
  type BackupChangeStatus,
  type BackupTrigger,
  type DiskResealReport,
  type PastRecoveryKey,
} from "@/lib/db/schema/backups";
import { emit } from "@/lib/events";
import { diskSealsView, MAX_PAST_KEYS, newlyMoved, pastKeyEntry, type DiskSealsView } from "./disk-seals";
import { sendEmail } from "@/lib/email";
import { FirewallRestoreTemplate } from "@/lib/emails/firewall-restore";
import { member, organization, user } from "@/lib/db/schema/auth";
import { refreshVmMitmCa } from "@/app/(vm)/lib/vm-command";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { agentSecuredDefault } from "@/app/(vm)/lib/provisioning";
import { recoveryKeyRequirement, type RecoveryKeyRequirement } from "@/app/(vm)/lib/disk-encryption";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS, type FirewallHeartbeat, type FirewallInventory } from "@/app/(mitm)/lib/firewall.schema";
import { channelConnection } from "@/lib/db/schema/channels";
import { agentLlmBinding, llmCredential, orgAiQuota } from "@/lib/db/schema/llm";
import { connectorAssignment } from "@/lib/db/schema/connectors";
import { backupStore, objectKeyFor, requireBackupStore } from "./store.server";
import {
  ARCHIVE_KINDS,
  BACKUP_CHANGE_STUCK_MS,
  FIREWALL_RESTORE_PHRASE,
  RECOVER_CLI_COMMAND,
  RECOVER_CLI_DEFAULT_PORT,
  type AgentArchiveKind,
  type BoxArchiveKind,
  archiveKindsFor,
  type AgentBackupsView,
  type BackupChangeView,
  type BackupChoiceView,
  type BackupSettingsView,
  type BackupView,
  type RecoverCliView,
  type FirewallRestoreView,
} from "./backups.schema";
import { emailBaseUrl, orgLink } from "@/lib/org-link";

/**
 * Backups, control-plane side (`docs/features/backups.md`).
 *
 * This file is bookkeeping and plumbing. It queues work for the org firewall, hands out presigned
 * URLs, and writes down what came back. What it deliberately never holds: a data key, a private key,
 * an archive byte, or a file name. Read it as the answer to "what could somebody who owned our
 * database do?" — withhold a backup, delete one, or serve an old one. Not read one.
 *
 * Shape borrowed wholesale from `(llm)/lib/llm.server.ts` and `(agents)/lib/agent-update.server.ts`:
 * the console proposes, the firewall answers on its heartbeat, and a code step may come in between.
 * The one thing that is new is the object store, and it only ever sees URLs.
 */

export type Actor = { userId: string; memberRole: string };
type VmRow = typeof vm.$inferSelect;
type BackupRow = typeof backup.$inferSelect;
type ChangeRow = typeof backupChange.$inferSelect;
type AgentRow = VmRow & { config?: { metadata: unknown } | null };

export const OPEN_STATUSES: BackupChangeStatus[] = ["queued", "awaiting_code"];

function agentLabel(row: AgentRow): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

function requireManage(actor: Actor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "manageBackups")) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to change backups." });
  }
}

function requireView(actor: Actor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "viewBackups")) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to see backups." });
  }
}

// ---- settings ----

export async function getSettings(organizationId: string) {
  return db.query.orgBackupSettings.findFirst({ where: eq(orgBackupSettings.organizationId, organizationId) });
}

async function ensureSettings(organizationId: string) {
  const existing = await getSettings(organizationId);
  if (existing) return existing;
  // Spread the daily run over the day by organisation, so a thousand orgs are not one spike at 03:00.
  // Deterministic from the id, so it does not move when the row is recreated.
  let sum = 0;
  for (const ch of organizationId) sum = (sum + ch.charCodeAt(0)) % 24;
  await db.insert(orgBackupSettings).values({ organizationId, scheduleHourUtc: sum }).onConflictDoNothing();
  return (await getSettings(organizationId))!;
}

/**
 * The firewall's own backup key, mirrored from its heartbeat. Stored rather than asked for because
 * nothing can call in to a mitm box — the same reason `updateState` is stored.
 *
 * The recovery fingerprint is mirrored too, and it is the authority: the firewall is what holds the
 * recovery public key, so if the two ever disagree the firewall is right and our row is stale.
 */
export async function backupStateFromBeat(box: VmRow, beat: FirewallHeartbeat, now: Date): Promise<void> {
  const b = beat.backup;
  if (!b) {
    // A firewall that reports no backup key at all. Either it predates backups, or it was rebuilt
    // and has not made its key yet: the key on our row then belongs to a box that no longer exists,
    // and the restore dialog would tell the owner to seal to it. Seen on prod 2026-09-22. Forget it,
    // and stop claiming the recovery key is live, as the branch below does when the box says so.
    const stale = await getSettings(box.organizationId);
    if (!stale?.firewallFingerprint) return;
    await db
      .update(orgBackupSettings)
      .set({
        firewallPublicKey: null,
        firewallFingerprint: null,
        firewallKeySeenAt: null,
        ...(stale.recoveryFingerprint && !stale.recoveryAwaitingFirewall ? { recoveryFingerprint: null, recoverySetAt: null, enabled: false } : {}),
      })
      .where(eq(orgBackupSettings.organizationId, box.organizationId));
    return;
  }
  const settings = await ensureSettings(box.organizationId);
  const set: Partial<typeof orgBackupSettings.$inferInsert> = {
    firewallPublicKey: b.publicKey,
    firewallFingerprint: b.fingerprint,
    firewallKeySeenAt: now,
  };
  // The certificate the box serves its `/recovery/*` routes with. Null (rather than left alone)
  // when the box says the routes are off, so the console never offers a command against a port
  // that will not answer.
  set.recoveryCertFingerprint = b.recoveryRoutes?.enabled ? (b.recoveryRoutes.certFingerprint ?? null) : null;
  if (b.recovery) {
    set.recoveryFingerprint = b.recovery.fingerprint;
    set.recoveryTofu = b.recovery.tofu;
    set.recoverySetAt = new Date(b.recovery.setAt);
    // Only when the box actually reports one. A beat that predates the field — or one that raced
    // the box's own fingerprint computation — must not clear a good value, because the console then
    // tells the owner their recovery key is too old and to replace a key that is fine.
    if (b.recovery.control) set.recoveryControlFingerprint = b.recovery.control;
    // A key saved before there was a firewall has now reached one.
    set.recoveryAwaitingFirewall = false;
    // The firewall holding a recovery key IS backups being on. A row that says otherwise (a restored
    // database, a half-finished enable) is corrected by the box, not the other way round.
    set.enabled = true;
  } else if (settings.recoveryFingerprint && !settings.recoveryAwaitingFirewall) {
    // (A key saved before the org had a firewall is not this case: no box has ever held it, so a box
    // without it is the first firewall, not a rebuilt one. It keeps showing as saved while the rebind
    // below hands it over.)
    //
    // The firewall has no recovery key but we think it does: it was rebuilt. Keep the PUBLIC key we
    // have — it is the only record of WHICH key the organisation's old backups were sealed to, which
    // is what the restore dialog compares a pasted key against — but stop claiming it is live.
    set.recoveryFingerprint = null;
    set.recoverySetAt = null;
    set.recoveryControlFingerprint = null;
    set.enabled = false;
  }
  // What the firewall says about moving the boxes' disk seals to its recovery key. Kept as it was
  // said, with when; the page reads it for the reason a box is still on an earlier key.
  const reseal = beat.disk_reseal;
  if (reseal) set.diskReseal = { ...reseal, seenAt: now.toISOString() };
  await db.update(orgBackupSettings).set(set).where(eq(orgBackupSettings.organizationId, box.organizationId));
  if (reseal) await noteResealedBoxes(box, settings.diskReseal ?? null, reseal).catch((error) => console.error("[backups] disk re-seal events failed", { boxId: box.id, error }));
  // Not while this firewall is putting itself back: the process that beats in the seconds between
  // the swap and its restart still holds the OLD box key, and a rebind handled then re-saves the
  // store with it, over the restored file (prod 2026-09-22: "backup store unreadable" after every
  // restore). The restored store carries the recovery key already.
  if (!b.recovery && !(await inFlightFirewallRestore(box.organizationId, now))) {
    await maybeRebindRecovery(box, { ...settings, ...set }, now);
  }
}

/** One Activity row per box the firewall newly reports as sealed to the current recovery key. */
async function noteResealedBoxes(box: VmRow, before: DiskResealReport | null, report: Omit<DiskResealReport, "seenAt">): Promise<void> {
  const moved = newlyMoved(before, report, box.id);
  if (moved.length === 0) return;
  const rows = await db.query.vm.findMany({ where: and(eq(vm.organizationId, box.organizationId), inArray(vm.id, moved)), columns: { id: true, name: true, role: true } });
  for (const row of rows) {
    await emit({
      type: "disk.resealed",
      organizationId: box.organizationId,
      actorUserId: null,
      payload: { vmId: row.id, name: row.name, firewall: row.role === "mitm", fingerprint: report.fingerprint, sealedTo: report.target },
    });
  }
}

/**
 * Give a rebuilt firewall back the recovery key the organisation already has.
 *
 * A firewall that was torn down and rebuilt holds no recovery key, so it can neither wrap a new
 * backup to one nor check a signature from `npx @controlclaw/recover`. Both halves of that key are
 * public and we hold them, so the box is simply sent them again: `backup.recovery.rebind`, which
 * the box accepts ONLY while it holds none (`rust/bins/mitm-agent/src/core/backup.rs`).
 *
 * **This is the one thing in the whole feature a compromised control plane could lie about**, and
 * it is not pretended otherwise: the box logs the fingerprint of the pair it was given on its
 * serial console, the CLI prints the fingerprint of the key the owner typed, and a mismatch means
 * stop. See `docs/security-design.md` § Backups.
 *
 * Nothing happens without BOTH halves on file — a recovery key made before the offline path
 * existed has no signing half here, and inventing one would lock the owner out of the routes with
 * a key they do not hold. It is backfilled the next time that key is pasted into the console.
 */
async function maybeRebindRecovery(box: VmRow, settings: { recoveryPublicKey?: string | null; recoverySigningPublicKey?: string | null }, now: Date): Promise<void> {
  const publicKey = settings.recoveryPublicKey;
  const signingPublicKey = settings.recoverySigningPublicKey;
  if (!publicKey || !signingPublicKey) return;
  // One at a time: a beat every five seconds must not queue twelve of these a minute.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "backup.recovery.rebind")) return;
  await queueFirewallCommand({
    organizationId: box.organizationId,
    mitmVmId: box.id,
    action: "backup.recovery.rebind",
    payload: { publicKey, signingPublicKey },
    now,
  }).catch((error) => console.error("[backups] the recovery key could not be sent to the rebuilt firewall", { organizationId: box.organizationId, error }));
}

// ---- views ----

function recoveryView(settings: Awaited<ReturnType<typeof getSettings>> | null | undefined) {
  if (!settings?.recoveryFingerprint || !settings.recoverySetAt) return null;
  return {
    fingerprint: settings.recoveryFingerprint,
    tofu: settings.recoveryTofu,
    setAt: settings.recoverySetAt.toISOString(),
    awaitingFirewall: settings.recoveryAwaitingFirewall,
  };
}

function archiveOf(row: BackupRow, kind: string): BackupArchive | undefined {
  return row.archives.find((a) => a.kind === kind);
}

function backupView(row: BackupRow, wraps: (typeof backupKeyWrap.$inferSelect)[], firewallFingerprint: string | null): BackupView {
  const mine = wraps.filter((w) => w.backupId === row.id);
  const openableByFirewall = mine.some((w) => w.recipient === "firewall" && firewallFingerprint !== null && w.fingerprint === firewallFingerprint);
  const needsRecoveryKey = row.status === "complete" && !openableByFirewall;
  return {
    id: row.id,
    vmId: row.vmId,
    vmName: row.vmName,
    kind: row.kind,
    status: row.status,
    trigger: row.trigger,
    archives: row.archives,
    plainBytes: row.plainBytes,
    cipherBytes: row.cipherBytes,
    error: row.error,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    recipients: mine.map((w) => ({ recipient: w.recipient, fingerprint: w.fingerprint })),
    // The question the console actually has to answer: can this be restored with nobody present?
    // Only if a wrap exists for the key the firewall says it has RIGHT NOW.
    needsRecoveryKey,
    recoveryWrapped: needsRecoveryKey ? (mine.find((w) => w.recipient === "recovery")?.wrapped ?? null) : null,
  };
}

export function changeView(row: ChangeRow, now: Date): BackupChangeView {
  return {
    id: row.id,
    kind: row.kind,
    vmId: row.vmId,
    backupId: row.backupId,
    archiveKind: row.archiveKind,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > BACKUP_CHANGE_STUCK_MS,
  };
}

/** Measured from the command, not the change: a change that sat in the console is not stale. */
async function staleCommandError(row: ChangeRow, now: Date): Promise<string | null> {
  const command = row.commandId
    ? await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId), columns: { createdAt: true, sentAt: true } })
    : null;
  const since = command?.sentAt ?? command?.createdAt ?? row.createdAt;
  if (now.getTime() - since.getTime() <= FIREWALL_COMMAND_STALE_MS) return null;
  return command?.sentAt ? "Your firewall took this but never reported back. Try again." : "Your firewall never picked this up. Try again.";
}

/** Read-driven expiry, no cron: a code that ran out or a command nobody took. */
export async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) error = "The code expired";
  else if (row.status === "queued") error = await staleCommandError(row, now);
  if (!error) return row;
  await db.update(backupChange).set({ status: "expired", error }).where(eq(backupChange.id, row.id));
  return { ...row, status: "expired", error };
}

/**
 * The change still in flight, scoped as the firewall scopes its pending codes: per box for a restore
 * (two agents can be restored at once) and per org for the recovery key.
 */
export async function openChange(
  organizationId: string,
  scope: { kind: "restore"; vmId: string } | { kind: "recovery_key" } | { kind: "firewall_restore" },
  now: Date,
): Promise<ChangeRow | null> {
  const rows = await db.query.backupChange.findMany({
    where: and(
      eq(backupChange.organizationId, organizationId),
      eq(backupChange.kind, scope.kind),
      // A firewall restore names the firewall box in `vmId`, and there is one of those per org, so
      // the kind alone already scopes it — unlike an agent restore, which is per box.
      scope.kind === "restore" ? eq(backupChange.vmId, scope.vmId) : scope.kind === "recovery_key" ? isNull(backupChange.vmId) : undefined,
      inArray(backupChange.status, OPEN_STATUSES),
    ),
    orderBy: [desc(backupChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet. Backups go through it, because it holds the keys." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take a backup right now." });
  }
  return box;
}

async function requireAgent(organizationId: string, vmId: string): Promise<AgentRow> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    with: { config: { columns: { metadata: true } } },
  });
  // The organization's brain is backed up the same way, as one `gbrain` archive.
  if (!row || (row.role !== "openclaw" && row.role !== "gbrain")) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  return row;
}

async function wrapsFor(backupIds: string[]) {
  if (backupIds.length === 0) return [];
  return db.query.backupKeyWrap.findMany({ where: inArray(backupKeyWrap.backupId, backupIds) });
}

/**
 * What to tell the owner about `npx @controlclaw/recover` — the path that does not go through us.
 *
 * Every value here was served by this control plane, which is exactly what makes the card a
 * convenience rather than a guarantee: the address, the port and the certificate fingerprint are
 * ours to get wrong or to lie about. What the card cannot fake is the check it prints next to
 * them — the owner reads the same two fingerprints off the box's serial console at their provider,
 * and a mismatch stops the restore.
 */
function recoverCliView(box: VmRow | null | undefined, settings: Awaited<ReturnType<typeof getSettings>> | null | undefined): RecoverCliView {
  const host = box?.ipv4 ?? null;
  const base = { port: RECOVER_CLI_DEFAULT_PORT, command: RECOVER_CLI_COMMAND, host, certFingerprint: settings?.recoveryCertFingerprint ?? null, recoveryControlFingerprint: settings?.recoveryControlFingerprint ?? null };
  if (!box) return { ...base, available: false, reason: "Your organization has no firewall yet, so there is nothing to restore onto." };
  if (!host) return { ...base, available: false, reason: "Your firewall has no public address recorded yet. Give it a minute." };
  if (!settings?.recoveryCertFingerprint) {
    return {
      ...base,
      available: false,
      reason:
        "Your firewall isn’t serving the recovery routes. Firewalls built after this feature shipped serve them. An older box can still restore from this page, and `recover decrypt` works on a downloaded archive either way.",
    };
  }
  if (!settings.recoveryControlFingerprint) {
    return {
      ...base,
      available: false,
      reason:
        "Your recovery key was made before the command line existed, so your firewall can’t check its signature. To use the command line, replace the recovery key above. The archives you already have keep working, and `recover decrypt` doesn’t need any of this.",
    };
  }
  return { ...base, available: true, reason: null };
}

export async function runGetAgentBackups(organizationId: string, actor: Actor, vmId: string): Promise<AgentBackupsView> {
  requireView(actor);
  const now = new Date();
  const agent = await requireAgent(organizationId, vmId);
  const settings = await getSettings(organizationId);
  const box = await findOrgMitmBox(organizationId);
  const own = await db.query.backup.findMany({
    where: and(eq(backup.organizationId, organizationId), eq(backup.vmId, vmId), eq(backup.kind, "agent")),
    orderBy: [desc(backup.startedAt)],
    limit: 30,
  });
  // A brain also lists the backups of a brain the organization deleted (its box is gone, so the
  // rows have no vm): a deleted brain's final backup is meant to be restored onto the next one.
  const earlierBrains =
    agent.role === "gbrain"
      ? (
          await db.query.backup.findMany({
            where: and(
              eq(backup.organizationId, organizationId),
              isNull(backup.vmId),
              eq(backup.kind, "agent"),
              // In SQL, before the limit: an org's deleted agents must not crowd a brain's backups out.
              sql`${backup.archives} @> '[{"kind":"gbrain"}]'::jsonb`,
            ),
            orderBy: [desc(backup.startedAt)],
            limit: 30,
          })
        )
      : [];
  const rows = [...own, ...earlierBrains].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime()).slice(0, 30);
  const wraps = await wrapsFor(rows.map((r) => r.id));
  const views = rows.map((r) => backupView(r, wraps, settings?.firewallFingerprint ?? null));
  const pending = await openChange(organizationId, { kind: "restore", vmId }, now);
  return {
    available: backupStore() !== null,
    enabled: settings?.enabled === true,
    canManage: hasPermission(actor.memberRole as MemberRole, "manageBackups"),
    secured: agent.secured,
    hasFirewall: !!box,
    firewallReachable: !!box?.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
    vm: {
      id: agent.id,
      name: agent.name,
      displayName: (agent.config?.metadata as { displayName?: string } | null)?.displayName ?? null,
      status: agent.status,
      role: agent.role,
    },
    recovery: recoveryView(settings),
    firewall: settings?.firewallFingerprint && settings.firewallPublicKey ? { fingerprint: settings.firewallFingerprint, publicKey: settings.firewallPublicKey } : null,
    recoverCli: recoverCliView(box, settings),
    backups: views,
    pending: pending ? changeView(pending, now) : null,
    running: views.find((v) => v.status === "pending" || v.status === "running") ?? null,
  };
}

export async function runGetBackupSettings(organizationId: string, actor: Actor): Promise<BackupSettingsView> {
  requireView(actor);
  const now = new Date();
  const settings = await getSettings(organizationId);
  const box = await findOrgMitmBox(organizationId);
  const rows = await db.query.backup.findMany({
    where: and(eq(backup.organizationId, organizationId), eq(backup.kind, "firewall")),
    orderBy: [desc(backup.startedAt)],
    limit: 10,
  });
  const wraps = await wrapsFor(rows.map((r) => r.id));
  const pending = await openChange(organizationId, { kind: "recovery_key" }, now);
  const firewallRestore = await firewallRestoreView(organizationId, actor, now);
  return {
    available: backupStore() !== null,
    enabled: settings?.enabled === true,
    canManage: hasPermission(actor.memberRole as MemberRole, "manageBackups"),
    hasFirewall: !!box,
    firewallReachable: !!box?.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
    recovery: recoveryView(settings),
    firewall:
      settings?.firewallFingerprint && settings.firewallPublicKey && settings.firewallKeySeenAt
        ? { fingerprint: settings.firewallFingerprint, publicKey: settings.firewallPublicKey, seenAt: settings.firewallKeySeenAt.toISOString() }
        : null,
    schedule: { enabled: settings?.scheduleEnabled !== false, hourUtc: settings?.scheduleHourUtc ?? 3 },
    lastRunAt: settings?.lastRunAt?.toISOString() ?? null,
    pending: pending ? changeView(pending, now) : null,
    firewallBackups: rows.map((r) => {
      const view = backupView(r, wraps, settings?.firewallFingerprint ?? null);
      // A firewall backup ALWAYS needs the browser to rewrap: it is sealed to the recovery key
      // alone, because the firewall's own key is one of the files inside it. `backupView` decides
      // otherwise the moment a `firewall` wrap exists for the current key — which it does as soon
      // as one restore has been proposed — and that would leave a second attempt, after a failed
      // one, with nothing to rewrap from and no way to retry.
      if (!firewallRestore.restorableBackupIds.includes(r.id)) return view;
      return { ...view, recoveryWrapped: wraps.find((w) => w.backupId === r.id && w.recipient === "recovery")?.wrapped ?? null };
    }),
    firewallRestore,
    recoverCli: recoverCliView(box, settings),
    diskSeals: await diskSealsFor(organizationId, settings, box?.id ?? null),
  };
}

/** A box reports on its disk every minute, more slowly while it waits locked. Quiet for this long is "not reporting". */
const DISK_REPORT_FRESH_MS = 6 * 60_000;

/** Which recovery key each box's disk is sealed to (`disk-seals.ts`). Null with no key or no sealed box. */
async function diskSealsFor(organizationId: string, settings: Awaited<ReturnType<typeof getSettings>> | null | undefined, firewallVmId: string | null): Promise<DiskSealsView | null> {
  if (!settings?.recoveryPublicKey) return null;
  let currentTag: string | null = null;
  try {
    currentTag = await recoveryKeyTag(settings.recoveryPublicKey);
  } catch {
    return null;
  }
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), isNotNull(vm.diskRecoveryBlob), sql`${vm.status} <> 'deleting'`),
    columns: { id: true, name: true, role: true, status: true, diskSeenAt: true, diskRecoveryBlob: true },
  });
  // "Running" is the box's own word, not our row's: a secured box reports on its disk every minute
  // for as long as it is up, and a server powered off from outside keeps `status: running` here.
  const heard = Date.now() - DISK_REPORT_FRESH_MS;
  return diskSealsView({
    boxes: rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role,
      sealedTo: sealedTo(r.diskRecoveryBlob),
      running: r.status === "running" && !!r.diskSeenAt && r.diskSeenAt.getTime() >= heard,
    })),
    currentTag,
    tofu: settings.recoveryTofu,
    history: settings.recoveryKeyHistory ?? [],
    report: settings.diskReseal ?? null,
    firewallVmId,
  });
}

/**
 * Ask the firewall to confirm the recovery key the organization already has, with a code. For a key
 * that was saved without one: the firewall moves no disk to such a key, and this is how it becomes
 * one it does. The same proposal as a replacement, with the key on record.
 */
export async function runConfirmRecoveryKey(organizationId: string, actor: Actor): Promise<{ changeId: string }> {
  requireManage(actor);
  const settings = await getSettings(organizationId);
  if (!settings?.recoveryPublicKey) throw new ORPCError("BAD_REQUEST", { message: "This organization has no recovery key to confirm." });
  return runEnableBackups(organizationId, actor, settings.recoveryPublicKey, settings.recoverySigningPublicKey ?? undefined);
}

export async function runGetBackupChange(organizationId: string, actor: Actor, changeId: string): Promise<BackupChangeView> {
  // A read, but `sentVia` names the channel and person a code went to. Same gate as the page.
  requireManage(actor);
  const now = new Date();
  const row = await db.query.backupChange.findFirst({
    where: and(eq(backupChange.id, changeId), eq(backupChange.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  return changeView(await expireIfDue(row, now), now);
}

/**
 * Backups an org could start a new agent from: complete, with a workspace archive, newest per agent.
 * Includes backups whose agent no longer exists — that is the case this list is for.
 */
export async function runListBackupChoices(organizationId: string, actor: Actor): Promise<BackupChoiceView[]> {
  requireView(actor);
  const settings = await getSettings(organizationId);
  const rows = await db.query.backup.findMany({
    where: and(eq(backup.organizationId, organizationId), eq(backup.kind, "agent"), eq(backup.status, "complete")),
    orderBy: [desc(backup.startedAt)],
    limit: 50,
  });
  const wraps = await wrapsFor(rows.map((r) => r.id));
  const seen = new Set<string>();
  const out: BackupChoiceView[] = [];
  for (const row of rows) {
    // `sourceVmId` rather than the display name: two destroyed agents that shared a name are two
    // agents, and collapsing them here would hide the older one's backups from this picker entirely.
    const key = row.sourceVmId ?? row.vmId ?? `name:${row.vmName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const view = backupView(row, wraps, settings?.firewallFingerprint ?? null);
    const archives = row.archives.map((a) => a.kind).filter((k): k is AgentArchiveKind => k === "workspace" || k === "state");
    if (archives.length === 0) continue;
    out.push({
      backupId: row.id,
      vmId: row.vmId,
      vmName: row.vmName,
      startedAt: view.startedAt,
      plainBytes: row.plainBytes,
      archives,
      needsRecoveryKey: view.needsRecoveryKey,
    });
  }
  return out;
}

// ---- turning it on, and the recovery key ----

/**
 * Turn backups on with a recovery key generated in the browser. Only the public half arrives here,
 * and it goes straight into a firewall command — the firewall decides whether to accept it, and asks
 * a person when it can.
 */
export async function runEnableBackups(
  organizationId: string,
  actor: Actor,
  recoveryPublicKey: string,
  recoverySigningPublicKey?: string,
): Promise<{ changeId: string }> {
  requireManage(actor);
  requireBackupStore();
  const now = new Date();
  await ensureSettings(organizationId);
  if (await openChange(organizationId, { kind: "recovery_key" }, now)) {
    throw new ORPCError("CONFLICT", { message: "A recovery key change is already in progress. Finish or cancel it first." });
  }
  const box = await requireFirewall(organizationId, now);
  const settings = await getSettings(organizationId);
  const summary = settings?.recoveryFingerprint ? "Replace your backup recovery key" : "Set your backup recovery key";

  const id = cuid();
  await db.insert(backupChange).values({
    id,
    organizationId,
    kind: "recovery_key",
    summary,
    status: "queued",
    // The `confirm` command carries only the code, so this is the only place the applied result can
    // learn which key was proposed. Public half: nothing secret is written down here.
    recoveryPublicKey,
    requestedByUserId: actor.userId,
    createdAt: now,
  });
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "backup.recovery.propose",
    // The public key is not a secret, so it travels in the plain payload. The firewall rewrites the
    // summary with both fingerprints in it, which is the whole point of asking it.
    payload: { changeId: id, publicKey: recoveryPublicKey, ...(recoverySigningPublicKey ? { signingPublicKey: recoverySigningPublicKey } : {}) },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(backupChange).set({ commandId: command.id }).where(eq(backupChange.id, id));
  // The signing half is written down now rather than when the firewall confirms: it is public, it
  // is what a REBUILT firewall has to be sent again (`maybeRebindRecovery`), and a change that was
  // confirmed on a box we then lost would otherwise leave us with no record of it at all.
  if (recoverySigningPublicKey) {
    await db.update(orgBackupSettings).set({ recoverySigningPublicKey }).where(eq(orgBackupSettings.organizationId, organizationId));
  }
  await emit({ type: "backup.recovery_key.proposed", organizationId, actorUserId: actor.userId, payload: { changeId: id } });
  return { changeId: id };
}

/**
 * What an organization has to do about its recovery key before its next agent can be created.
 * Read by onboarding and the create-agent dialog, so they ask for the key before the create call
 * would refuse. Anyone who can see the organization's agents may ask: it names no key, only a
 * fingerprint, and a member cannot act on it.
 */
export async function runGetRecoveryKeyRequirement(organizationId: string, actor: Actor): Promise<RecoveryKeyRequirement> {
  requireView(actor);
  return recoveryKeyRequirement(organizationId, { secured: agentSecuredDefault() });
}

/**
 * Save the organization's FIRST recovery key, before it has a firewall.
 *
 * Every other change to the key goes through the firewall (`runEnableBackups`), because the
 * firewall is the authority on it. That cannot apply here: a firewall is only created with the
 * organization's first agent, and the first agent's disk — and the firewall's own — is sealed to
 * this key, so the key has to exist first (`docs/plans/disk-encryption.md` §7.1). This is the same
 * trust-on-first-use the firewall itself applies to a first key when nobody is approved on a
 * channel, and it is marked the same way (`recoveryTofu`).
 *
 * Only the two public halves arrive. The secret half was made in the browser and stays there.
 *
 * Refused when the organization already has a key — replacing one is always the firewall's
 * decision — and when it already has a firewall, which then has to be the one to accept it. The
 * firewall the first agent brings up is handed the key on its first heartbeat
 * (`maybeRebindRecovery`), exactly as a rebuilt firewall is.
 */
export async function runSetFirstRecoveryKey(
  organizationId: string,
  actor: Actor,
  keys: { recoveryPublicKey: string; recoverySigningPublicKey: string },
  now = new Date(),
): Promise<{ fingerprint: string }> {
  requireManage(actor);
  if (await findOrgMitmBox(organizationId)) {
    throw new ORPCError("CONFLICT", {
      message: "Your organization already has a firewall, so the recovery key has to go through it. Set it in Settings → Backups.",
    });
  }
  let fingerprint: string;
  let control: string;
  try {
    // The same two strings the firewall computes when it is handed this pair (`rust/bins/mitm-agent`
    // `rebindRecovery`), so the console and the box's serial console agree before and after.
    fingerprint = await fingerprintOf(keys.recoveryPublicKey);
    control = await recoveryKeyFingerprint({ publicKey: keys.recoveryPublicKey, signingPublicKey: keys.recoverySigningPublicKey });
  } catch (error) {
    throw new ORPCError("BAD_REQUEST", { message: "That isn’t a recovery key ControlClaw can use.", cause: error });
  }
  await ensureSettings(organizationId);
  // Conditional on there being no key, in the same statement, so two tabs cannot both "win" and a
  // key that is already there is never overwritten by this path.
  const written = await db
    .update(orgBackupSettings)
    .set({
      enabled: true,
      recoveryPublicKey: keys.recoveryPublicKey,
      recoverySigningPublicKey: keys.recoverySigningPublicKey,
      recoveryFingerprint: fingerprint,
      recoveryControlFingerprint: control,
      recoveryTofu: true,
      recoveryAwaitingFirewall: true,
      recoverySetAt: now,
    })
    .where(and(eq(orgBackupSettings.organizationId, organizationId), isNull(orgBackupSettings.recoveryPublicKey)))
    .returning({ organizationId: orgBackupSettings.organizationId });
  if (written.length === 0) {
    throw new ORPCError("CONFLICT", { message: "Your organization already has a recovery key. Replace it from Settings → Backups." });
  }
  await emit({ type: "backup.recovery_key.saved", organizationId, actorUserId: actor.userId, payload: { fingerprint, tofu: true } });
  return { fingerprint };
}

export async function runSetSchedule(organizationId: string, actor: Actor, input: { scheduleEnabled: boolean; scheduleHourUtc?: number }): Promise<{ ok: true }> {
  requireManage(actor);
  await ensureSettings(organizationId);
  await db
    .update(orgBackupSettings)
    .set({ scheduleEnabled: input.scheduleEnabled, ...(input.scheduleHourUtc !== undefined ? { scheduleHourUtc: input.scheduleHourUtc } : {}) })
    .where(eq(orgBackupSettings.organizationId, organizationId));
  return { ok: true };
}

// ---- taking one ----

/**
 * Start a backup: write the row, presign one PUT per archive, and ask the firewall. The URLs are the
 * only thing the control plane contributes to the crypto, and they point at an object key we chose —
 * so a compromised control plane can send a backup somewhere else, but cannot read it when it gets
 * there.
 */
export async function startBackup(input: {
  organizationId: string;
  agent: AgentRow;
  kinds: BoxArchiveKind[];
  trigger: BackupTrigger;
  requestedByUserId?: string | null;
  now?: Date;
}): Promise<{ backupId: string }> {
  const now = input.now ?? new Date();
  const store = requireBackupStore();
  const box = await requireFirewall(input.organizationId, now);
  const settings = await getSettings(input.organizationId);
  if (!settings?.enabled) throw new ORPCError("BAD_REQUEST", { message: "Turn backups on for this organization first." });
  if (!input.agent.secured) {
    throw new ORPCError("BAD_REQUEST", { message: "Backups need the firewall, and this agent is an unsecured development box." });
  }
  const inFlight = await db.query.backup.findFirst({
    where: and(eq(backup.vmId, input.agent.id), inArray(backup.status, ["pending", "running"])),
  });
  if (inFlight && now.getTime() - inFlight.startedAt.getTime() < 2 * 60 * 60_000) {
    throw new ORPCError("CONFLICT", { message: "This agent is already being backed up. Wait for that to finish." });
  }

  const id = cuid();
  const uploads: Record<string, string> = {};
  for (const kind of input.kinds) uploads[kind] = await store.putUrl(objectKeyFor({ organizationId: input.organizationId, backupId: id, archiveKind: kind }));

  await db.insert(backup).values({
    id,
    organizationId: input.organizationId,
    vmId: input.agent.id,
    sourceVmId: input.agent.id,
    vmName: agentLabel(input.agent),
    kind: "agent",
    status: "pending",
    trigger: input.trigger,
    archives: [],
    requestedByUserId: input.requestedByUserId ?? null,
    startedAt: now,
  });
  const command = await queueFirewallCommand({
    organizationId: input.organizationId,
    mitmVmId: box.id,
    action: "backup.run",
    payload: {
      backupId: id,
      agent: { vmId: input.agent.id, name: agentLabel(input.agent), hostname: agentHostname(input.agent) },
      kinds: input.kinds,
      uploads,
    },
    requestedByUserId: input.requestedByUserId ?? null,
    now,
  });
  await db.update(backup).set({ commandId: command.id }).where(eq(backup.id, id));
  await emit({
    type: "backup.started",
    organizationId: input.organizationId,
    actorUserId: input.requestedByUserId ?? null,
    payload: { backupId: id, vmId: input.agent.id, trigger: input.trigger, kinds: input.kinds },
  });
  return { backupId: id };
}

export async function runBackupNow(organizationId: string, actor: Actor, vmId: string, kinds: BoxArchiveKind[]): Promise<{ backupId: string }> {
  requireManage(actor);
  const agent = await requireAgent(organizationId, vmId);
  // Only what this box holds: a brain's one archive, or the agent kinds that were asked for.
  const own = archiveKindsFor(agent.role);
  const wanted = kinds.filter((k) => own.includes(k));
  return startBackup({ organizationId, agent, kinds: wanted.length ? wanted : own, trigger: "manual", requestedByUserId: actor.userId });
}

/** The firewall's own state. Only possible once a recovery key exists: its own key is inside it. */
export async function startFirewallBackup(input: { organizationId: string; trigger: BackupTrigger; requestedByUserId?: string | null; now?: Date }): Promise<{ backupId: string } | null> {
  const now = input.now ?? new Date();
  const store = backupStore();
  if (!store) return null;
  const settings = await getSettings(input.organizationId);
  if (!settings?.enabled || !settings.recoveryFingerprint) return null;
  const box = await findOrgMitmBox(input.organizationId);
  if (!box || box.status !== "running" || !box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) return null;

  const id = cuid();
  const uploadUrl = await store.putUrl(objectKeyFor({ organizationId: input.organizationId, backupId: id, archiveKind: "firewall" }));
  await db.insert(backup).values({
    id,
    organizationId: input.organizationId,
    vmId: box.id,
    sourceVmId: box.id,
    vmName: box.name,
    kind: "firewall",
    status: "pending",
    trigger: input.trigger,
    archives: [],
    requestedByUserId: input.requestedByUserId ?? null,
    startedAt: now,
  });
  const command = await queueFirewallCommand({
    organizationId: input.organizationId,
    mitmVmId: box.id,
    action: "backup.firewall-run",
    payload: { backupId: id, uploadUrl },
    requestedByUserId: input.requestedByUserId ?? null,
    now,
  });
  await db.update(backup).set({ commandId: command.id }).where(eq(backup.id, id));
  return { backupId: id };
}

export async function runBackupFirewallNow(organizationId: string, actor: Actor): Promise<{ backupId: string }> {
  requireManage(actor);
  const now = new Date();
  await requireFirewall(organizationId, now);
  const settings = await getSettings(organizationId);
  if (!settings?.recoveryFingerprint) {
    throw new ORPCError("BAD_REQUEST", {
      message: "A firewall backup can only be sealed to your recovery key, because the firewall’s own key is inside it. Set a recovery key first.",
    });
  }
  const started = await startFirewallBackup({ organizationId, trigger: "manual", requestedByUserId: actor.userId, now });
  if (!started) throw new ORPCError("BAD_REQUEST", { message: "Your firewall can’t take a backup right now." });
  return started;
}

// ---- putting one back ----

/**
 * Propose a restore. The wrap that goes to the firewall is either the stored one for its current key,
 * or one the owner's browser just rewrapped from their recovery key — and the second is the only way
 * a backup taken before a firewall rebuild can be restored at all.
 */
export async function runRestoreBackup(
  organizationId: string,
  actor: Actor,
  input: { backupId: string; archiveKind: BoxArchiveKind; vmId?: string; rewrapped?: string; recoverySigningPublicKey?: string },
): Promise<{ changeId: string }> {
  requireManage(actor);
  await rememberSigningKey(organizationId, input.recoverySigningPublicKey);
  return proposeRestore({ organizationId, requestedByUserId: actor.userId, ...input });
}

/**
 * Write down the signing half of a recovery key an owner has just pasted, if we do not have it.
 *
 * Both halves come from the one secret, so a key made before the offline path existed already HAS
 * a signing half — the console simply never computed it. Every path that takes a pasted key hands
 * it over, which means an owner gets the command line working by doing something they were going
 * to do anyway, rather than by replacing a perfectly good recovery key.
 *
 * Only ever filled in, never changed: replacing a recovery key goes through
 * `backup.recovery.propose`, which a person confirms.
 */
async function rememberSigningKey(organizationId: string, recoverySigningPublicKey: string | undefined): Promise<void> {
  if (!recoverySigningPublicKey) return;
  const settings = await getSettings(organizationId);
  if (!settings || settings.recoverySigningPublicKey === recoverySigningPublicKey) return;
  if (settings.recoverySigningPublicKey) return;
  await db.update(orgBackupSettings).set({ recoverySigningPublicKey }).where(eq(orgBackupSettings.organizationId, organizationId));
}

/**
 * The restore itself, with no permission check: `runRestoreBackup` is the console's door and checks
 * first, and `reconcileRestoreFromBackup` is the create-from-a-backup sweep, which has no actor at
 * all. Keeping one body means the sweep cannot drift from what the button does.
 */
async function proposeRestore(input: {
  organizationId: string;
  backupId: string;
  archiveKind: BoxArchiveKind;
  vmId?: string;
  rewrapped?: string;
  requestedByUserId?: string | null;
}): Promise<{ changeId: string }> {
  const organizationId = input.organizationId;
  const actor = { userId: input.requestedByUserId ?? null };
  const now = new Date();
  const store = requireBackupStore();
  const row = await db.query.backup.findFirst({
    where: and(eq(backup.id, input.backupId), eq(backup.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That backup is gone." });
  if (row.status !== "complete") throw new ORPCError("BAD_REQUEST", { message: "That backup didn’t finish, so there is nothing to restore." });
  const archive = archiveOf(row, input.archiveKind);
  if (!archive) throw new ORPCError("BAD_REQUEST", { message: `That backup has no ${input.archiveKind} archive.` });

  const targetVmId = input.vmId ?? row.vmId;
  if (!targetVmId) throw new ORPCError("BAD_REQUEST", { message: "Say which agent to restore this onto: the one it came from is gone." });
  const agent = await requireAgent(organizationId, targetVmId);
  // A brain's archive goes onto a brain, an agent's onto an agent.
  if (!archiveKindsFor(agent.role).includes(input.archiveKind)) {
    throw new ORPCError("BAD_REQUEST", { message: agent.role === "gbrain" ? "Only a brain’s backup can be restored onto the brain." : "A brain’s backup can’t be restored onto an agent." });
  }
  if (await openChange(organizationId, { kind: "restore", vmId: agent.id }, now)) {
    throw new ORPCError("CONFLICT", { message: "This agent already has a restore in progress. Finish or cancel it first." });
  }
  const box = await requireFirewall(organizationId, now);
  const settings = await getSettings(organizationId);

  const wrapped = await wrapToUse(row.id, settings?.firewallFingerprint ?? null, input.rewrapped, settings?.firewallPublicKey ?? null, organizationId);
  const downloadUrl = await store.getUrl(archive.objectKey);

  const id = cuid();
  await db.insert(backupChange).values({
    id,
    organizationId,
    kind: "restore",
    vmId: agent.id,
    backupId: row.id,
    archiveKind: input.archiveKind,
    // Provisional. The firewall writes the summary the person actually reads and it replaces this.
    summary:
      input.archiveKind === "gbrain"
        ? "Replace everything in your organization’s brain with a backup"
        : `Replace ${agentLabel(agent)}'s ${input.archiveKind === "workspace" ? "files" : "settings"} with a backup`,
    status: "queued",
    requestedByUserId: actor.userId,
    createdAt: now,
  });
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "backup.restore.propose",
    payload: {
      changeId: id,
      backupId: row.id,
      agent: { vmId: agent.id, name: agentLabel(agent), hostname: agentHostname(agent) },
      kind: input.archiveKind,
      header: archive.header,
      manifestHash: archive.manifestHash,
      downloadUrl,
      wrapped,
      takenAt: row.startedAt.toISOString(),
      // The box it was taken on: the archive is sealed to it, and a deleted box's backup going onto
      // a new one (a brain's final backup, an agent started from a backup) needs it to open.
      sourceVmId: row.sourceVmId ?? row.vmId ?? agent.id,
    },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(backupChange).set({ commandId: command.id }).where(eq(backupChange.id, id));
  await emit({
    type: "backup.restore.proposed",
    organizationId,
    actorUserId: actor.userId,
    payload: { changeId: id, backupId: row.id, vmId: agent.id, archiveKind: input.archiveKind, rewrapped: !!input.rewrapped },
  });
  return { changeId: id };
}

/**
 * Which sealed data key to hand the firewall. A rewrap from the browser is stored as a new `firewall`
 * wrap first, so a second restore of the same backup does not need the recovery key again.
 *
 * A rewrap is only accepted when one is actually needed. Otherwise a compromised control plane could
 * ask an owner to "re-enter their recovery key" on a backup that did not need it, and get a data key
 * sealed to a public key of its own choosing — the fingerprint the console shows is the owner's check,
 * and this is the server's.
 */
async function wrapToUse(
  backupId: string,
  firewallFingerprint: string | null,
  rewrapped: string | undefined,
  firewallPublicKey: string | null,
  organizationId: string,
): Promise<string> {
  const wraps = await db.query.backupKeyWrap.findMany({ where: eq(backupKeyWrap.backupId, backupId) });
  const usable = firewallFingerprint ? wraps.find((w) => w.recipient === "firewall" && w.fingerprint === firewallFingerprint) : undefined;
  if (usable) {
    if (rewrapped) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Your firewall can already open this backup, so it doesn’t need your recovery key. Try the restore again without it.",
      });
    }
    return usable.wrapped;
  }
  if (!rewrapped) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Your firewall can’t open this backup: it was taken before the firewall was rebuilt. Paste your recovery key to restore it.",
    });
  }
  if (!firewallFingerprint || !firewallPublicKey) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported a backup key yet, so there is nothing to rewrap to." });
  }
  await db
    .insert(backupKeyWrap)
    .values({ id: cuid(), backupId, recipient: "firewall", fingerprint: firewallFingerprint, wrapped: rewrapped })
    .onConflictDoNothing();
  await emit({ type: "backup.rewrapped", organizationId, payload: { backupId, fingerprint: firewallFingerprint } });
  return rewrapped;
}

export async function runConfirmBackupChange(organizationId: string, actor: Actor, changeId: string, code: string): Promise<{ ok: true }> {
  requireManage(actor);
  const now = new Date();
  const row = await db.query.backupChange.findFirst({
    where: and(eq(backupChange.id, changeId), eq(backupChange.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  const live = await expireIfDue(row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That change isn’t waiting for a code." });
  const box = await requireFirewall(organizationId, now);
  const action =
    live.kind === "restore" ? "backup.restore.confirm" : live.kind === "firewall_restore" ? "backup.firewall-restore.confirm" : "backup.recovery.confirm";

  // The firewall is the one checking the code; a second confirm would just burn an attempt.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === action && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action,
    payload: { changeId, ...(live.vmId ? { vmId: live.vmId } : {}) },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelBackupChange(organizationId: string, actor: Actor, changeId: string): Promise<{ ok: true }> {
  requireManage(actor);
  const now = new Date();
  const row = await db.query.backupChange.findFirst({
    where: and(eq(backupChange.id, changeId), eq(backupChange.organizationId, organizationId)),
  });
  if (!row) return { ok: true };
  if (OPEN_STATUSES.includes(row.status)) {
    await db.update(backupChange).set({ status: "cancelled" }).where(eq(backupChange.id, changeId));
    const box = await findOrgMitmBox(organizationId);
    if (box) {
      // Best effort: the firewall drops its pending code, but the change is cancelled either way.
      await queueFirewallCommand({
        organizationId,
        mitmVmId: box.id,
        action: row.kind === "restore" ? "backup.restore.cancel" : row.kind === "firewall_restore" ? "backup.firewall-restore.cancel" : "backup.recovery.cancel",
        payload: { changeId, ...(row.vmId ? { vmId: row.vmId } : {}) },
        requestedByUserId: actor.userId,
        now,
      }).catch(() => undefined);
    }
  }
  return { ok: true };
}

/**
 * Where the browser goes to download an archive, and what the file will be called.
 *
 * It is a route of ours rather than a presigned URL straight to the store, and that is the whole
 * change: the object in the store is the sealed stream on its own, and everything needed to open
 * it — the header, the manifest hash, the wraps — lives in the rows above. A file that carries
 * only the stream is a file nobody can open without asking us, which makes the promise ("keep your
 * own copy; nothing about it depends on us afterwards") not quite true.
 *
 * So `/api/backups/<id>/<kind>` puts a small JSON prelude in front of the same bytes as they
 * stream past (`downloadArchive`). The S3 objects are untouched.
 */
export async function runDownloadUrl(organizationId: string, actor: Actor, backupId: string, archiveKind: string): Promise<{ url: string; filename: string; bytes: number }> {
  requireManage(actor);
  requireBackupStore();
  const row = await db.query.backup.findFirst({ where: and(eq(backup.id, backupId), eq(backup.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That backup is gone." });
  const archive = archiveOf(row, archiveKind);
  if (!archive) throw new ORPCError("NOT_FOUND", { message: "That archive isn’t part of this backup." });
  return {
    url: `/api/backups/${encodeURIComponent(backupId)}/${encodeURIComponent(archiveKind)}`,
    filename: archiveFilename(row, archiveKind),
    // The prelude adds a few hundred bytes; this is the size of the ciphertext, which is what the
    // console shows next to the button and what the e2e checks the stream against.
    bytes: archive.cipherBytes,
  };
}

function archiveFilename(row: BackupRow, archiveKind: string, extension = ARCHIVE_FILE_EXTENSION): string {
  return `${row.vmName.replace(/[^\w.-]+/g, "-")}-${row.startedAt.toISOString().slice(0, 10)}-${archiveKind}${extension}`;
}

/**
 * The key material of one archive, as the archive file's prelude carries it. Everything here is
 * public by construction — a wrap is useless without a private half, and the header is a nonce —
 * which is what makes it safe to hand out as a file.
 */
async function preludeFor(row: BackupRow, archive: BackupArchive): Promise<ArchivePrelude> {
  const wraps = await db.query.backupKeyWrap.findMany({ where: eq(backupKeyWrap.backupId, row.id) });
  return {
    version: 1,
    envelope: 1,
    kind: archive.kind,
    backupId: row.id,
    orgId: row.organizationId,
    // The box the archive was SEALED on, which is what the envelope binds every chunk to. The `vm`
    // row may be long gone; `sourceVmId` is the only record of it.
    sourceBoxId: row.sourceVmId ?? row.vmId ?? "",
    agentName: row.vmName,
    takenAt: row.startedAt.toISOString(),
    header: archive.header,
    manifestHash: archive.manifestHash,
    wraps: wraps.map((w) => ({ recipient: w.recipient, fingerprint: w.fingerprint, wrapped: w.wrapped })),
    plainBytes: archive.plainBytes,
    cipherBytes: archive.cipherBytes,
    entries: archive.entries,
  };
}

/**
 * Serve one archive as a self-contained file: the prelude, then the object's bytes exactly as the
 * store holds them.
 *
 * The bytes go through us now, where a presigned URL used to send the browser straight to the
 * store. That is the cost of the file being openable on its own, and it is a proxy and nothing
 * more: nothing is buffered, nothing is decrypted, and there is no key here to decrypt it with.
 *
 * `onlyKeyMaterial` answers the other half of the problem — an archive downloaded before this
 * existed, which is a bare stream. The console offers its key material as a small JSON file, and
 * `recover --header-file` takes it.
 */
export async function downloadArchive(
  organizationId: string,
  actor: Actor,
  backupId: string,
  archiveKind: string,
  opts: { onlyKeyMaterial?: boolean } = {},
): Promise<Response> {
  requireManage(actor);
  const store = requireBackupStore();
  const row = await db.query.backup.findFirst({ where: and(eq(backup.id, backupId), eq(backup.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That backup is gone." });
  const archive = archiveOf(row, archiveKind);
  if (!archive) throw new ORPCError("NOT_FOUND", { message: "That archive isn’t part of this backup." });
  const prelude = await preludeFor(row, archive);

  if (opts.onlyKeyMaterial) {
    await emit({ type: "backup.key-material.downloaded", organizationId, actorUserId: actor.userId, payload: { backupId, archiveKind } });
    return new Response(`${JSON.stringify(prelude, null, 2)}\n`, {
      headers: {
        "content-type": "application/json",
        "content-disposition": `attachment; filename="${archiveFilename(row, archiveKind, "-key-material.json")}"`,
        "cache-control": "no-store",
      },
    });
  }

  const head = encodeArchivePrelude(prelude);
  const upstream = await fetch(await store.getUrl(archive.objectKey, 300));
  if (!upstream.ok || !upstream.body) {
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "The backup store would not serve that archive. Try again in a moment." });
  }
  await emit({ type: "backup.downloaded", organizationId, actorUserId: actor.userId, payload: { backupId, archiveKind } });

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(head);
    },
    async pull(controller) {
      // One reader for the whole upstream body, held in the closure below.
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      void reader.cancel(reason);
    },
  });
  const reader = upstream.body.getReader();

  return new Response(body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${archiveFilename(row, archiveKind)}"`,
      "content-length": String(head.length + archive.cipherBytes),
      "cache-control": "no-store",
    },
  });
}

// ---- the firewall reporting back ----

/**
 * Settle a `backup.*` command result. Called from the heartbeat for the command rows, and from
 * `onBackupReport` for the out-of-band reports the firewall pushes when an archive is finally sealed.
 */
export async function onBackupCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = (row.result ?? {}) as { ok?: boolean; status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  if (row.action === "backup.run" || row.action === "backup.firewall-run") {
    await onRunAccepted(box, row, result, data);
    return;
  }
  // `backup.firewall-restore` has no dot after it, so it must be named before the two prefixes
  // below — and `backup.firewall-run` must not be caught by it, hence the exact list.
  if (row.action === "backup.firewall-restore" || row.action.startsWith("backup.firewall-restore.")) {
    await onChangeResult(box, row, result, data);
    return;
  }
  // Not a change: nobody proposed it and there is no code round trip. Its outcome is the next
  // beat, which reports the recovery key the box now holds. A refusal is worth a log line and
  // nothing more — the box refuses when it already has a key, which is the case this must not
  // overwrite.
  if (row.action === "backup.recovery.rebind") {
    if (!result.ok) console.warn("[backups] a rebuilt firewall would not take the organization's recovery key", { organizationId: box.organizationId, status: result.status, message: result.message });
    return;
  }
  if (row.action.startsWith("backup.restore.") || row.action.startsWith("backup.recovery.")) {
    await onChangeResult(box, row, result, data);
  }
}

/**
 * The firewall took the job. The wraps come back on THIS result rather than with the archives,
 * because they are the half the firewall is responsible for and are worth keeping even if the upload
 * then fails — an owner can retry an upload; nobody can recreate a data key.
 */
async function onRunAccepted(
  box: VmRow,
  row: FirewallCommandRow,
  result: { ok?: boolean; status?: string; message?: string },
  data: Record<string, unknown>,
): Promise<void> {
  const backupId = typeof row.payload.backupId === "string" ? row.payload.backupId : null;
  if (!backupId) return;
  const target = await db.query.backup.findFirst({ where: eq(backup.id, backupId) });
  if (!target || target.organizationId !== box.organizationId) return;
  await storeWraps(backupId, data.wraps);
  if (result.ok && result.status === "running") {
    if (target.status === "pending") await db.update(backup).set({ status: "running" }).where(eq(backup.id, backupId));
    return;
  }
  if (!result.ok) await failBackup(backupId, result.message || "Your firewall couldn’t take this backup.");
}

async function storeWraps(backupId: string, raw: unknown): Promise<void> {
  if (!Array.isArray(raw)) return;
  for (const w of raw as Array<Record<string, unknown>>) {
    const recipient = w.recipient === "recovery" ? "recovery" : w.recipient === "firewall" ? "firewall" : null;
    if (!recipient || typeof w.wrapped !== "string" || typeof w.fingerprint !== "string") continue;
    await db
      .insert(backupKeyWrap)
      .values({ id: cuid(), backupId, recipient, fingerprint: w.fingerprint, wrapped: w.wrapped })
      .onConflictDoNothing();
  }
}

async function failBackup(backupId: string, error: string): Promise<void> {
  const row = await db.query.backup.findFirst({ where: eq(backup.id, backupId) });
  if (!row || row.status === "complete" || row.status === "expired") return;
  await db.update(backup).set({ status: "failed", error: error.slice(0, 500), finishedAt: new Date() }).where(eq(backup.id, backupId));
  await emit({ type: "backup.failed", organizationId: row.organizationId, payload: { backupId, vmId: row.vmId, error: error.slice(0, 200) } });
}

/**
 * `backup.done:<backupId>` — the archives are sealed and in the store (or they are not). The
 * firewall reports this on its own initiative, under a synthetic command id, because sealing takes
 * longer than the two minutes after which a command is called stale.
 */
export async function onBackupRunReport(box: VmRow, input: { command_id: string; ok: boolean; status: string; message?: string; data?: Record<string, unknown> }): Promise<void> {
  const backupId = input.command_id.slice("backup.done:".length);
  if (!backupId) return;
  const row = await db.query.backup.findFirst({ where: eq(backup.id, backupId) });
  if (!row || row.organizationId !== box.organizationId) return;
  if (row.status === "complete" || row.status === "expired") return;
  if (!input.ok) {
    await failBackup(backupId, input.message || "The backup didn’t finish.");
    return;
  }
  const data = input.data ?? {};
  await storeWraps(backupId, data.wraps);
  const archives: BackupArchive[] = [];
  for (const a of Array.isArray(data.archives) ? (data.archives as Array<Record<string, unknown>>) : []) {
    const kind = a.kind === "workspace" || a.kind === "state" || a.kind === "firewall" || a.kind === "gbrain" ? a.kind : null;
    if (!kind || typeof a.header !== "string" || typeof a.manifestHash !== "string") continue;
    archives.push({
      kind,
      objectKey: objectKeyFor({ organizationId: row.organizationId, backupId, archiveKind: kind }),
      header: a.header,
      manifestHash: a.manifestHash,
      plainBytes: Number(a.plainBytes ?? 0),
      cipherBytes: Number(a.cipherBytes ?? 0),
      entries: Number(a.entries ?? 0),
      excludedBytes: Number(a.excludedBytes ?? 0),
      ...(kind === "firewall" && typeof a.firewallFingerprint === "string" ? { firewallFingerprint: a.firewallFingerprint } : {}),
    });
  }
  if (archives.length === 0) {
    await failBackup(backupId, "The backup reported no archives.");
    return;
  }
  const now = new Date();
  await db
    .update(backup)
    .set({
      status: "complete",
      archives,
      plainBytes: archives.reduce((n, a) => n + a.plainBytes, 0),
      cipherBytes: archives.reduce((n, a) => n + a.cipherBytes, 0),
      error: null,
      finishedAt: now,
    })
    .where(eq(backup.id, backupId));
  // Only a SCHEDULED backup marks the organisation as done for the day. `lastRunAt` is what
  // `runScheduledBackups` checks to stop an Inngest retry double-running, so stamping it for every
  // backup meant one "Back up now" at six in the evening — or one pre-update backup — silently
  // cancelled that night's run for every agent in the organisation.
  if (row.trigger === "scheduled") {
    await db.update(orgBackupSettings).set({ lastRunAt: now }).where(eq(orgBackupSettings.organizationId, row.organizationId));
  }
  await emit({
    type: "backup.completed",
    organizationId: row.organizationId,
    payload: { backupId, vmId: row.vmId, kind: row.kind, archives: archives.map((a) => a.kind), cipherBytes: archives.reduce((n, a) => n + a.cipherBytes, 0) },
  });
  // A new backup may have pushed an older one out of the retention grid.
  await applyRetention(row.organizationId, now).catch((error) => console.error("[backups] retention after a run failed", { backupId, error }));
}

/** `backup.restored:<changeId>` — the restore itself finished, minutes after the code was accepted. */
export async function onBackupRestoreReport(
  box: VmRow,
  input: { command_id: string; ok: boolean; status: string; message?: string; data?: Record<string, unknown> },
): Promise<void> {
  const changeId = input.command_id.slice("backup.restored:".length);
  if (!changeId) return;
  const row = await db.query.backupChange.findFirst({ where: eq(backupChange.id, changeId) });
  if (!row || row.organizationId !== box.organizationId) return;
  const now = new Date();
  if (input.ok) {
    // Written even if the change was cancelled meanwhile: a cancel that lost the race to the firewall
    // did not stop anything, and a row saying "cancelled" over an agent whose files WERE replaced is
    // the one outcome nobody could act on.
    await db.update(backupChange).set({ status: "applied", error: null, finishedAt: now }).where(eq(backupChange.id, changeId));
    await emit({
      type: "backup.restored",
      organizationId: row.organizationId,
      actorUserId: row.requestedByUserId,
      payload: { changeId, backupId: row.backupId, vmId: row.vmId, archiveKind: row.archiveKind, restarted: input.data?.restarted === true },
    });
    return;
  }
  // The restore failed on the box, which leaves the old content in place (see `backup.ts` there).
  // The change is `failed` even though its code was accepted: what someone needs to know is that
  // their agent was NOT changed.
  await db
    .update(backupChange)
    .set({ status: "failed", error: (input.message || "The restore didn’t finish.").slice(0, 500), finishedAt: now })
    .where(eq(backupChange.id, changeId));
  await emit({
    type: "backup.restore.failed",
    organizationId: row.organizationId,
    actorUserId: row.requestedByUserId,
    payload: { changeId, backupId: row.backupId, vmId: row.vmId, error: (input.message ?? "").slice(0, 200) },
  });
}

/** The code round trip for a restore or a recovery-key change. Mirrors `onUpdateCommandResult`. */
async function onChangeResult(
  box: VmRow,
  row: FirewallCommandRow,
  result: { ok?: boolean; status?: string; message?: string },
  data: Record<string, unknown>,
): Promise<void> {
  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const change = await db.query.backupChange.findFirst({ where: eq(backupChange.id, changeId) });
  if (!change || change.organizationId !== box.organizationId) return;
  // A restore result must not settle a recovery-key change, or the reverse.
  const expected = row.action.startsWith("backup.firewall-restore") ? "firewall_restore" : row.action.startsWith("backup.restore.") ? "restore" : "recovery_key";
  if (change.kind !== expected) return;
  if (!OPEN_STATUSES.includes(change.status)) return; // cancelled meanwhile

  const summary = typeof data.summary === "string" && data.summary ? data.summary : change.summary;
  const set: Partial<typeof backupChange.$inferInsert> = { summary };
  let outcome: "applied" | "failed" | "expired" | "cancelled" | null = null;

  switch (result.status) {
    case "applied":
      // For a restore this means "confirmed and started": the box's own outcome arrives later, on
      // `backup.restored:` (or `backup.firewall-restored:`). Leaving it `queued` would let a second
      // restore be proposed meanwhile.
      set.status = "applied";
      set.tofu = data.tofu === true;
      set.sentVia = typeof data.sentVia === "string" ? data.sentVia : change.sentVia;
      set.error = null;
      outcome = "applied";
      break;
    case "awaiting_code":
      set.status = "awaiting_code";
      set.sentVia = typeof data.sentVia === "string" ? data.sentVia : null;
      set.expiresAt = typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null;
      set.attemptsLeft = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
      break;
    case "invalid_code": {
      const left = typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
      set.attemptsLeft = left;
      if (left <= 0) {
        set.status = "failed";
        set.error = "Too many wrong codes. Start again.";
        outcome = "failed";
      }
      break;
    }
    case "expired":
      set.status = "expired";
      set.error = "The code expired";
      outcome = "expired";
      break;
    case "cancelled":
      set.status = "cancelled";
      outcome = "cancelled";
      break;
    default:
      set.status = "failed";
      set.error = result.message || "Your firewall couldn’t make this change";
      outcome = "failed";
  }
  await db.update(backupChange).set(set).where(eq(backupChange.id, change.id));

  // A confirmed recovery key is what turns backups on. The firewall is the authority on it, so the
  // fingerprint it reports is what is stored, not what the console asked for.
  //
  // The key comes off the CHANGE, not off `row.payload`: the two commands of one change carry
  // different payloads. `backup.recovery.propose` names the key, `backup.recovery.confirm` carries
  // only the code — so reading the payload worked for a trust-on-first-use organisation and silently
  // did nothing for every organisation that actually types a code.
  if (change.kind === "recovery_key" && set.status === "applied") {
    const publicKey = change.recoveryPublicKey ?? (typeof row.payload.publicKey === "string" ? row.payload.publicKey : null);
    const fingerprint = typeof data.fingerprint === "string" ? data.fingerprint : null;
    if (publicKey && fingerprint) {
      // The key being replaced is kept, public half only: a box still sealed to it names it by a
      // tag the owner has never seen, and this is how the page says which key that was.
      const before = await getSettings(box.organizationId);
      const replacedAt = new Date();
      let past: PastRecoveryKey | null = null;
      try {
        const tag = before?.recoveryPublicKey ? await recoveryKeyTag(before.recoveryPublicKey) : null;
        past = pastKeyEntry({ publicKey: before?.recoveryPublicKey ?? null, fingerprint: before?.recoveryFingerprint ?? null, setAt: before?.recoverySetAt ?? null }, { publicKey }, tag, replacedAt);
      } catch {
        // A key on record that does not decode has no tag a box could name: nothing to keep.
      }
      await db
        .update(orgBackupSettings)
        .set({
          enabled: true,
          recoveryPublicKey: publicKey,
          recoveryFingerprint: fingerprint,
          recoveryTofu: data.tofu === true,
          recoverySetAt: replacedAt,
          ...(past ? { recoveryKeyHistory: [...(before?.recoveryKeyHistory ?? []), past].slice(-MAX_PAST_KEYS) } : {}),
          ...(typeof data.firewallPublicKey === "string" ? { firewallPublicKey: data.firewallPublicKey } : {}),
          ...(typeof data.firewallFingerprint === "string" ? { firewallFingerprint: data.firewallFingerprint } : {}),
        })
        .where(eq(orgBackupSettings.organizationId, box.organizationId));
      // A replacement the firewall took without a code moves no disk. Said once, on Activity.
      if (past && data.tofu === true) {
        await emit({ type: "disk.reseal_skipped", organizationId: box.organizationId, actorUserId: change.requestedByUserId, payload: { changeId: change.id, fingerprint } });
      }
    }
  }

  if (outcome !== "applied" && outcome !== "failed") return;
  await emit({
    type: `backup.${change.kind === "restore" ? "restore" : change.kind === "firewall_restore" ? "firewall-restore" : "recovery_key"}.${outcome === "applied" ? "confirmed" : "failed"}`,
    organizationId: box.organizationId,
    actorUserId: change.requestedByUserId,
    payload: { changeId: change.id, vmId: change.vmId, summary, sentVia: set.sentVia ?? change.sentVia, tofu: set.tofu ?? false, error: set.error ?? null },
  });
}

// ---- starting an agent from a backup ----

/**
 * "Start from a backup" in the new-agent flow: the choice is written onto the new agent's config at
 * creation, and this sweep carries it out once the box is running. It cannot happen at creation
 * time — the box does not exist yet — and it cannot be one step, because a restore is proposed per
 * archive and the firewall holds one pending restore per box. So: propose the next archive, wait for
 * it to apply, propose the next, then clear the flag.
 *
 * Runs on the firewall heartbeat, next to `reconcileAgentBindings`, for the same reason: that beat is
 * the only moment at which the firewall is known to be reachable.
 *
 * A backup the firewall cannot open is left alone with a note on it. Nothing here can paste a
 * recovery key, and it must not silently give up either.
 */
/**
 * How long an accepted restore may go without its box reporting back before the create-from-a-backup
 * sweep stops waiting for it. Comfortably past `BACKUP_TIMEOUT_MS` on the firewall's agent client, so
 * it only ever fires for a box that really has stopped answering.
 */
const RESTORE_STALL_MS = 90 * 60_000;

export async function reconcileRestoreFromBackup(box: VmRow, now = new Date()): Promise<void> {
  const settings = await getSettings(box.organizationId);
  if (!settings?.enabled || !backupStore()) return;
  const agents = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, box.organizationId), eq(vm.role, "openclaw"), eq(vm.status, "running")),
    with: { config: { columns: { id: true, metadata: true } } },
  });
  for (const agent of agents) {
    const meta = (agent.config?.metadata ?? null) as AgentMetadata | null;
    const restore = meta?.restoreFrom;
    if (!restore?.backupId || !agent.config) continue;
    const pending = (restore.pending ?? []).filter((k): k is AgentArchiveKind => k === "workspace" || k === "state");
    if (pending.length === 0) {
      await clearRestoreFrom(agent.config.id, meta!);
      continue;
    }
    // One at a time, and never while one is in flight (or was proposed and is waiting for a code).
    if (await openChange(box.organizationId, { kind: "restore", vmId: agent.id }, now)) continue;
    const next = pending[0]!;
    // Did the previous step land? The sweep keeps no state of its own; the change table has it. The
    // `startedAt` and `backupId` clauses are what make that safe: without them a restore this agent
    // did LAST WEEK, of the same archive, would read as this step already done — and the whole
    // create-from-a-backup flow would quietly restore nothing.
    const last = await db.query.backupChange.findFirst({
      where: and(
        eq(backupChange.vmId, agent.id),
        eq(backupChange.kind, "restore"),
        eq(backupChange.archiveKind, next),
        eq(backupChange.backupId, restore.backupId),
        gte(backupChange.createdAt, new Date(restore.startedAt ?? 0)),
      ),
      orderBy: [desc(backupChange.createdAt)],
    });
    if (last?.status === "applied") {
      // `applied` means the firewall ACCEPTED it and the box started; the box's own outcome arrives
      // minutes later on `backup.restored:` and is what sets `finishedAt`. Advancing on `applied`
      // alone proposed the second archive while the first was still unpacking — the box refuses
      // concurrent work, so the step failed and a new agent got its settings but never its files.
      if (last.finishedAt) {
        await setRestoreFrom(agent.config.id, { ...restore, pending: pending.slice(1) });
        continue;
      }
      // Still running. Wait — unless it has been running far longer than any restore takes, in which
      // case the box died mid-way and nothing will ever report; say so rather than wedge for ever.
      const startedAt = (last.updatedAt ?? last.createdAt).getTime();
      if (now.getTime() - startedAt < RESTORE_STALL_MS) continue;
      await setRestoreFrom(agent.config.id, {
        ...restore,
        pending: [],
        error: "A restore onto this agent started and never reported back. Restore the rest from its Backups tab.",
      });
      continue;
    }
    if (last?.status === "failed" || last?.status === "expired" || last?.status === "cancelled") {
      // Stop rather than retry forever: something needs a person, and the Backups tab now shows why.
      await setRestoreFrom(agent.config.id, { ...restore, pending: [], error: last.error ?? "The restore didn’t go through." });
      continue;
    }
    try {
      await proposeRestore({
        organizationId: box.organizationId,
        backupId: restore.backupId,
        archiveKind: next,
        vmId: agent.id,
        requestedByUserId: restore.requestedByUserId ?? null,
      });
    } catch (error) {
      const message = (error as Error).message || "Couldn’t start the restore. Try again.";
      await setRestoreFrom(agent.config.id, { ...restore, pending: [], error: message.slice(0, 300) });
      console.error("[backups] create-from-backup restore could not start", { vmId: agent.id, error: message });
    }
  }
}

/** The slice of `vm_config.metadata` this module owns. Everything else is left untouched. */
type AgentMetadata = Record<string, unknown> & {
  restoreFrom?: {
    backupId: string;
    pending?: string[];
    /** ISO. Bounds the "has this step already run" lookup to changes made for THIS flow. */
    startedAt?: string;
    requestedByUserId?: string | null;
    error?: string;
  };
};

// Both write only the `restoreFrom` key, in the database. The sweep reads the config early and
// writes later; a whole-object write would undo what something else stored in between (the
// agent's template report arrives in the same minutes).
async function setRestoreFrom(configId: string, restoreFrom: AgentMetadata["restoreFrom"]): Promise<void> {
  await db
    .update(vmConfig)
    .set({ metadata: sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) || jsonb_build_object('restoreFrom', ${JSON.stringify(restoreFrom ?? null)}::jsonb)` })
    .where(eq(vmConfig.id, configId));
}

async function clearRestoreFrom(configId: string, meta: AgentMetadata): Promise<void> {
  // Keep the error if there is one: it is the only place the Backups tab can read "this did not work".
  const kept = meta.restoreFrom?.error ? { backupId: meta.restoreFrom.backupId, pending: [], startedAt: meta.restoreFrom.startedAt, error: meta.restoreFrom.error } : null;
  await db
    .update(vmConfig)
    .set({
      metadata: kept
        ? sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) || jsonb_build_object('restoreFrom', ${JSON.stringify(kept)}::jsonb)`
        : sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) - 'restoreFrom'`,
    })
    .where(eq(vmConfig.id, configId));
}

/**
 * Record, at creation, that a new agent should be filled from a backup. Both archives, in this order:
 * the settings first so the agent comes up configured, then the files.
 */
export async function markRestoreFromBackup(input: { organizationId: string; vmId: string; backupId: string; requestedByUserId?: string | null }): Promise<void> {
  const row = await db.query.backup.findFirst({
    where: and(eq(backup.id, input.backupId), eq(backup.organizationId, input.organizationId), eq(backup.status, "complete")),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That backup is gone, or it never finished." });
  const kinds = row.archives.map((a) => a.kind).filter((k): k is AgentArchiveKind => k === "workspace" || k === "state");
  if (kinds.length === 0) throw new ORPCError("BAD_REQUEST", { message: "That backup has nothing an agent can be started from." });
  const config = await db.query.vmConfig.findFirst({ where: eq(vmConfig.vmId, input.vmId), columns: { id: true, metadata: true } });
  if (!config) return;
  const ordered: AgentArchiveKind[] = ["state", "workspace"].filter((k) => kinds.includes(k as AgentArchiveKind)) as AgentArchiveKind[];
  await setRestoreFrom(config.id, {
    backupId: row.id,
    pending: ordered,
    startedAt: new Date().toISOString(),
    requestedByUserId: input.requestedByUserId ?? null,
  });
}

// ---- putting the firewall back from its own backup ----

/**
 * Restoring the firewall itself (`docs/features/backups.md` → "Putting your firewall back").
 *
 * The case: an organisation's last agent was destroyed, its firewall went with it, a new agent
 * brought a new firewall up, and the owner wants the old one back — the same channel tokens, the
 * same model keys, the same certificate authority, the same box key. Every backup taken before the
 * rebuild then opens again with nobody present.
 *
 * It is the agents' rewrap, pointed at a different box. A firewall backup is sealed to the recovery
 * key alone (its own key is one of the files inside it), so there is never a stored wrap to reuse:
 * the owner pastes their recovery key, the browser unseals the data key and seals it to the CURRENT
 * firewall's public key, and only that wrap is sent. `rewrapForFirewall` and the `backup_key_wrap`
 * rows are the same ones an agent restore uses; nothing here is a second path.
 *
 * What makes it narrow enough to be safe is the precondition. It is offered only on a firewall that
 * is not the one that took the backup, is running and reachable, and has nothing bound to it yet —
 * a freshly rebuilt box. That last clause is doing real work: the swap replaces the box key, so
 * anything the rebuilt firewall was holding for an agent goes with it, and the honest answer to
 * "this would break a working agent" is to refuse rather than half-fix it afterwards.
 */

/**
 * How long after a firewall restore the reconcile keeps running. Long enough to cover the box
 * coming back, publishing its CA and having the agents' copies refreshed — and short enough that an
 * ordinary beat weeks later is doing none of it.
 */
const FIREWALL_RESTORE_RECONCILE_MS = 30 * 60_000;

/**
 * A firewall restore that is not finished with: waiting for a code, waiting to be picked up, or —
 * and this is the one `openChange` alone would miss — accepted by the box and taking the minutes a
 * download and a swap take. All three mean "do not propose another one".
 */
async function inFlightFirewallRestore(organizationId: string, now: Date): Promise<ChangeRow | null> {
  const open = await openChange(organizationId, { kind: "firewall_restore" }, now);
  if (open) return open;
  return (
    (await db.query.backupChange.findFirst({
      where: and(
        eq(backupChange.organizationId, organizationId),
        eq(backupChange.kind, "firewall_restore"),
        eq(backupChange.status, "applied"),
        isNull(backupChange.finishedAt),
        // Past this it is not "still going", it is a box that never came back — and refusing for
        // ever would leave an owner with no way to try again.
        gte(backupChange.createdAt, new Date(now.getTime() - FIREWALL_RESTORE_RECONCILE_MS)),
      ),
      orderBy: [desc(backupChange.createdAt)],
    })) ?? null
  );
}

function requireOwner(actor: Actor): void {
  if (actor.memberRole !== "owner") {
    throw new ORPCError("FORBIDDEN", { message: "Only an owner can put the firewall back." });
  }
}

/**
 * Anything an agent is using the CURRENT firewall for. A firewall restore throws its box key away,
 * so every one of these would stop working — which is why their existence is a refusal, not a
 * warning.
 */
async function agentBindingsOn(organizationId: string): Promise<number> {
  const [channels, models, integrations] = await Promise.all([
    db.query.channelConnection.findMany({
      where: and(eq(channelConnection.organizationId, organizationId), isNotNull(channelConnection.vmId), ne(channelConnection.state, "removed")),
      columns: { id: true },
    }),
    // The included AI tokens do not count: every new agent gets that binding on its own at ready,
    // so counting it would refuse the restore in the one case it exists for (last agent deleted,
    // a new one created, the firewall put back). The restore forgets and re-mints that key anyway
    // (`forgetIncludedAiKey`), and the sweep binds the agent again.
    db.query.agentLlmBinding.findMany({
      where: and(
        eq(agentLlmBinding.organizationId, organizationId),
        ne(agentLlmBinding.state, "removed"),
        // Raw table name and alias on purpose: inside `db.query`, a `${llmCredential.id}` reference
        // is rewritten to the outer table's alias and the subquery compares the binding with itself.
        sql`not exists (select 1 from llm_credential c where c.id = ${agentLlmBinding.credentialId} and c.provider = 'controlclaw_included')`,
      ),
      columns: { id: true },
    }),
    db.query.connectorAssignment.findMany({
      where: and(eq(connectorAssignment.organizationId, organizationId), ne(connectorAssignment.state, "removed")),
      columns: { id: true },
    }),
  ]);
  return channels.length + models.length + integrations.length;
}

/**
 * Whether this firewall can be put back from one of its own backups, and the sentence to show when
 * it cannot. Computed for the settings page and re-checked in `runRestoreFirewall`, because a page
 * rendered a minute ago is not a permission.
 */
export async function firewallRestoreView(organizationId: string, actor: Actor, now: Date): Promise<FirewallRestoreView> {
  const settings = await getSettings(organizationId);
  const box = await findOrgMitmBox(organizationId);
  const pendingRow = await inFlightFirewallRestore(organizationId, now);
  const pending = pendingRow ? changeView(pendingRow, now) : null;
  const fingerprint = settings?.firewallFingerprint ?? null;
  const rows = box
    ? await db.query.backup.findMany({
        where: and(eq(backup.organizationId, organizationId), eq(backup.kind, "firewall"), eq(backup.status, "complete")),
        orderBy: [desc(backup.startedAt)],
        limit: 10,
      })
    : [];
  /**
   * A backup this firewall took itself is not worth putting back onto it: the box already holds
   * that state. The question is "is the firewall I have now the one that took this", and the
   * FINGERPRINT is what answers it — a firewall rebuilt in place from the Firewall page keeps its
   * `vm` row and gets new keys, so the box id would say "same firewall" about a box that has lost
   * everything. The box id is the fallback for rows written before the fingerprint was recorded.
   */
  const restorable = rows.filter((r) => {
    const archive = archiveOf(r, "firewall");
    if (!archive) return false;
    if (archive.firewallFingerprint) return archive.firewallFingerprint !== fingerprint;
    return r.sourceVmId !== box?.id;
  });

  const reason = await (async (): Promise<string | null> => {
    if (actor.memberRole !== "owner") return "Only an owner can put the firewall back.";
    if (!backupStore()) return "Backups aren’t set up on this deployment yet.";
    if (!box) return "Your organization has no firewall yet. Create an agent first: it comes with one.";
    if (box.status !== "running") return "Your firewall isn’t running yet, so it can’t put itself back.";
    if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
      return "Your firewall hasn’t reported in recently. This goes through it, so it waits until it is back.";
    }
    if (!settings?.firewallPublicKey || !fingerprint) return "Your firewall hasn’t reported its backup key yet. Try again in a moment.";
    if (pending) return "A firewall restore is already in progress. Finish or cancel it first.";
    if (restorable.length === 0) return "There is no backup here from a different firewall, so there is nothing to put back.";
    if ((await agentBindingsOn(organizationId)) > 0) {
      return "This only works on a firewall nothing has been set up on yet. Putting one back replaces its keys, so the channels, models and integrations your agents use now would stop working. Take them off this firewall first.";
    }
    return null;
  })();

  return { can: reason === null, reason, fingerprint, restorableBackupIds: restorable.map((r) => r.id), pending };
}

/**
 * Propose the restore. The wrap the browser made is stored as a `firewall` row first, exactly as an
 * agent rewrap is: if the command is then lost, the owner does not have to find their recovery key
 * again.
 */
export async function runRestoreFirewall(
  organizationId: string,
  actor: Actor,
  input: { backupId: string; rewrapped: string; typed: string; recoverySigningPublicKey?: string },
): Promise<{ changeId: string }> {
  requireManage(actor);
  requireOwner(actor);
  await rememberSigningKey(organizationId, input.recoverySigningPublicKey);
  const now = new Date();
  const store = requireBackupStore();
  if (input.typed.trim().toLowerCase() !== FIREWALL_RESTORE_PHRASE) {
    throw new ORPCError("BAD_REQUEST", { message: `Type ${FIREWALL_RESTORE_PHRASE} to confirm.` });
  }
  const eligibility = await firewallRestoreView(organizationId, actor, now);
  if (!eligibility.can) throw new ORPCError("BAD_REQUEST", { message: eligibility.reason ?? "This firewall can’t be put back right now." });
  if (!eligibility.restorableBackupIds.includes(input.backupId)) {
    throw new ORPCError("BAD_REQUEST", { message: "That backup was taken by the firewall you have now, so there is nothing to put back from it." });
  }

  const row = (await db.query.backup.findFirst({ where: and(eq(backup.id, input.backupId), eq(backup.organizationId, organizationId)) }))!;
  const archive = archiveOf(row, "firewall")!;
  const box = (await findOrgMitmBox(organizationId))!;
  const fingerprint = eligibility.fingerprint!;

  // The same row an agent rewrap writes, for the same reason: the wrap is worth keeping whatever
  // happens next, and it is opaque to everyone without the firewall's private half.
  await db
    .insert(backupKeyWrap)
    .values({ id: cuid(), backupId: row.id, recipient: "firewall", fingerprint, wrapped: input.rewrapped })
    .onConflictDoNothing();

  const id = cuid();
  await db.insert(backupChange).values({
    id,
    organizationId,
    kind: "firewall_restore",
    vmId: box.id,
    backupId: row.id,
    // Provisional; the firewall rewrites it with the fingerprint it is actually replacing.
    summary: `Put your firewall back from its backup of ${row.startedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    status: "queued",
    // The key about to be replaced. It is how a later beat can tell the swap landed even when the
    // box's own report was lost in the restart the swap causes.
    firewallFingerprint: fingerprint,
    requestedByUserId: actor.userId,
    createdAt: now,
  });
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "backup.firewall-restore",
    payload: {
      changeId: id,
      backupId: row.id,
      // The box the archive was taken on. Its `vm` row is long gone, and `sourceVmId` is the only
      // record of it. It goes into the envelope's associated data on the box, so a wrong value
      // fails to decrypt rather than restoring the wrong thing.
      sourceBoxId: row.sourceVmId ?? row.vmId ?? "",
      header: archive.header,
      manifestHash: archive.manifestHash,
      downloadUrl: await store.getUrl(archive.objectKey),
      wrappedKey: input.rewrapped,
      takenAt: row.startedAt.toISOString(),
    },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(backupChange).set({ commandId: command.id }).where(eq(backupChange.id, id));
  await emit({
    type: "backup.firewall-restore.proposed",
    organizationId,
    actorUserId: actor.userId,
    payload: { changeId: id, backupId: row.id, vmId: box.id, replacingFingerprint: fingerprint, takenAt: row.startedAt.toISOString() },
  });
  await tellOwners(organizationId, actor, { backupTakenAt: row.startedAt, replacingFingerprint: fingerprint }).catch((error) =>
    console.error("[backups] the firewall-restore email did not go out", { organizationId, error }),
  );
  return { changeId: id };
}

/**
 * `backup.firewall-restored:<changeId>` — the swap landed on the box, minutes after the command was
 * accepted. It is deliberately NOT what settles the change: the box restarts as part of the swap,
 * so this report may never arrive, and the thing that always does is the box itself coming back
 * with its old backup key. Settling here as well would mean the reconcile ran against a firewall
 * that had not restarted yet, which is the one moment its answers are all stale.
 *
 * So this records what the box said — the restored fingerprint, the stores it moved aside — and
 * `reconcileFirewallRestore` finishes the change on the first beat after the restart.
 */
export async function onFirewallRestoreReport(
  box: VmRow,
  input: { command_id: string; ok: boolean; status: string; message?: string; data?: Record<string, unknown> },
): Promise<void> {
  const changeId = input.command_id.slice("backup.firewall-restored:".length);
  if (!changeId) return;
  const row = await db.query.backupChange.findFirst({ where: eq(backupChange.id, changeId) });
  if (!row || row.organizationId !== box.organizationId || row.kind !== "firewall_restore") return;
  if (row.finishedAt) return;
  const now = new Date();
  if (!input.ok) {
    // The box puts itself back as it was before it reports a failure (see `self-restore.ts`), so
    // what someone needs to know is that their firewall was NOT changed.
    await db
      .update(backupChange)
      .set({ status: "failed", error: (input.message || "Your firewall couldn’t put itself back.").slice(0, 500), finishedAt: now })
      .where(eq(backupChange.id, changeId));
    await emit({
      type: "backup.firewall-restore.failed",
      organizationId: row.organizationId,
      actorUserId: row.requestedByUserId,
      payload: { changeId, backupId: row.backupId, error: (input.message ?? "").slice(0, 200) },
    });
    return;
  }
  await emit({
    type: "backup.firewall-restore.swapped",
    organizationId: row.organizationId,
    actorUserId: row.requestedByUserId,
    payload: {
      changeId,
      backupId: row.backupId,
      restoredFingerprint: typeof input.data?.fingerprint === "string" ? input.data.fingerprint : null,
      quarantined: Array.isArray(input.data?.quarantined) ? input.data.quarantined : [],
    },
  });
}

/**
 * Finish the change. The `finishedAt IS NULL` clause is what makes it once-only: two beats in the
 * same second, or a beat racing a retried one, settle it exactly once — and the caller uses that to
 * decide whether the reconcile below has already been done.
 */
async function settleFirewallRestore(row: ChangeRow, fingerprint: string | null, now: Date): Promise<boolean> {
  const [updated] = await db
    .update(backupChange)
    .set({ status: "applied", error: null, finishedAt: now })
    .where(and(eq(backupChange.id, row.id), isNull(backupChange.finishedAt)))
    .returning({ id: backupChange.id });
  if (!updated) return false;
  await emit({
    type: "backup.firewall-restore.applied",
    organizationId: row.organizationId,
    actorUserId: row.requestedByUserId,
    payload: { changeId: row.id, backupId: row.backupId, replacedFingerprint: row.firewallFingerprint, restoredFingerprint: fingerprint },
  });
  return true;
}

/**
 * On every firewall beat: has an open firewall restore landed, and does anything need putting
 * straight afterwards?
 *
 * The box restarts as part of the swap, so the report it pushes may not survive. What always
 * survives is the box coming back with its OLD backup key — the fingerprint on the beat is no
 * longer the one the change recorded as "being replaced". That is the signal, and it is a fact the
 * console is already mirroring for other reasons.
 *
 * Everything the reconcile does is idempotent, because it runs again on the next beat.
 */
export async function reconcileFirewallRestore(box: VmRow, beat: FirewallHeartbeat, now = new Date()): Promise<void> {
  const reported = beat.backup?.fingerprint ?? null;
  if (!reported) return;
  // The newest restore of this firewall that the box ACCEPTED and has not reported on, recent
  // enough to be about this box rather than about history. An ordinary beat on an ordinary
  // firewall finds nothing here and does nothing at all.
  //
  // `applied` is load-bearing, not tidiness. The only signal below is "the backup key changed",
  // and a firewall regenerates its backup key whenever it is rebuilt — so a change still WAITING
  // FOR ITS CODE would otherwise be settled, and the console's rows rewritten, by a rebuild that
  // nobody confirmed. `applied` means the box took the command; only then does a new fingerprint
  // mean the swap.
  const row = await db.query.backupChange.findFirst({
    where: and(
      eq(backupChange.organizationId, box.organizationId),
      eq(backupChange.kind, "firewall_restore"),
      eq(backupChange.status, "applied"),
      isNull(backupChange.finishedAt),
      gte(backupChange.createdAt, new Date(now.getTime() - FIREWALL_RESTORE_RECONCILE_MS)),
    ),
    orderBy: [desc(backupChange.createdAt)],
  });
  // No restore in flight, or the box is still the one it was: the swap has not landed yet.
  if (!row || reported === row.firewallFingerprint) return;
  // Once only — everything below either calls out to the agents or rewrites the console's rows.
  if (!(await settleFirewallRestore(row, reported, now))) return;

  if (beat.inventory) await reconcileFromInventory(box, beat.inventory);
  await forgetIncludedAiKey(box.organizationId, now);
  await refreshAgentCaPins(box);
}

/**
 * The console's rows against what the restored firewall actually holds. Anything the box does not
 * have is marked `removed` rather than deleted: the row is what tells somebody why a channel they
 * set up on the rebuilt firewall last week is no longer there.
 *
 * A section the box did not send is skipped entirely. Absent means "I cannot vouch for the whole
 * of this list" — an unreadable store, or one longer than the beat can carry — and acting on it
 * would mark an organisation's live channels removed on the strength of a box that said nothing.
 * Only an explicitly EMPTY section means "I hold none of these".
 */
async function reconcileFromInventory(box: VmRow, inventory: FirewallInventory): Promise<void> {
  const goneChannels: string[] = [];
  if (inventory.channels) {
    const held = new Set(inventory.channels.map((c) => c.id));
    const live = await db.query.channelConnection.findMany({
      where: and(eq(channelConnection.organizationId, box.organizationId), ne(channelConnection.state, "removed")),
      columns: { id: true },
    });
    goneChannels.push(...live.filter((c) => !held.has(c.id)).map((c) => c.id));
  }
  if (goneChannels.length > 0) {
    await db
      .update(channelConnection)
      .set({ state: "removed", vmId: null, lastError: "This connection wasn’t in the backup your firewall was put back from." })
      .where(inArray(channelConnection.id, goneChannels));
  }

  if (!inventory.credentials) {
    if (goneChannels.length > 0) {
      await emit({ type: "backup.firewall-restore.reconciled", organizationId: box.organizationId, payload: { channels: goneChannels.length, credentials: 0 } });
    }
    return;
  }
  const heldCredentials = new Set(inventory.credentials.map((c) => c.id));
  const credentials = await db.query.llmCredential.findMany({
    where: and(eq(llmCredential.organizationId, box.organizationId), ne(llmCredential.state, "removed")),
    columns: { id: true },
  });
  const goneCredentials = credentials.filter((c) => !heldCredentials.has(c.id)).map((c) => c.id);
  if (goneCredentials.length > 0) {
    await db
      .update(llmCredential)
      .set({ state: "removed", isDefault: false, lastError: "This provider wasn’t in the backup your firewall was put back from." })
      .where(inArray(llmCredential.id, goneCredentials));
    await db
      .update(agentLlmBinding)
      .set({ state: "removed" })
      .where(and(eq(agentLlmBinding.organizationId, box.organizationId), inArray(agentLlmBinding.credentialId, goneCredentials)));
  }
  if (goneChannels.length > 0 || goneCredentials.length > 0) {
    await emit({
      type: "backup.firewall-restore.reconciled",
      organizationId: box.organizationId,
      payload: { channels: goneChannels.length, credentials: goneCredentials.length },
    });
  }
}

/**
 * The included AI tokens. After a restore the firewall holds the gateway key the OLD box was given,
 * and the control plane holds the id of the key it minted for the NEW one — a key the box no longer
 * has, and whose spend is therefore meaningless. Neither side can recover the other's, so the
 * honest move is to ask for a fresh one through the path that exists for exactly this ("a firewall
 * that no longer holds the key it was given gets a new one", `included-ai.server.ts`): clear the
 * gateway key id and let the next beat provision and push a new one.
 */
async function forgetIncludedAiKey(organizationId: string, now: Date): Promise<void> {
  const quota = await db.query.orgAiQuota.findFirst({
    where: eq(orgAiQuota.organizationId, organizationId),
    columns: { gatewayKeyId: true },
  });
  if (!quota?.gatewayKeyId) return;
  await db
    .update(orgAiQuota)
    .set({
      gatewayKeyId: null,
      state: "failed",
      lastError: "Your firewall was put back from a backup, so it no longer holds this key. A new one is on its way.",
      attemptedAt: null,
      syncedAt: now,
    })
    .where(eq(orgAiQuota.organizationId, organizationId));
}

/**
 * The agents' copy of the firewall's CA. A restore puts the OLD certificate authority back, and an
 * agent created after the rebuild installed the new one at bootstrap and has no reason to look
 * again — so its TLS through the proxy would break the moment the swap lands.
 *
 * `POST /mitm-ca/refresh` re-runs the install the agent does at boot: it fetches the CA from the
 * control plane and installs it ONLY if the detached signature verifies against the mitm key the
 * box pinned at provisioning. That pin is the firewall's vm keypair, which a restore deliberately
 * does not touch — so this asks for a check the box was always going to make, and grants the
 * control plane nothing it did not already have.
 */
async function refreshAgentCaPins(box: VmRow): Promise<void> {
  const agents = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, box.organizationId), eq(vm.role, "openclaw"), eq(vm.status, "running"), eq(vm.secured, true)),
  });
  for (const agent of agents) {
    try {
      await refreshVmMitmCa(agent);
    } catch (error) {
      // Best effort, and said out loud: the agent re-installs it at its next boot anyway, and one
      // box that is briefly unreachable must not stop the rest being asked.
      console.error("[backups] an agent could not be asked to re-read the firewall CA", { vmId: agent.id, error: (error as Error).message });
    }
  }
}

/** Tell the owners what was done to the box that holds every key they have. */
async function tellOwners(organizationId: string, actor: Actor, input: { backupTakenAt: Date; replacingFingerprint: string }): Promise<void> {
  const [org, who, recipients] = await Promise.all([
    db.query.organization.findFirst({ where: eq(organization.id, organizationId), columns: { name: true } }),
    db.query.user.findFirst({ where: eq(user.id, actor.userId), columns: { email: true, name: true } }),
    db
      .select({ email: user.email })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, organizationId), eq(member.role, "owner"))),
  ]);
  const link = orgLink(emailBaseUrl(), organizationId, "/settings/backups");
  for (const to of recipients) {
    await sendEmail(
      to.email,
      `${org?.name ?? "Your organization"}: your firewall is being put back from a backup`,
      React.createElement(FirewallRestoreTemplate, {
        organizationName: org?.name ?? "Your organization",
        actor: who?.name || who?.email || "an owner",
        backupTakenAt: `${input.backupTakenAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
        replacingFingerprint: input.replacingFingerprint,
        link,
      }),
    );
  }
}

// ---- retention ----

/**
 * Apply the retention grid to one organisation: mark what has fallen out, then delete what has been
 * out long enough. Two passes on purpose — a restore started just before the sweep must not have its
 * object pulled out from under it, and "expiring in a day" is a state someone can object to.
 */
export async function applyRetention(organizationId: string, now = new Date()): Promise<{ marked: number; deleted: number }> {
  let marked = 0;
  const rows = await db.query.backup.findMany({
    where: and(eq(backup.organizationId, organizationId), eq(backup.status, "complete")),
    orderBy: [desc(backup.startedAt)],
  });
  // Per agent and per kind: an org's two agents do not compete for one another's seven days, and the
  // firewall's own backups are their own series.
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    // Same identity as the picker, and it matters more here: two destroyed agents sharing a display
    // name would otherwise share one 7-daily/4-weekly grid and expire each other's backups.
    const key = `${row.kind}:${row.sourceVmId ?? row.vmId ?? `name:${row.vmName}`}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const plan = planRetention(group.map((r) => ({ id: r.id, takenAt: r.startedAt })));
    const expiring = plan.expire.filter((p) => !group.find((r) => r.id === p.id)?.expiresAt);
    if (expiring.length > 0) {
      await db
        .update(backup)
        .set({ expiresAt: expiryFor(now) })
        .where(inArray(backup.id, expiring.map((p) => p.id)));
      marked += expiring.length;
    }
    // A row that came back into the grid (a newer backup failed and was deleted) keeps its objects.
    const rescued = plan.keep.filter((p) => group.find((r) => r.id === p.id)?.expiresAt);
    if (rescued.length > 0) {
      await db
        .update(backup)
        .set({ expiresAt: null })
        .where(inArray(backup.id, rescued.map((p) => p.id)));
    }
  }
  const deleted = await deleteExpired(organizationId, now);
  return { marked, deleted };
}

/** Delete the objects and rows of backups whose grace has run out. */
export async function deleteExpired(organizationId: string | null, now = new Date()): Promise<number> {
  const store = backupStore();
  const due = await db.query.backup.findMany({
    where: and(
      ...(organizationId ? [eq(backup.organizationId, organizationId)] : []),
      isNotNull(backup.expiresAt),
      lte(backup.expiresAt, now),
      ne(backup.status, "expired"),
    ),
    limit: 200,
  });
  let deleted = 0;
  for (const row of due) {
    const keys = row.archives.map((a) => a.objectKey);
    try {
      if (store && keys.length > 0) await store.delete(keys);
    } catch (error) {
      // Leave the row alone so the next sweep tries again: a row deleted while its objects survive
      // is a bill nobody can see and nobody can clear.
      console.error("[backups] could not delete objects, keeping the row", { backupId: row.id, error });
      continue;
    }
    // The row goes with the objects. Keeping an `expired` row would show a backup in the list that
    // cannot be restored; the activity feed is where the history lives.
    await db.delete(backup).where(eq(backup.id, row.id));
    deleted++;
    await emit({ type: "backup.expired", organizationId: row.organizationId, payload: { backupId: row.id, vmId: row.vmId, cipherBytes: row.cipherBytes } });
  }
  return deleted;
}

// ---- the daily run ----

/**
 * One scheduled pass: every organisation whose hour has come gets a backup of each of its secured,
 * running agents, plus one of its firewall. Bounded and forgiving — one organisation's unreachable
 * firewall must not stop the rest.
 */
export async function runScheduledBackups(now = new Date()): Promise<{ orgs: number; started: number; skipped: number }> {
  if (!backupStore()) return { orgs: 0, started: 0, skipped: 0 };
  const hour = now.getUTCHours();
  const settings = await db.query.orgBackupSettings.findMany({
    where: and(eq(orgBackupSettings.enabled, true), eq(orgBackupSettings.scheduleEnabled, true), eq(orgBackupSettings.scheduleHourUtc, hour)),
  });
  let started = 0;
  let skipped = 0;
  for (const s of settings) {
    // Once a day, not once an hour: a retried Inngest run must not take a second backup.
    if (s.lastRunAt && now.getTime() - s.lastRunAt.getTime() < 20 * 60 * 60_000) {
      skipped++;
      continue;
    }
    // Every agent, and the organization's brain.
    const agents = await db.query.vm.findMany({
      where: and(eq(vm.organizationId, s.organizationId), inArray(vm.role, ["openclaw", "gbrain"]), eq(vm.status, "running"), eq(vm.secured, true)),
      with: { config: { columns: { metadata: true } } },
    });
    for (const agent of agents) {
      try {
        await startBackup({ organizationId: s.organizationId, agent, kinds: archiveKindsFor(agent.role), trigger: "scheduled", now });
        started++;
      } catch (error) {
        skipped++;
        console.error("[backups] scheduled backup skipped", { organizationId: s.organizationId, vmId: agent.id, error: (error as Error).message });
      }
    }
    await startFirewallBackup({ organizationId: s.organizationId, trigger: "scheduled", now }).catch((error) =>
      console.error("[backups] scheduled firewall backup skipped", { organizationId: s.organizationId, error: (error as Error).message }),
    );
    await applyRetention(s.organizationId, now).catch((error) => console.error("[backups] retention failed", { organizationId: s.organizationId, error }));
  }
  return { orgs: settings.length, started, skipped };
}

/**
 * Take a backup before an in-place update starts. Best effort by design: an update that cannot be
 * preceded by a backup should still be possible — the alternative is an agent nobody can patch —
 * but it is worth trying, because an update is the one routine operation that runs new code as root.
 */
export async function backupBeforeUpdate(organizationId: string, agent: AgentRow, now = new Date()): Promise<string | null> {
  try {
    const settings = await getSettings(organizationId);
    if (!settings?.enabled || !backupStore() || !agent.secured) return null;
    const { backupId } = await startBackup({ organizationId, agent, kinds: archiveKindsFor(agent.role), trigger: "pre_update", now });
    return backupId;
  } catch (error) {
    console.error("[backups] pre-update backup skipped", { organizationId, vmId: agent.id, error: (error as Error).message });
    return null;
  }
}

export { DAILY_KEEP, WEEKLY_KEEP };
