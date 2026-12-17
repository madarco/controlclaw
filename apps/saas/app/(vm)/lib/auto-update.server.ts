import "server-only";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { orgUpdateSettings } from "@/lib/db/schema/auto-updates";
import { updateBatch } from "@/lib/db/schema/update-all";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { member } from "@/lib/db/schema/auth";
import type { vm, VmUpdateState } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import {
  changeView,
  expireIfDue,
  requireFirewall,
  OPEN_STATUSES,
  type Actor,
} from "@/app/(agents)/lib/agent-update.server";
import {
  findOrgMitmBox,
  listOpenCommands,
  queueFirewallCommand,
} from "@/app/(mitm)/lib/firewall-commands.server";
import type { UpdateWindow } from "@/lib/update-window";
import { autoRunStatus, firewallGrantAt, type AutoRunView } from "./auto-update-view";

type VmRow = typeof vm.$inferSelect;
type BeatBox = Pick<VmRow, "id" | "organizationId" | "status" | "updateState" | "codeRecipients">;
type ChangeRow = typeof agentUpdateChange.$inferSelect;

/** How long the console waits before asking a firewall again that did not send the code. */
const DEFAULT_RETRY_MS = 10 * 60_000;
/**
 * How many requests the second ask sends one firewall that keeps refusing before any code (an hour,
 * at `DEFAULT_RETRY_MS`). After that the pages' "Confirm again" is the way, as for an expired code.
 */
const AGAIN_MAX_TRIES = 6;

function manage(actor: Actor) {
  if (!hasPermission(actor.memberRole as MemberRole, "manageFirewall"))
    throw new ORPCError("FORBIDDEN");
}
export async function updateSettings(organizationId: string) {
  const stored = await db.query.orgUpdateSettings.findFirst({
    where: eq(orgUpdateSettings.organizationId, organizationId),
  });
  return stored
    ? { ...stored, configured: true }
    : {
        configured: false,
        organizationId,
        autoUpdate: false,
        autoUpdateConfirmedAt: null,
        autoUpdateDefault: false,
        windowStartHour: 3,
        windowHours: 3,
        timezone: "UTC",
        lastAutoRunAt: null,
        lastAutoBatchId: null,
      };
}
async function findChange(organizationId: string, changeId: string) {
  const row = await db.query.agentUpdateChange.findFirst({
    where: and(
      eq(agentUpdateChange.id, changeId),
      eq(agentUpdateChange.organizationId, organizationId),
      eq(agentUpdateChange.purpose, "auto_enable"),
    ),
  });
  if (!row)
    throw new ORPCError("NOT_FOUND", {
      message: "That automatic update change no longer exists. Start it again.",
    });
  return expireIfDue(row, new Date());
}
export async function getAutoUpdate(organizationId: string, actor: Actor) {
  manage(actor);
  const [settings, box, pending, lastRun] = await Promise.all([
    updateSettings(organizationId),
    findOrgMitmBox(organizationId),
    db.query.agentUpdateChange.findFirst({
      where: and(
        eq(agentUpdateChange.organizationId, organizationId),
        eq(agentUpdateChange.purpose, "auto_enable"),
        inArray(agentUpdateChange.status, OPEN_STATUSES),
      ),
      orderBy: [desc(agentUpdateChange.createdAt)],
    }),
    lastAutoRun(organizationId),
  ]);
  return {
    ...settings,
    supported: box?.updateState?.autoUpdate === true,
    firewallConfirmedAt: firewallGrantAt(box?.updateState, settings.autoUpdateConfirmedAt),
    lastRun,
    pending: pending
      ? changeView(await expireIfDue(pending, new Date()), new Date())
      : null,
  };
}

/**
 * The last nightly run, from the newest automatic batch (the one `last_auto_batch_id` names), so a
 * run the firewall refused shows with its reason.
 */
