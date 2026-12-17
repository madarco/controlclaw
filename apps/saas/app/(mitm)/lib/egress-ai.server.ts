import "server-only";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { describeQuestions, inlineQuestions, reviewQuestions } from "@/lib/firewall/ai-questions";
import { db } from "@/lib/db";
import { egressAiSettings } from "@/lib/db/schema/mitm";
import { llmCredential } from "@/lib/db/schema/llm";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { emit } from "@/lib/events";
import { catalogEntry, isIncluded } from "@/app/(llm)/lib/llm.schema";
import { INCLUDED_REVIEW_MODELS } from "@/app/(llm)/lib/included-ai";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import { findOrgMitmBox, queueFirewallCommand } from "./firewall-commands.server";
import { firewallFalseAlarms, firewallRecentDismissals, listAiFalseAlarms } from "./ai-false-alarms.server";
import { firewallAgentContext } from "./ai-review-context.server";
import {
  AI_REVIEW_DEFAULT_PROVIDERS,
  DEFAULT_AI_REVIEW_MODEL,
  isAiReviewProvider,
  type EgressAiCredentialOption,
  type EgressAiView,
  type UpdateEgressAiInstructionsInput,
  type UpdateEgressAiSettingsInput,
} from "./egress-ai.schema";

/**
 * Settings for the firewall's AI review. The control plane only stores them; the firewall reads
 * them with the egress rules (`/api/vm-agent/egress-rules` → `ai`) and calls the model itself with
 * the org's own key, which never leaves the firewall.
 */

/**
 * The AI settings, shaped for the mitm-agent (`/api/vm-agent/egress-rules` → `ai`), or null when
 * both halves are off. Only an active credential counts: a pending or failed one is not on the
 * firewall yet. `checks` is the AI Firewall (the per-request check, AI approval, and the Messages
 * rules' AI, docs/features/content-rules.md); `log_review` is AI Log Review.
 *
 * `split` says the firewall runs the two apart (`ai_log_review` on its beat). An older one reads
 * any block as "everything on", so it gets one only when the AI Firewall is on, as before the split
 * (docs/plans/ai-log-review-split.md). `firewall`: the caller is the firewall, which alone gets
 * `recent_dismissals`.
 */
export async function firewallAiSettings(organizationId: string, opts: { split?: boolean; firewall?: boolean } = {}) {
  const [row] = await db
    .select({ s: egressAiSettings, provider: llmCredential.provider, state: llmCredential.state })
    .from(egressAiSettings)
    .leftJoin(llmCredential, eq(llmCredential.id, egressAiSettings.credentialId))
    .where(eq(egressAiSettings.organizationId, organizationId));
  if (!row || !row.s.credentialId || row.state !== "active" || !row.provider) return null;
  const sent = opts.split ? row.s.enabled || row.s.logReviewEnabled : row.s.enabled;
  if (!sent) return null;
  // The owner's false alarms, a hint for the review and the scan; left out when there are none.
  // The investigation's recent dismissals go to the firewall only: an agent box never reads them.
  const [falseAlarms, agents, dismissed] = row.s.logReviewEnabled
    ? await Promise.all([firewallFalseAlarms(organizationId), firewallAgentContext(organizationId), opts.firewall ? firewallRecentDismissals(organizationId) : []])
    : [[], [], []];
  return {
    credential_id: row.s.credentialId,
    provider: row.provider,
    model: row.s.model,
    checks: row.s.enabled,
    log_review: row.s.logReviewEnabled,
    daily_call_cap: row.s.dailyCallCap,
    scan_interval_hours: row.s.scanIntervalHours,
    auto_approve_per_hour: row.s.autoApprovePerHour,
    // The owner's words for the AI. The firewall puts them in its questions, not in the state.
    request_instructions: row.s.requestInstructions,
    review_instructions: row.s.reviewInstructions,
    ...(falseAlarms.length ? { false_alarms: falseAlarms } : {}),
    // What the investigation dismissed in the last day, a hint so the review stops raising it again.
    ...(dismissed.length ? { recent_dismissals: dismissed } : {}),
    // What each agent is set up to reach, so the review expects it (docs/plans/ai-log-review-agent.md).
    ...(agents.length ? { agents } : {}),
  };
}

