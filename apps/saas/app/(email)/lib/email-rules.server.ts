import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, gt, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand } from "@/lib/db/schema/vm";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { googleAccount } from "@/lib/db/schema/google";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { findOrgMitmBox, queueFirewallCommand, commandIsStale } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { emailChange, emailRulesSnapshot, type EmailChange, type EmailMailbox } from "./email-rules.schema";

/**
 * Email rules in the console (docs/plans/email-rules.md). The rules live on the firewall: the
 * console reads them with `email.read`, and every change is an `email.propose` the firewall applies
 * at once (narrowing) or holds for a confirmation code it sends itself (widening).
 */

type Actor = { organizationId: string; userId: string; memberRole?: string | null };

function allowed(actor: Actor) {
  if (!hasPermission(actor.memberRole as MemberRole, "manageSecurityRules")) throw new ORPCError("FORBIDDEN");
}

async function boxFor(actor: Actor) {
  allowed(actor);
  const box = await findOrgMitmBox(actor.organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Connect a firewall to set email rules." });
  return box;
}

/** The org's mailboxes: each AgentMail inbox, and the Google account when it covers Gmail. */
export async function emailMailboxes(actor: Actor): Promise<EmailMailbox[]> {
  allowed(actor);
  const [inboxes, google] = await Promise.all([
    db.query.agentmailInbox.findMany({ where: eq(agentmailInbox.organizationId, actor.organizationId), columns: { address: true } }),
    db.query.googleAccount.findFirst({
      where: eq(googleAccount.organizationId, actor.organizationId),
      columns: { accountLabel: true, services: true },
    }),
  ]);
  return [
    ...inboxes.map((i) => ({ ref: `agentmail:${i.address.toLowerCase()}`, label: i.address, provider: "agentmail" as const })),
    ...(google?.accountLabel && google.services.includes("gmail")
      ? [{ ref: `gmail:${google.accountLabel.toLowerCase()}`, label: google.accountLabel, provider: "gmail" as const }]
      : []),
  ];
}

export async function proposeEmailChange(actor: Actor, raw: EmailChange) {
  const box = await boxFor(actor);
  const change = emailChange.parse(raw);
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: box.id,
    action: "email.propose",
    payload: { change, changeId: cuid() },
    requestedByUserId: actor.userId,
  });
  return { changeId: result.id };
}

async function ownedCommand(actor: Actor, id: string) {
  const box = await boxFor(actor);
  const row = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.id, id), eq(firewallCommand.organizationId, actor.organizationId), eq(firewallCommand.mitmVmId, box.id)),
  });
  if (!row || !row.action.startsWith("email.")) throw new ORPCError("NOT_FOUND");
  return row;
}

export async function emailChangeStatus(actor: Actor, id: string) {
  const row = await ownedCommand(actor, id);
  const parsed = emailRulesSnapshot.safeParse(row.result?.data);
  return {
    changeId: id,
    status: row.result?.status ?? (commandIsStale(row, new Date()) ? "expired" : row.status),
    ok: row.result?.ok ?? null,
    message: row.result?.message || null,
    attemptsLeft: typeof row.result?.data?.attemptsLeft === "number" ? row.result.data.attemptsLeft : null,
    sentVia: typeof row.result?.data?.sentVia === "string" ? row.result.data.sentVia.replace(/^dev:\d+$/, "dev") : null,
    snapshot: parsed.success ? parsed.data : null,
  };
}

/** With a code: confirm the held change. Without one: cancel it. */
export async function confirmEmailChange(actor: Actor, id: string, code?: string) {
  const row = await ownedCommand(actor, id);
  if (row.action !== "email.propose" || row.result?.status !== "awaiting_code")
    throw new ORPCError("BAD_REQUEST", { message: "This change isn’t awaiting confirmation." });
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: row.mitmVmId,
    action: code ? "email.confirm" : "email.cancel",
    payload: { changeId: row.payload.changeId },
    secret: code ? { code } : undefined,
    requestedByUserId: actor.userId,
  });
  return { changeId: result.id };
}

