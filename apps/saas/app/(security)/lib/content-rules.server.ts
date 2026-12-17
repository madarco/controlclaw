import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { ruleTotals } from "./rule-metrics.server";
import { firewallCommand } from "@/lib/db/schema/vm";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { commandIsStale, findOrgMitmBox, queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { aiFirewallOn } from "@/app/(mitm)/lib/egress-ai.server";
import { contentChange, contentRulesSnapshot, contentTryInput, contentTryResult, type ContentChange, type ContentTryInput } from "./content-rules.schema";

/**
 * Content rules in the console (docs/plans/firewall-content-rules.md). The rules live on the
 * firewall: the console reads them with `rules.read`, and every change is a `rules.propose` the
 * firewall holds until the person types the code it sent them. There is no change the console can
 * make alone, tightening included: a rule's reason reaches the agent (decided 2026-10-15).
 * Nothing is stored here; the pending change is the `firewall_command` row, as for email rules.
 */

type Actor = { organizationId: string; userId: string; memberRole?: string | null; email?: string | null };

function allowed(actor: Actor) {
  if (!hasPermission(actor.memberRole as MemberRole, "manageSecurityRules")) throw new ORPCError("FORBIDDEN");
}

async function boxFor(actor: Actor) {
  allowed(actor);
  const box = await findOrgMitmBox(actor.organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Connect a firewall to set content rules." });
  return box;
}

export async function proposeContentChange(actor: Actor, raw: ContentChange) {
  const box = await boxFor(actor);
  const change = contentChange.parse(raw);
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: box.id,
    action: "rules.propose",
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
  if (!row || !row.action.startsWith("rules.")) throw new ORPCError("NOT_FOUND");
  return row;
}

// A firewall from before a channel refuses a rule that names it as bad input.
const OLDER_FIREWALL_REFUSAL = "Content rules change could not be applied. Check the input, then retry.";
/** The channels added after the first release, and what a firewall from before one of them says instead. */
const NEWER_CHANNELS = [
  { channel: "voice", message: "Your firewall doesn’t check meetings and calls yet. Press Update on the Firewall page, then try again." },
  { channel: "apps", message: "Your firewall doesn’t check app actions yet. Press Update on the Firewall page, then try again." },
] as const;

function newerChannelMessage(payload: unknown): string | null {
  const parsed = contentChange.safeParse((payload as { change?: unknown } | null)?.change);
  if (!parsed.success || parsed.data.op !== "put") return null;
  const rule = parsed.data.rule;
  return NEWER_CHANNELS.find((c) => rule.channels.includes(c.channel))?.message ?? null;
}

export async function contentChangeStatus(actor: Actor, id: string) {
  const row = await ownedCommand(actor, id);
  const parsed = contentRulesSnapshot.safeParse(row.result?.data);
  const message = row.result?.message || null;
  return {
    changeId: id,
    status: row.result?.status ?? (commandIsStale(row, new Date()) ? "expired" : row.status),
    ok: row.result?.ok ?? null,
    message: (message === OLDER_FIREWALL_REFUSAL && row.action === "rules.propose" ? newerChannelMessage(row.payload) : null) ?? message,
    attemptsLeft: typeof row.result?.data?.attemptsLeft === "number" ? row.result.data.attemptsLeft : null,
    sentVia: typeof row.result?.data?.sentVia === "string" ? row.result.data.sentVia.replace(/^dev:\d+$/, "dev") : null,
    snapshot: parsed.success ? parsed.data : null,
  };
}

/** With a code: confirm the held change. Without one: cancel it. */
export async function confirmContentChange(actor: Actor, id: string, code?: string) {
  const row = await ownedCommand(actor, id);
  if (row.action !== "rules.propose" || row.result?.status !== "awaiting_code") {
    throw new ORPCError("BAD_REQUEST", { message: "This change isn’t awaiting confirmation." });
  }
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: row.mitmVmId,
    action: code ? "rules.confirm" : "rules.cancel",
    payload: { changeId: row.payload.changeId },
    secret: code ? { code } : undefined,
    requestedByUserId: actor.userId,
  });
  return { changeId: result.id };
}

/** A command the firewall answers at once, and its answer, read as `schema`. */
async function askFirewall<T>(
  actor: Actor,
  action: string,
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } },
  older: string,
  secret?: Record<string, unknown>,
  payload?: Record<string, unknown>,
): Promise<T> {
  const box = await boxFor(actor);
  const command = await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: box.id, action, payload, secret, requestedByUserId: actor.userId });
  // The row itself, not `contentChangeStatus`: the box and the permission were checked above.
  for (let i = 0; i < 25; i++) {
    const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, command.id), columns: { result: true, status: true, createdAt: true } });
    const parsed = schema.safeParse(row?.result?.data);
    if (parsed.success) return parsed.data;
    // A firewall from before this command answers it as unknown; it will not answer it otherwise.
    if (row?.result?.ok === false) throw new ORPCError("BAD_REQUEST", { message: row.result.message && action === "rules.try" && !/unknown/i.test(row.result.message) ? row.result.message : older });
    if (row && commandIsStale(row, new Date())) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ORPCError("TIMEOUT", { message: "The firewall didn’t answer. Start or update it, then refresh." });
}

export async function readContentRules(actor: Actor) {
  const [snapshot, aiOn] = await Promise.all([
    askFirewall(actor, "rules.read", contentRulesSnapshot, "Your firewall can’t store content rules yet. Update it, then try again."),
    aiFirewallOn(actor.organizationId),
  ]);
  // Whether the AI Firewall is on, which the policies use: when it is off, they stop what they cover.
  return { ...snapshot, aiOn };
}

/**
 * "Try a message": the firewall runs words, detectors and the policies on it (it holds the AI's
 * key), and answers which rule would act and each policy's probability. The message rides as the
 * command's secret part, so the database holds it only until the firewall takes it; nothing about
 * it is recorded.
 */
export async function tryContentMessage(actor: Actor, raw: ContentTryInput) {
  const { text, ...rest } = contentTryInput.parse(raw);
  return askFirewall(actor, "rules.try", contentTryResult, "Your firewall can’t try messages yet. Press Update on the Firewall page, then try again.", { text }, rest);
}

/** What the counts cover: the firewall's own page keeps texts this long too. */
export const CONTENT_COUNT_DAYS = 7;

/**
 * How often each rule acted in the last seven days, by rule id, from the per-rule counts
 * (`rule_hourly`, docs/plans/rule-metrics.md) the firewall's metadata-only lines fill. Stopped and
 * held count; a log-only rule counts what it recorded. A Send or Don't send is the same message
 * again, so it is not counted twice.
 */
export async function countContentRuleHits(actor: Actor, now = new Date()): Promise<Record<string, number>> {
  allowed(actor);
  return ruleTotals(actor.organizationId, "messages", "7d", undefined, now);
}

/**
 * The link that opens the firewall's own Content rules page: what is held now and what was stopped
 * in the last seven days, with the texts. The console only signs the intent; the texts never pass
 * through here. Owners and admins, as for the rules.
 */
export async function openContentRulesPage(actor: Actor, now: Date = new Date()): Promise<{ url: string }> {
  const box = await boxFor(actor);
  return openLink(box, { userId: actor.userId, email: actor.email ?? null, canWrite: true }, "content-rules", now);
}