/**
 * AI Log Review's provider and model when it is on with a key the firewall holds, else null. The
 * investigation's gate (docs/plans/ai-log-review-agent.md): one query, without the rest of the block.
 */
export async function logReviewModel(organizationId: string): Promise<{ provider: string; model: string } | null> {
  const [row] = await db
    .select({ on: egressAiSettings.logReviewEnabled, model: egressAiSettings.model, provider: llmCredential.provider, state: llmCredential.state })
    .from(egressAiSettings)
    .innerJoin(llmCredential, eq(llmCredential.id, egressAiSettings.credentialId))
    .where(eq(egressAiSettings.organizationId, organizationId));
  return row?.on && row.state === "active" ? { provider: row.provider, model: row.model } : null;
}

/** Whether the AI Firewall is on with a key the firewall holds: what the Messages rules' AI needs. */
export async function aiFirewallOn(organizationId: string): Promise<boolean> {
  return (await firewallAiSettings(organizationId))?.checks === true;
}

function canManage(role: string): boolean {
  return hasPermission(role as MemberRole, "manageEgressRules");
}

async function usableCredentials(organizationId: string): Promise<EgressAiCredentialOption[]> {
  const rows = await db.query.llmCredential.findMany({
    where: and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.state, "active")),
    columns: { id: true, provider: true, hint: true },
  });
  const out: EgressAiCredentialOption[] = [];
  for (const r of rows) {
    if (!isAiReviewProvider(r.provider)) continue;
    out.push({ id: r.id, provider: r.provider, name: catalogEntry(r.provider).name, hint: r.hint, defaultModel: DEFAULT_AI_REVIEW_MODEL[r.provider] });
  }
  // The AI Gateway (Jev) first: it is the one made for this. The org's own gateway key, then the
  // plan's included tokens. Ties broken by id so the order — and so the pre-selected option on
  // the card — is the same on every render.
  const rank = (p: string) => (p === "vercel_gateway" ? 2 : p === "controlclaw_included" ? 1 : 0);
  return out.sort((a, b) => rank(b.provider) - rank(a.provider) || a.id.localeCompare(b.id));
}

/**
 * The questions as the firewall asks them, with no owner text. Built from the firewall's own code so
 * the card cannot drift from what is really asked. The host choice is shown with two example hosts;
 * on the firewall it lists the hosts in the batch.
 */
const QUESTIONS = {
  request: describeQuestions(inlineQuestions()),
  review: describeQuestions(reviewQuestions(["api.github.com", "paste.example"])),
};

/** The org's people, for AI Log Review's Notify picker. */
async function orgMembers(organizationId: string): Promise<EgressAiView["members"]> {
  const rows = await db
    .select({ userId: member.userId, role: member.role, name: user.name, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, organizationId))
    .orderBy(asc(user.email));
  return rows.map((r) => ({ userId: r.userId, role: r.role, name: r.name || r.email, email: r.email }));
}

/** The org's agents, for the review history picker. */
async function orgAgents(organizationId: string): Promise<Array<{ id: string; name: string }>> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), eq(vm.secured, true), ne(vm.status, "deleting")),
    columns: { id: true, name: true },
    with: { config: { columns: { metadata: true } } },
    orderBy: [asc(vm.createdAt)],
  });
  return rows.map((r) => ({ id: r.id, name: r.config?.metadata?.displayName || r.name }));
}