export async function readEmailRules(actor: Actor) {
  const box = await boxFor(actor);
  const command = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: box.id,
    action: "email.read",
    requestedByUserId: actor.userId,
  });
  for (let i = 0; i < 25; i++) {
    const result = await emailChangeStatus(actor, command.id);
    if (result.snapshot) return result.snapshot;
    if (result.ok === false || result.status === "expired") break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ORPCError("TIMEOUT", { message: "The firewall didn’t answer. Start or update it, then refresh." });
}

/**
 * An agent's own mailbox (its AgentMail inbox), as the rules name it, or null when it has none.
 */
export async function agentMailboxRef(organizationId: string, vmId: string): Promise<string | null> {
  const inbox = await db.query.agentmailInbox.findFirst({ where: and(eq(agentmailInbox.organizationId, organizationId), eq(agentmailInbox.vmId, vmId)), columns: { address: true } });
  return inbox ? `agentmail:${inbox.address.toLowerCase()}` : null;
}

/** How much each mode lets a mailbox send: the firewall's own order (packages/console-ui/src/lib/agent/email-rules-schema.ts). */
export const OUTBOUND_RANK = { block: 0, listed: 1, ask: 2, anyone: 3 } as const;
export type OutboundModeName = keyof typeof OUTBOUND_RANK;

type Rules = NonNullable<ReturnType<typeof rulesOf>>;
const rulesOf = (data: unknown) => {
  const parsed = emailRulesSnapshot.safeParse(data);
  return parsed.success ? parsed.data.rules : null;
};
const KNOWN_FRESH_MS = 60_000;
/** How old the last answer may be before a reader asks again in the background. */
export const EMAIL_RULES_FRESH_MS = KNOWN_FRESH_MS;
const KNOWN_MAX_MS = 60 * 60_000;

/**
 * The rules as the firewall last told them, with no round trip: its newest answer to `email.read`,
 * unless a change went to the firewall after it or it is over an hour old. Every change to the
 * rules is a command, so an answer with no later change is still how things are.
 */
export async function lastKnownEmailRules(organizationId: string, now = new Date()): Promise<{ rules: Rules; ageMs: number } | null> {
  const [row] = await db
    .select({ action: firewallCommand.action, result: firewallCommand.result, updatedAt: firewallCommand.updatedAt })
    .from(firewallCommand)
    .where(and(eq(firewallCommand.organizationId, organizationId), eq(firewallCommand.status, "done"), inArray(firewallCommand.action, ["email.read", "email.propose", "email.confirm"])))
    .orderBy(desc(firewallCommand.createdAt))
    .limit(1);
  const rules = row?.action === "email.read" ? rulesOf(row.result?.data) : null;
  const ageMs = row ? now.getTime() - row.updatedAt.getTime() : 0;
  return rules && ageMs < KNOWN_MAX_MS ? { rules, ageMs } : null;
}

/** Asks the firewall for the rules and does not wait. Nothing is queued while a question is still open. */
export async function refreshEmailRules(organizationId: string, now = new Date()): Promise<void> {
  const box = await findOrgMitmBox(organizationId);
  if (!box) return;
  const [open] = await db
    .select({ id: firewallCommand.id })
    .from(firewallCommand)
    .where(and(eq(firewallCommand.mitmVmId, box.id), inArray(firewallCommand.status, ["queued", "sent"]), eq(firewallCommand.action, "email.read"), gt(firewallCommand.createdAt, new Date(now.getTime() - FIREWALL_COMMAND_STALE_MS))))
    .limit(1);
  if (!open) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "email.read" });
}

async function fetchRules(organizationId: string, waitSeconds: number) {
  const box = await findOrgMitmBox(organizationId);
  if (!box) return null;
  const command = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "email.read" });
  for (let i = 0; i < waitSeconds; i++) {
    const row = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.id, command.id), eq(firewallCommand.organizationId, organizationId)) });
    const rules = rulesOf(row?.result?.data);
    if (rules) return rules;
    if (!row || row.result?.ok === false || commandIsStale(row, new Date())) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}

