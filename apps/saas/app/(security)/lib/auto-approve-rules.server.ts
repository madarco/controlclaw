import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand } from "@/lib/db/schema/vm";
import { autoApproveCopy } from "@/lib/db/schema/permissions";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { commandIsStale, queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { autoApproveKeeper, mirrorAutoApproveRules } from "@/app/(mitm)/lib/auto-approve.server";
import { autoApproveChange, autoApproveSnapshot, type AutoApproveChange, type AutoApproveSnapshot } from "@controlclaw/console-ui/lib/auto-approve-schema";

/**
 * Auto approve rules on a firewall that keeps them (docs/features/security-rules.md), the way the
 * Integrations rules are kept (`app-rules.server.ts`): read with `autoapprove.read`, each change
 * proposed with `autoapprove.propose`. The firewall applies a change that only narrows at once and
 * holds one that lets more through until a person types the code it sent them. A pending change is
 * the `firewall_command` row; the list the firewall answers with is copied into `security_rule`
 * (`mirror`), which older vm-agents are answered from.
 */

type Actor = { organizationId: string; userId: string | null; memberRole?: string | null };

export const FIREWALL_SILENT = "The firewall didn’t answer. Start or update it, then refresh.";

function allowed(actor: Actor) {
  if (!hasPermission(actor.memberRole as MemberRole, "manageSecurityRules")) throw new ORPCError("FORBIDDEN");
}

/** The organization's firewall, when it keeps the rules. */
async function keeperOf(organizationId: string) {
  const box = await autoApproveKeeper(organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Your firewall doesn’t keep the Auto approve rules yet. Press Update on the Firewall page." });
  return box;
}

export async function proposeAutoApproveChange(actor: Actor, raw: AutoApproveChange): Promise<{ changeId: string }> {
  allowed(actor);
  return proposeAutoApproveChangeOf(actor.organizationId, raw, actor.userId);
}

/** A change for a caller already checked (Always allow, a template's step). */
export async function proposeAutoApproveChangeOf(organizationId: string, raw: AutoApproveChange, userId: string | null = null): Promise<{ changeId: string }> {
  const box = await keeperOf(organizationId);
  const change = autoApproveChange.parse(raw);
  const result = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "autoapprove.propose", payload: { change, changeId: cuid() }, requestedByUserId: userId });
  return { changeId: result.id };
}

async function ownedCommand(organizationId: string, id: string) {
  const box = await keeperOf(organizationId);
  const row = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.id, id), eq(firewallCommand.organizationId, organizationId), eq(firewallCommand.mitmVmId, box.id)) });
  if (!row || !row.action.startsWith("autoapprove.")) throw new ORPCError("NOT_FOUND");
  return row;
}

export type AutoApproveChangeStatus = {
  changeId: string;
  status: string;
  ok: boolean | null;
  message: string | null;
  attemptsLeft: number | null;
  sentVia: string | null;
  snapshot: AutoApproveSnapshot | null;
};

/** Where a change is, as the shared code panel reads it. */
export function changeStatusOf(row: Pick<typeof firewallCommand.$inferSelect, "id" | "status" | "result" | "createdAt">, now = new Date()): AutoApproveChangeStatus {
  const parsed = autoApproveSnapshot.safeParse(row.result?.data);
  return {
    changeId: row.id,
    status: row.result?.status ?? (commandIsStale(row, now) ? "expired" : row.status),
    ok: row.result?.ok ?? null,
    message: row.result?.message || null,
    attemptsLeft: typeof row.result?.data?.attemptsLeft === "number" ? row.result.data.attemptsLeft : null,
    sentVia: typeof row.result?.data?.sentVia === "string" ? row.result.data.sentVia.replace(/^dev:\d+$/, "dev") : null,
    snapshot: parsed.success ? parsed.data : null,
  };
}

/**
 * The firewall's list, copied into `security_rule` for older vm-agents and a later seed
 * (`mirrorAutoApproveRules`). A failure here never fails the read or the change.
 */
export async function mirror(organizationId: string, snapshot: AutoApproveSnapshot | null): Promise<void> {
  // A list with no version cannot be ordered against the copy: it is never copied.
  if (!snapshot || snapshot.unreadable || snapshot.version === undefined) return;
  await mirrorAutoApproveRules(
    organizationId,
    snapshot.rules.map((r) => ({ ...r, title_like: r.title_like ?? null, title_match: r.title_match ?? "contains", vm_id: r.vm_id ?? null })),
    snapshot.version,
  ).catch((err) => console.error("[auto-approve] mirror failed", err));
}

export async function autoApproveChangeStatus(actor: Actor, id: string): Promise<AutoApproveChangeStatus> {
  allowed(actor);
  const s = changeStatusOf(await ownedCommand(actor.organizationId, id));
  if (s.status === "applied") await mirror(actor.organizationId, s.snapshot);
  return s;
}

/** With a code: confirm the held change. Without one: cancel it. */
export async function confirmAutoApproveChange(actor: Actor, id: string, code?: string): Promise<{ changeId: string }> {
  allowed(actor);
  const row = await ownedCommand(actor.organizationId, id);
  if (row.action !== "autoapprove.propose" || row.result?.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "This change isn’t awaiting confirmation." });
  const result = await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: row.mitmVmId, action: code ? "autoapprove.confirm" : "autoapprove.cancel", payload: { changeId: row.payload.changeId }, secret: code ? { code } : undefined, requestedByUserId: actor.userId });
  return { changeId: result.id };
}