export async function loadEgressAiView(organizationId: string, memberRole: string): Promise<EgressAiView> {
  const manage = canManage(memberRole);
  const [row, credentials, box, scan, agents, members, falseAlarms] = await Promise.all([
    db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, organizationId) }),
    usableCredentials(organizationId),
    findOrgMitmBox(organizationId),
    db.query.firewallCommand.findFirst({
      where: and(eq(firewallCommand.organizationId, organizationId), eq(firewallCommand.action, "ai.scan")),
      orderBy: [desc(firewallCommand.createdAt)],
      columns: { status: true, result: true, createdAt: true },
    }),
    orgAgents(organizationId),
    // Owners and admins pick who is told; a member sees only the count, not the others' addresses.
    manage ? orgMembers(organizationId) : Promise.resolve([]),
    listAiFalseAlarms(organizationId),
  ]);
  const first = credentials[0];
  // A saved key that is gone (removed, or not active) means the review is not running, whatever
  // the switch was: show it off, with the first usable key picked, as the firewall sees it.
  const saved = row?.credentialId ? credentials.find((c) => c.id === row.credentialId) : undefined;
  const notify = {
    logReviewNotify: row?.logReviewNotify ?? "admins",
    logReviewNotifyUserIds: row?.logReviewNotifyUserIds ?? [],
    // Low findings are never emailed: a `low` saved before that reads as medium.
    logReviewNotifyMinSeverity: row?.logReviewNotifyMinSeverity === "high" ? "high" : "medium",
  } as const;
  return {
    canManage: manage,
    settings: row && saved
      ? {
          enabled: row.enabled,
          logReviewEnabled: row.logReviewEnabled,
          ...notify,
          credentialId: saved.id,
          model: row.model,
          dailyCallCap: row.dailyCallCap,
          scanIntervalHours: row.scanIntervalHours,
          autoApprovePerHour: row.autoApprovePerHour,
          requestInstructions: row.requestInstructions,
          reviewInstructions: row.reviewInstructions,
        }
      : {
          enabled: false,
          logReviewEnabled: false,
          ...notify,
          credentialId: first?.id ?? null,
          model: first?.defaultModel ?? DEFAULT_AI_REVIEW_MODEL.vercel_gateway,
          dailyCallCap: row?.dailyCallCap ?? 5000,
          scanIntervalHours: row?.scanIntervalHours ?? 6,
          autoApprovePerHour: row?.autoApprovePerHour ?? 30,
          requestInstructions: row?.requestInstructions ?? null,
          reviewInstructions: row?.reviewInstructions ?? null,
        },
    questions: QUESTIONS,
    agents,
    members,
    splitSupported: box?.access?.aiLogReview === true,
    historyAvailable: box?.access?.aiReview === true,
    credentials,
    hasFirewall: !!box,
    lastScan: scan ? { status: scan.status, message: scan.result?.message ?? null, at: scan.createdAt.toISOString() } : null,
    falseAlarms,
  };
}