/**
 * The rules as the firewall holds them, for the control plane's own reads (no person is asking).
 * `fresh` asks the firewall now and waits for the answer, up to 25 seconds: only for a request that
 * can wait, and NEVER inside the firewall's heartbeat, whose own response is what carries the
 * question to the firewall. Without `fresh` nothing waits: the last answer is used (null when there
 * is none to trust), and a new one is asked for in the background once it is over a minute old.
 */
export async function readEmailRulesForOrg(organizationId: string, options: { fresh?: boolean } = {}) {
  if (options.fresh) return fetchRules(organizationId, 25);
  const known = await lastKnownEmailRules(organizationId);
  if (!known || known.ageMs > KNOWN_FRESH_MS) await refreshEmailRules(organizationId).catch(() => undefined);
  return known?.rules ?? null;
}

/** How a mailbox may send right now: its own mode when that is stricter, else the organization's (as the firewall applies it). */
export function mailboxMode(rules: { outbound: { mode: OutboundModeName; mailboxModes: Array<{ mailbox: string; mode: OutboundModeName }> } }, mailbox: string): OutboundModeName {
  const own = rules.outbound.mailboxModes.find((m) => m.mailbox === mailbox)?.mode;
  const org = rules.outbound.mode;
  return own && OUTBOUND_RANK[own] < OUTBOUND_RANK[org] ? own : org;
}

/**
 * Makes one agent's mailbox send at most as freely as `mode`. Narrowing only, by construction: a
 * mailbox that is already as strict or stricter is left alone, and nothing looser is ever proposed,
 * so the firewall has no reason to send a code. An agent with no mailbox has nothing to set.
 */
export async function narrowAgentOutbound(organizationId: string, vmId: string, mode: OutboundModeName, requestedByUserId: string | null): Promise<{ ok: true; mailbox: string | null; changed: boolean }> {
  const mailbox = await agentMailboxRef(organizationId, vmId);
  if (!mailbox) return { ok: true, mailbox: null, changed: false };
  const rules = await readEmailRulesForOrg(organizationId, { fresh: true });
  if (!rules) throw new ORPCError("TIMEOUT", { message: "The firewall didn’t answer. Start or update it, then try again." });
  if (OUTBOUND_RANK[mailboxMode(rules, mailbox)] <= OUTBOUND_RANK[mode]) return { ok: true, mailbox, changed: false };
  const box = await findOrgMitmBox(organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Connect a firewall to set email rules." });
  const change = emailChange.parse({ action: "set_mailbox_mode", mailbox, mode });
  const command = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "email.propose", payload: { change, changeId: cuid() }, requestedByUserId });
  let held = false;
  for (let i = 0; i < 25; i++) {
    const row = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.id, command.id), eq(firewallCommand.organizationId, organizationId)) });
    if (row?.result?.status === "awaiting_code") {
      held = true;
      break;
    }
    if (row?.result?.ok === true) {
      return { ok: true, mailbox, changed: true };
    }
    if (!row || row.result?.ok === false || commandIsStale(row, new Date())) throw new ORPCError("BAD_REQUEST", { message: "The firewall didn’t apply the change." });
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  // Held for a code after all (the rules changed in between), or never answered: take it back, so
  // no code is left waiting for something nobody asked a person to confirm.
  const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, command.id) });
  if (held && row) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "email.cancel", payload: { changeId: row.payload.changeId }, requestedByUserId }).catch(() => undefined);
  throw new ORPCError("BAD_REQUEST", { message: "The firewall didn’t apply the change at once. Change it on the Email rules page." });
}

/** The console tool: the same, for a person who may change the email rules. */
export async function setAgentOutbound(actor: Actor, input: { vmId: string; mode: OutboundModeName }): Promise<{ ok: true; mailbox: string | null; changed: boolean }> {
  allowed(actor);
  return narrowAgentOutbound(actor.organizationId, input.vmId, input.mode, actor.userId);
}