async function lastAutoRun(organizationId: string): Promise<AutoRunView | null> {
  const batch = await db.query.updateBatch.findFirst({
    where: and(eq(updateBatch.organizationId, organizationId), eq(updateBatch.kind, "auto")),
    orderBy: [desc(updateBatch.createdAt)],
    columns: { status: true, error: true, createdAt: true },
  });
  if (!batch) return null;
  const status = autoRunStatus(batch.status);
  return {
    at: batch.createdAt.toISOString(),
    status,
    error: status === "failed" ? (batch.error ?? "Nothing could be updated.") : null,
  };
}
export async function getAutoUpdateChange(
  organizationId: string,
  actor: Actor,
  changeId: string,
) {
  manage(actor);
  return changeView(await findChange(organizationId, changeId), new Date());
}
export async function setAutoUpdateWindow(
  organizationId: string,
  actor: Actor,
  input: UpdateWindow,
) {
  manage(actor);
  await db
    .insert(orgUpdateSettings)
    .values({ organizationId, ...input })
    .onConflictDoUpdate({
      target: orgUpdateSettings.organizationId,
      set: {
        ...input,
        // Updates already on (turned on by first use): the default was only kept so the Overview
        // could give the window the owner's time zone once. Any window written now, by the Overview
        // or by a person, ends it, so a zone chosen by hand is never replaced.
        autoUpdateDefault: sql`case when ${orgUpdateSettings.autoUpdate} then false else ${orgUpdateSettings.autoUpdateDefault} end`,
      },
    });
  return { ok: true as const };
}
/** Expire an `auto_enable` change whose code or command ran out, so it no longer counts as open. */
async function expireOpenAutoEnable(organizationId: string, now: Date) {
  const pending = await db.query.agentUpdateChange.findFirst({
    where: and(
      eq(agentUpdateChange.organizationId, organizationId),
      eq(agentUpdateChange.purpose, "auto_enable"),
      inArray(agentUpdateChange.status, OPEN_STATUSES),
    ),
  });
  if (pending) await expireIfDue(pending, now);
}

/**
 * Who is asking:
 * - `person`: someone pressed the switch. They may ask while the console already has updates on
 *   when the firewall holds no permission (`report`, its last beat), which is how a firewall that
 *   lost it gets it back.
 * - `default`: on by default for a new organization (`proposeDefaultAutoUpdate`).
 * - `again`: the console has updates on and the firewall does not (`askAgain`).
 */
type Asker = { by: "person"; report: VmUpdateState | null } | { by: "default" } | { by: "again" };

/**
 * Open an `auto_enable` change and ask the firewall to send its code. The firewall writes the
 * standing grant after that code comes back (`auto-update.ts` on the firewall), whoever started it.
 * While nobody gets codes, a firewall that advertises `update_tofu` writes it at once instead (first
 * use) and answers `applied`. Returns null when the default or the second ask finds nothing to do.
 */