export async function saveEgressAiSettings(organizationId: string, actor: { userId: string; memberRole: string }, raw: UpdateEgressAiSettingsInput): Promise<EgressAiView> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  // AI Log Review's fields are optional, for an MCP client written before the split: what it leaves
  // out keeps its saved value (or the column default on a first save).
  const saved = await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, organizationId) });
  const input = {
    ...raw,
    logReviewEnabled: raw.logReviewEnabled ?? saved?.logReviewEnabled ?? true,
    logReviewNotify: raw.logReviewNotify ?? saved?.logReviewNotify ?? "admins",
    logReviewNotifyUserIds: raw.logReviewNotifyUserIds ?? saved?.logReviewNotifyUserIds ?? [],
    // Low findings are never emailed, so `low` (still accepted from older MCP clients) is saved as medium.
    logReviewNotifyMinSeverity: (raw.logReviewNotifyMinSeverity ?? saved?.logReviewNotifyMinSeverity) === "high" ? ("high" as const) : ("medium" as const),
  };
  if (input.credentialId) {
    const cred = await db.query.llmCredential.findFirst({
      where: and(eq(llmCredential.id, input.credentialId), eq(llmCredential.organizationId, organizationId)),
      columns: { provider: true, state: true },
    });
    if (!cred || cred.state === "removed") throw new ORPCError("NOT_FOUND", { message: "That model provider is not set up." });
    if (!isAiReviewProvider(cred.provider)) throw new ORPCError("BAD_REQUEST", { message: `${catalogEntry(cred.provider).name} cannot be used for the AI review.` });
    if (isIncluded(cred.provider) && !INCLUDED_REVIEW_MODELS.some((m) => m.id === input.model)) {
      throw new ORPCError("BAD_REQUEST", { message: `The included AI tokens cover these models: ${INCLUDED_REVIEW_MODELS.map((m) => m.id).join(", ")}.` });
    }
  } else if (input.enabled || input.logReviewEnabled) {
    throw new ORPCError("BAD_REQUEST", { message: "Pick a model provider to turn the AI on." });
  }
  // Only the org's own people can be emailed; the list is kept only for `members`. People who have
  // left since they were picked are dropped first. If nobody is left, findings go to the owners and
  // admins instead: a save that only flips a switch resends the list and must not fail on it, and
  // a list that emptied by itself must not quietly stop every email. An empty pick is refused.
  let notify = input.logReviewNotify;
  let notifyUserIds: string[] = [];
  if (notify === "members") {
    const ids = [...new Set(input.logReviewNotifyUserIds)];
    if (!ids.length) throw new ORPCError("BAD_REQUEST", { message: "Pick at least one person to notify, or choose Nobody." });
    const known = await db.select({ userId: member.userId }).from(member).where(and(eq(member.organizationId, organizationId), inArray(member.userId, ids)));
    const members = new Set(known.map((k) => k.userId));
    notifyUserIds = ids.filter((id) => members.has(id));
    if (!notifyUserIds.length) notify = "admins";
  }
  const set = { ...input, logReviewNotify: notify, logReviewNotifyUserIds: notifyUserIds };
  const values = { ...set, organizationId };
  await db.insert(egressAiSettings).values(values).onConflictDoUpdate({ target: egressAiSettings.organizationId, set });
  await emit({
    type: "egress.ai_settings_updated",
    organizationId,
    actorUserId: actor.userId,
    payload: {
      enabled: input.enabled,
      logReviewEnabled: input.logReviewEnabled,
      logReviewNotify: notify,
      logReviewNotifyCount: notifyUserIds.length,
      logReviewNotifyMinSeverity: input.logReviewNotifyMinSeverity,
      model: input.model,
      dailyCallCap: input.dailyCallCap,
      scanIntervalHours: input.scanIntervalHours,
      autoApprovePerHour: input.autoApprovePerHour,
      ...instructionsChanged(input),
    },
  });
  return loadEgressAiView(organizationId, actor.memberRole);
}

/** What the audit event says about the owner's text: that it changed and how long it is, not the words. */
function instructionsChanged(input: { requestInstructions?: string | null; reviewInstructions?: string | null }) {
  return {
    ...(input.requestInstructions !== undefined ? { requestInstructionsLength: input.requestInstructions?.length ?? 0 } : {}),
    ...(input.reviewInstructions !== undefined ? { reviewInstructionsLength: input.reviewInstructions?.length ?? 0 } : {}),
  };
}

/**
 * Change only the owner's instructions. No confirmation code: they steer the AI review, which is a
 * second check on rules that already let the traffic through or ask a person, and the control plane
 * can already switch that review off. They never change what the model is shown.
 */