/** The newest change waiting for its code (a template's step proposes one with nobody watching it). */
export async function waitingAutoApproveChange(actor: Actor): Promise<{ changeId: string; sentVia: string | null } | null> {
  allowed(actor);
  const box = await keeperOf(actor.organizationId);
  const rows = await db.query.firewallCommand.findMany({
    where: and(eq(firewallCommand.organizationId, actor.organizationId), eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "autoapprove.propose")),
    orderBy: (t, { desc }) => [desc(t.createdAt)],
    limit: 10,
    columns: { id: true, status: true, result: true, payload: true, createdAt: true },
  });
  const now = new Date();
  // A code lasts ten minutes; a change that was confirmed or cancelled since has other rows after it.
  const row = rows.find((r) => r.result?.status === "awaiting_code" && now.getTime() - r.createdAt.getTime() < 10 * 60_000);
  if (!row) return null;
  const confirmed = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.organizationId, actor.organizationId), eq(firewallCommand.mitmVmId, box.id), sql`${firewallCommand.action} in ('autoapprove.confirm', 'autoapprove.cancel')`, sql`${firewallCommand.payload}->>'changeId' = ${String(row.payload.changeId ?? "")}`, sql`${firewallCommand.result}->>'status' in ('applied', 'cancelled', 'expired')`),
    columns: { id: true },
  });
  return confirmed ? null : changeStatusOf(row, now);
}

export async function readAutoApproveRules(actor: Actor): Promise<AutoApproveSnapshot> {
  allowed(actor);
  return readAutoApproveRulesOf(actor.organizationId, actor.userId);
}

/** The rules as the firewall holds them, for a caller already checked (an agent reading its own). */
export async function readAutoApproveRulesOf(organizationId: string, userId: string | null = null): Promise<AutoApproveSnapshot> {
  const box = await keeperOf(organizationId);
  const command = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "autoapprove.read", requestedByUserId: userId });
  for (let i = 0; i < 25; i++) {
    const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, command.id), columns: { result: true, status: true, createdAt: true } });
    const parsed = autoApproveSnapshot.safeParse(row?.result?.data);
    if (parsed.success) {
      await mirror(organizationId, parsed.data);
      return parsed.data;
    }
    if (row?.result?.ok === false) throw new ORPCError("BAD_REQUEST", { message: row.result.message || FIREWALL_SILENT });
    if (row && commandIsStale(row, new Date())) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ORPCError("TIMEOUT", { message: FIREWALL_SILENT });
}

/**
 * A change sent and followed until the firewall says how it went: applied, or waiting for a code.
 * For the RPCs and tools that answer with the result (create, update, delete, cycle).
 */
export async function proposeAndSettle(organizationId: string, change: AutoApproveChange, userId: string | null): Promise<AutoApproveChangeStatus> {
  const { changeId } = await proposeAutoApproveChangeOf(organizationId, change, userId);
  for (let i = 0; i < 25; i++) {
    const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, changeId), columns: { id: true, result: true, status: true, createdAt: true } });
    if (!row) break;
    const s = changeStatusOf(row);
    if (!["queued", "sent"].includes(s.status)) {
      if (s.ok === false && s.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: s.message ?? "Your firewall didn’t make this change." });
      if (s.status === "applied") await mirror(organizationId, s.snapshot);
      return s;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ORPCError("TIMEOUT", { message: FIREWALL_SILENT });
}

/**
 * A firewall's answer to an `autoapprove.*` command, as the beat brings it: the list it holds now,
 * copied when it is newer than the copy (`mirror`). Here, not only in the pollers, so a list whose
 * caller stopped waiting (a closed tab, a template's step) still reaches the copy.
 */
export async function onAutoApproveCommandResult(box: { organizationId: string }, row: Pick<typeof firewallCommand.$inferSelect, "action" | "result">): Promise<void> {
  if (!["autoapprove.read", "autoapprove.propose", "autoapprove.confirm"].includes(row.action)) return;
  if (!["read", "applied"].includes(row.result?.status ?? "")) return;
  const parsed = autoApproveSnapshot.safeParse(row.result?.data);
  if (parsed.success) await mirror(box.organizationId, parsed.data);
}

/**
 * The beat says which list the firewall holds. One that is newer than the copy (a change made on
 * the firewall itself, a template's rules, an answer nobody read) is read again, once: a read that
 * is still queued or on its way is not doubled.
 */
/** Per organization, the beat version this server last looked at the copy for, and when. */
const refreshed = new Map<string, { version: number; at: number }>();
const REFRESH_AGAIN_MS = 10 * 60_000;

export async function refreshAutoApproveCopy(box: { id: string; organizationId: string }, beatVersion: number | undefined, now = new Date()): Promise<boolean> {
  if (beatVersion === undefined) return false;
  // The beat comes every few seconds: the copy is looked at once per version, and a version whose
  // list could not be copied (unreadable, an error) is asked for again only after REFRESH_AGAIN_MS.
  const last = refreshed.get(box.organizationId);
  if (last && last.version === beatVersion && now.getTime() - last.at < REFRESH_AGAIN_MS) return false;
  refreshed.set(box.organizationId, { version: beatVersion, at: now.getTime() });
  if (refreshed.size > 5000) refreshed.delete(refreshed.keys().next().value!);
  const copy = await db.query.autoApproveCopy.findFirst({ where: eq(autoApproveCopy.organizationId, box.organizationId), columns: { version: true } });
  if ((copy?.version ?? 0) >= beatVersion) return false;
  const pending = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "autoapprove.read"), sql`${firewallCommand.status} in ('queued', 'sent')`),
    orderBy: (t, { desc }) => [desc(t.createdAt)],
    columns: { createdAt: true },
  });
  if (pending && !commandIsStale(pending, now)) return false;
  await queueFirewallCommand({ organizationId: box.organizationId, mitmVmId: box.id, action: "autoapprove.read", requestedByUserId: null, now });
  return true;
}