async function proposeAutoEnable(
  organizationId: string,
  boxId: string,
  userId: string,
  asker: Asker,
): Promise<{ changeId: string } | null> {
  const changeId = cuid();
  const opened = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, 136))`,
    );
    const [settings, pending] = await Promise.all([
      tx.query.orgUpdateSettings.findFirst({
        where: eq(orgUpdateSettings.organizationId, organizationId),
      }),
      tx.query.agentUpdateChange.findFirst({
        where: and(
          eq(agentUpdateChange.organizationId, organizationId),
          eq(agentUpdateChange.purpose, "auto_enable"),
          inArray(agentUpdateChange.status, OPEN_STATUSES),
        ),
      }),
    ]);
    if (asker.by === "default" && (!settings?.autoUpdateDefault || settings.autoUpdate || pending)) return false;
    if (asker.by === "again" && (!settings?.autoUpdate || pending)) return false;
    // Read under the lock: a grant the firewall applied since its last beat counts as held.
    const held = asker.by === "person" && !!firewallGrantAt(asker.report, settings?.autoUpdateConfirmedAt);
    if (asker.by === "person" && (pending || (settings?.autoUpdate && held)))
      throw new ORPCError("CONFLICT", {
        message:
          "Automatic updates are already enabled or waiting for confirmation.",
      });
    // A person asking uses the default up at once. The default's own request uses it up only once
    // the firewall has sent the code (`onAutoUpdateCommandResult`): a request the firewall could not
    // take, or that never reached it, is tried again later, but a code is sent once.
    if (asker.by === "person" && settings?.autoUpdateDefault)
      await tx
        .update(orgUpdateSettings)
        .set({ autoUpdateDefault: false })
        .where(eq(orgUpdateSettings.organizationId, organizationId));
    await tx.insert(agentUpdateChange).values({
      id: changeId,
      organizationId,
      vmId: boxId,
      purpose: "auto_enable",
      summary: "Enable nightly automatic updates",
      requestedByUserId: userId,
    });
    return true;
  });
  if (!opened) return null;
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: boxId,
    action: "auto-update.propose",
    payload: { changeId },
    requestedByUserId: userId,
  });
  await db
    .update(agentUpdateChange)
    .set({ commandId: command.id })
    .where(eq(agentUpdateChange.id, changeId));
  return { changeId };
}

export async function enableAutoUpdate(organizationId: string, actor: Actor) {
  manage(actor);
  const box = await requireFirewall(organizationId, new Date());
  if (!box.updateState?.autoUpdate)
    throw new ORPCError("BAD_REQUEST", {
      message: "Update your firewall first to enable automatic updates.",
    });
  // Expire stale proposals before checking under the organization lock.
  await expireOpenAutoEnable(organizationId, new Date());
  return (await proposeAutoEnable(organizationId, box.id, actor.userId, {
    by: "person",
    report: box.updateState,
  }))!;
}

/**
 * The beat's first filter, shared by the default and the second ask: a running firewall that
 * supports automatic updates, holds no permission, and can take the request now (somebody gets the
 * code, or it applies on first use). An older firewall with nobody to send a code to would refuse.
 */
function canAskFirewall(box: BeatBox): boolean {
  if (box.status !== "running") return false;
  if (!box.updateState?.autoUpdate || box.updateState.autoUpdateConfirmedAt) return false;
  return !!box.codeRecipients?.approved?.length || box.updateState.updateTofu === true;
}

function readUpdateFlags(organizationId: string) {
  return db.query.orgUpdateSettings.findFirst({
    where: eq(orgUpdateSettings.organizationId, organizationId),
    columns: { autoUpdate: true, autoUpdateDefault: true },
  });
}

/** Asked in the name of the owner who made the organization, as the nightly scheduler runs in an owner's. */
function firstOwner(organizationId: string) {
  return db.query.member.findFirst({
    where: and(eq(member.organizationId, organizationId), eq(member.role, "owner")),
    orderBy: [asc(member.createdAt)],
    columns: { userId: true },
  });
}

/** A request this firewall answered with a code, or a person stopped: it has had its go. */
function firewallWasAsked(row: Pick<ChangeRow, "status" | "sentVia" | "expiresAt" | "attemptsLeft">): boolean {
  if (row.status === "awaiting_code" || row.status === "cancelled") return true;
  return row.sentVia !== null || row.expiresAt !== null || row.attemptsLeft !== null;
}

/**
 * Automatic updates on by default (`autoUpdateDefault`), from the firewall's heartbeat.
 *
 * The console does what the owner would do on the Firewall page, at the first moment it can work:
 * the first heartbeat from a running firewall that supports automatic updates and holds no grant.
 *
 * - Nobody gets codes and the firewall advertises `update_tofu`: it writes the grant on first use and
 *   answers `applied`, so updates are on with no click and no code.
 * - Somebody gets codes: the code goes to them, and the Overview's update line asks for it. One
 *   code, whatever the outcome; a code that expires leaves updates off, and the Overview says so as
 *   it does for any organization.
 * - Nobody gets codes and the firewall is older: it would refuse, so nothing is asked until somebody
 *   is approved or the firewall is updated.
 *
 * A request that failed before any code was sent is tried again, at most every `DEFAULT_RETRY_MS`.
 */
export async function proposeDefaultAutoUpdate(
  box: BeatBox,
  now: Date = new Date(),
): Promise<{ changeId: string } | null> {
  if (!canAskFirewall(box)) return null;
  const settings = await readUpdateFlags(box.organizationId);
  if (!settings?.autoUpdateDefault || settings.autoUpdate) return null;
  return askByDefault(box, now);
}

async function askByDefault(box: BeatBox, now: Date) {
  // Spaced out: the firewall refused the last request (it could not read its channel list, say),
  // or it is still on its way.
  const last = await db.query.agentUpdateChange.findFirst({
    where: and(eq(agentUpdateChange.organizationId, box.organizationId), eq(agentUpdateChange.purpose, "auto_enable")),
    orderBy: [desc(agentUpdateChange.createdAt)],
    columns: { createdAt: true },
  });
  if (last && now.getTime() - last.createdAt.getTime() < DEFAULT_RETRY_MS) return null;
  const owner = await firstOwner(box.organizationId);
  if (!owner) return null;
  await expireOpenAutoEnable(box.organizationId, now);
  return proposeAutoEnable(box.organizationId, box.id, owner.userId, { by: "default" });
}

/**
 * Automatic updates are on in the console, but this firewall holds no permission: it is a new
 * firewall (the old one went with the last agent, and the permission with it), or it lost its
 * store. Every nightly run would be refused, so the console asks this firewall for the permission
 * again, as the owner turning the switch on would:
 *
 * - Nobody gets codes and the firewall advertises `update_tofu` (a new firewall, before any channel
 *   is set up again): it writes the permission at once, on first use.
 * - Somebody gets codes: one code goes to them, and the Overview asks for it. If it expires, the
 *   console does not send another by itself; the Overview and the Firewall page say the firewall
 *   needs to confirm again, with a button that does.
 *
 * Once per firewall and per loss: a request it answered with a code ends it, until the firewall is
 * granted the permission and then reports none again (its store was reset in place). A request it
 * could not take before sending a code is tried again, at most every `DEFAULT_RETRY_MS` and at most
 * `AGAIN_MAX_TRIES` times.
 *
 * Reached from the beat through `proposeAutoUpdateFromBeat`.
 */
async function askAgain(box: BeatBox, now: Date) {
  const rows = await db.query.agentUpdateChange.findMany({
    where: and(
      eq(agentUpdateChange.organizationId, box.organizationId),
      eq(agentUpdateChange.purpose, "auto_enable"),
      eq(agentUpdateChange.vmId, box.id),
    ),
    orderBy: [desc(agentUpdateChange.createdAt)],
    columns: { createdAt: true, status: true, sentVia: true, expiresAt: true, attemptsLeft: true },
    limit: 50,
  });
  // Spaced out from the newest request, whatever became of it: the firewall's beat may still be
  // catching up with a grant it has just applied.
  if (rows[0] && now.getTime() - rows[0].createdAt.getTime() < DEFAULT_RETRY_MS) return null;
  // Only what was asked since the firewall last had the permission.
  const lastGrant = rows.findIndex((r) => r.status === "applied");
  const asked = lastGrant === -1 ? rows : rows.slice(0, lastGrant);
  if (asked.some(firewallWasAsked) || asked.length >= AGAIN_MAX_TRIES) return null;
  const owner = await firstOwner(box.organizationId);
  if (!owner) return null;
  await expireOpenAutoEnable(box.organizationId, now);
  return proposeAutoEnable(box.organizationId, box.id, owner.userId, { by: "again" });
}

/**
 * The heartbeat's one call: the default for a new organization, or the second ask for a firewall
 * that lost the permission. It reads the settings row only when the box holds no permission and
 * can be asked.
 */
export async function proposeAutoUpdateFromBeat(
  box: BeatBox,
  now: Date = new Date(),
): Promise<{ changeId: string } | null> {
  if (!canAskFirewall(box)) return null;
  const settings = await readUpdateFlags(box.organizationId);
  if (settings?.autoUpdate) return askAgain(box, now);
  if (settings?.autoUpdateDefault) return askByDefault(box, now);
  return null;
}
export async function confirmAutoUpdate(
  organizationId: string,
  actor: Actor,
  changeId: string,
  code: string,
) {
  manage(actor);
  const row = await findChange(organizationId, changeId);
  if (row.status !== "awaiting_code")
    throw new ORPCError("BAD_REQUEST", {
      message: "That change isn’t waiting for a code.",
    });
  const box = await requireFirewall(organizationId, new Date());
  if (row.vmId !== box.id)
    throw new ORPCError("BAD_REQUEST", {
      message: "Your firewall changed since you started. Turn on automatic updates again.",
    });
  if (
    (await listOpenCommands(box.id, new Date())).some(
      (c) =>
        c.action === "auto-update.confirm" && c.payload.changeId === changeId,
    )
  )
    throw new ORPCError("CONFLICT", {
      message: "Your code is already being checked.",
    });
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "auto-update.confirm",
    payload: { changeId },
    secret: { code },
    requestedByUserId: actor.userId,
  });
  return { ok: true as const };
}
export async function cancelAutoUpdate(
  organizationId: string,
  actor: Actor,
  changeId: string,
) {
  manage(actor);
  const row = await findChange(organizationId, changeId);
  if (OPEN_STATUSES.includes(row.status)) {
    await db
      .update(agentUpdateChange)
      .set({ status: "cancelled" })
      .where(eq(agentUpdateChange.id, changeId));
    await queueFirewallCommand({
      organizationId,
      mitmVmId: row.vmId,
      action: "auto-update.cancel",
      payload: { changeId },
      requestedByUserId: actor.userId,
    });
  }
  return { ok: true as const };
}
export async function disableAutoUpdate(organizationId: string, actor: Actor) {
  manage(actor);
  // Stop the scheduler immediately, even when the firewall is temporarily unreachable.
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, 136))`,
    );
    await tx
      .insert(orgUpdateSettings)
      .values({ organizationId })
      .onConflictDoUpdate({
        target: orgUpdateSettings.organizationId,
        // Off is also a "no" to the default: it is never asked for again by itself.
        set: { autoUpdate: false, autoUpdateConfirmedAt: null, autoUpdateDefault: false },
      });
    await tx
      .update(agentUpdateChange)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(agentUpdateChange.organizationId, organizationId),
          eq(agentUpdateChange.purpose, "auto_enable"),
          inArray(agentUpdateChange.status, OPEN_STATUSES),
        ),
      );
  });
  const box = await findOrgMitmBox(organizationId);
  if (box)
    await queueFirewallCommand({
      organizationId,
      mitmVmId: box.id,
      action: "auto-update.disable",
      payload: {},
      requestedByUserId: actor.userId,
    });
  return { ok: true as const };
}
export async function onAutoUpdateCommandResult(
  box: { id: string; organizationId: string },
  command: {
    action: string;
    payload: Record<string, unknown>;
    result: unknown;
  },
) {
  const id = command.payload.changeId;
  if (typeof id !== "string") return;
  const row = await db.query.agentUpdateChange.findFirst({
    where: and(
      eq(agentUpdateChange.id, id),
      eq(agentUpdateChange.organizationId, box.organizationId),
      eq(agentUpdateChange.vmId, box.id),
      eq(agentUpdateChange.purpose, "auto_enable"),
    ),
  });
  if (!row || !OPEN_STATUSES.includes(row.status)) return;
  const result = (command.result ?? {}) as {
    status?: string;
    message?: string;
    data?: Record<string, unknown>;
  };
  const data = result.data ?? {};
  const set: Partial<typeof agentUpdateChange.$inferInsert> = {};
  if (typeof data.summary === "string") set.summary = data.summary;
  if (result.status === "awaiting_code") {
    set.status = "awaiting_code";
    set.sentVia = typeof data.sentVia === "string" ? data.sentVia : null;
    set.expiresAt =
      typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null;
    set.attemptsLeft =
      typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
  } else if (result.status === "invalid_code") {
    set.attemptsLeft =
      typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
    if (set.attemptsLeft <= 0) {
      set.status = "failed";
      set.error = "Too many wrong codes. Enable automatic updates again.";
    }
  } else if (
    result.status === "applied" &&
    // A propose is applied only on first use, when the firewall had nobody to send a code to.
    (command.action === "auto-update.confirm" || (command.action === "auto-update.propose" && data.tofu === true)) &&
    typeof data.confirmedAt === "string" &&
    Number.isFinite(Date.parse(data.confirmedAt))
  ) {
    set.status = "applied";
    set.tofu = data.tofu === true;
    set.error = null;
  } else {
    set.status =
      result.status === "expired"
        ? "expired"
        : result.status === "cancelled"
          ? "cancelled"
          : "failed";
    set.error =
      result.message ?? "The firewall couldn’t enable automatic updates.";
  }
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${box.organizationId}, 136))`,
    );
    // A concurrent disable/cancel must win over a late confirmation result.
    const changed = await tx
      .update(agentUpdateChange)
      .set(set)
      .where(
        and(
          eq(agentUpdateChange.id, id),
          inArray(agentUpdateChange.status, OPEN_STATUSES),
        ),
      )
      .returning({ id: agentUpdateChange.id });
    // A code is out: the default (if this was its request) has had its one go.
    if (changed.length && set.status === "awaiting_code")
      await tx
        .update(orgUpdateSettings)
        .set({ autoUpdateDefault: false })
        .where(eq(orgUpdateSettings.organizationId, box.organizationId));
    if (changed.length && set.status === "applied") {
      const enabled = {
        autoUpdate: true,
        autoUpdateConfirmedAt: new Date(data.confirmedAt as string),
        // Turned on by the default on first use, before the owner has opened the Overview: the flag
        // stays so the Overview still gives the window the owner's time zone (`adoptBrowserTimeZone`).
        // Everything else reads `autoUpdate` first. A person's request cleared it when it was made.
        ...(set.tofu ? {} : { autoUpdateDefault: false }),
      };
      await tx
        .insert(orgUpdateSettings)
        .values({ organizationId: box.organizationId, ...enabled })
        .onConflictDoUpdate({
          target: orgUpdateSettings.organizationId,
          set: enabled,
        });
    }
  });
}