export async function saveEgressAiInstructions(organizationId: string, actor: { userId: string; memberRole: string }, input: UpdateEgressAiInstructionsInput): Promise<EgressAiView> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const set = {
    ...(input.requestInstructions !== undefined ? { requestInstructions: input.requestInstructions } : {}),
    ...(input.reviewInstructions !== undefined ? { reviewInstructions: input.reviewInstructions } : {}),
  };
  // A settings row is a person's answer to "should the review run" (`ensureAiReviewDefault`), so
  // writing instructions must not create one with the review switched off.
  const [row] = await db.update(egressAiSettings).set(set).where(eq(egressAiSettings.organizationId, organizationId)).returning({ organizationId: egressAiSettings.organizationId });
  if (!row) throw new ORPCError("PRECONDITION_FAILED", { message: "Save the AI review settings first (switch it on or off), then add instructions." });
  await emit({ type: "egress.ai_settings_updated", organizationId, actorUserId: actor.userId, payload: instructionsChanged(input) });
  return loadEgressAiView(organizationId, actor.memberRole);
}

/**
 * The link that opens one agent's review history on the firewall, in an enrolled browser
 * (`/__cc/doctor/ai-review/`). `runId` opens that run, a finding's id.
 */
export async function openAiReviewHistory(
  organizationId: string,
  actor: { userId: string; memberRole: string; email: string | null },
  input: { vmId: string; runId?: string },
): Promise<{ url: string }> {
  if (!hasPermission(actor.memberRole as MemberRole, "viewActivity")) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const box = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
  });
  if (!box) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  const { url } = await openLink(box, { userId: actor.userId, email: actor.email, canWrite: false }, "ai-review");
  return { url: input.runId ? `${url}&run=${encodeURIComponent(input.runId)}` : url };
}

/**
 * Turn the AI review on for an organisation that has never said what it wants.
 *
 * The review is what makes the firewall a firewall rather than a log, so it is on unless someone
 * turns it off — and the settings row is exactly that statement. A row means a person opened the
 * card and saved something, including saving it switched off, so a row of any kind is left alone.
 * No row and a usable key means nobody has been asked yet, and the safe answer is on.
 *
 * Runs on the firewall's heartbeat rather than at sign-up, because an organisation has no key to
 * review with until its firewall is up: the plan's included AI tokens arrive on that same beat
 * (`onFirewallBeat`). One primary-key lookup per beat, and once the row exists that is all it is.
 */
export async function ensureAiReviewDefault(box: { organizationId: string }): Promise<void> {
  const organizationId = box.organizationId;
  const existing = await db.query.egressAiSettings.findFirst({
    where: eq(egressAiSettings.organizationId, organizationId),
    columns: { organizationId: true },
  });
  if (existing) return;
  // Only a gateway credential, and only ever Jev on it: the org's own AI Gateway key first, then
  // the plan's included tokens. Never one of the org's own OpenAI/Anthropic/Google keys — those
  // are bought for the agents, and switching the review on against one would spend a customer's
  // money on something nobody asked for. An org holding only those is left to choose on the card.
  const byDefault: readonly string[] = AI_REVIEW_DEFAULT_PROVIDERS;
  const pick = (await usableCredentials(organizationId)).find((c) => byDefault.includes(c.provider));
  if (!pick) return; // nothing to review with yet; the next beat asks again
  const [written] = await db
    .insert(egressAiSettings)
    .values({ organizationId, enabled: true, credentialId: pick.id, model: pick.defaultModel })
    .onConflictDoNothing()
    .returning({ organizationId: egressAiSettings.organizationId });
  if (!written) return; // two beats raced; the other one wrote the row and emitted
  await emit({
    type: "egress.ai_settings_updated",
    organizationId,
    payload: { enabled: true, model: pick.defaultModel, provider: pick.provider, byDefault: true },
  });
}

/** Ask the firewall to scan everything it has on disk now, instead of waiting for the interval. */
export async function requestAiScan(organizationId: string, actor: { userId: string; memberRole: string }): Promise<{ id: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const settings = await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, organizationId) });
  if (!settings?.logReviewEnabled) throw new ORPCError("BAD_REQUEST", { message: "Turn AI Log Review on first." });
  const box = await findOrgMitmBox(organizationId);
  if (!box) throw new ORPCError("PRECONDITION_FAILED", { message: "This organization has no firewall yet." });
  return queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "ai.scan", requestedByUserId: actor.userId });
}
