import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db, cuid } from "@/lib/db";
import { member } from "@/lib/db/schema/auth";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import type { MemberRole } from "@/lib/permissions";
import type { FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { mayApply } from "./apply-grant.server";
import { applyCodeFirewall, confirmApplyCode, forgetApplyCode, proposeApplyCode } from "./apply-code.server";
import { agentRow, applyBlockedFor, applyTemplateToAgent, asksCode, autoApproveRulesForApply, BLOCKED, freshPreview, merged, mustHaveSecrets, type SecretNames } from "./template-apply.server";

/**
 * The confirmation code for applying a template to an agent that already runs
 * (docs/features/agent-templates.md, "The confirmation code").
 *
 * A template can run scripts on the agent, so applying one to a running agent is confirmed like an
 * update: the organization's firewall sends a 6-digit code over a chat channel and checks what the
 * person types. The firewall asks the agent itself what the preview was of and writes the message
 * from that; after the right code it hands the agent a ticket for that preview and those files, and
 * the agent applies only with the ticket. This file is where the console is with that round trip.
 * It decides nothing: an agent that asks for a code does nothing without the ticket, whatever is
 * written here.
 *
 * `startTemplateApply` is the one way in, for the card's Apply and for anything else that applies a
 * template to a running agent (an approval of what an agent asked for over MCP). Creating an agent
 * from a template asks for no code.
 *
 * No code is asked in two cases, and the card says which: nobody is approved on any channel (the
 * firewall says so and hands over the ticket at once, as for an update), or the agent's software
 * does not ask for one yet.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type Code = NonNullable<VmConfigMetadata["templateCode"]>;

const STALE = "That preview is no longer current. Ask for a new one.";
const mine = (vmId: string, changeId: string) => and(eq(vmConfig.vmId, vmId), sql`${vmConfig.metadata}->'templateCode'->>'id' = ${changeId}`);

/** Writes fields of the code that is waiting, only while it is still that one. */
async function setCode(vmId: string, code: Code, fields: Partial<Code>, remove: Array<keyof Code> = []): Promise<void> {
  const next = { ...code, ...fields };
  for (const key of remove) delete next[key];
  await db.update(vmConfig).set({ metadata: merged({ templateCode: next }) }).where(mine(vmId, code.id));
}

const failed = (vmId: string, code: Code, error: string) => setCode(vmId, code, { status: "failed", error: error.slice(0, 300) }, ["checking"]);

/**
 * Apply was pressed for the preview that is shown. On an agent that asks for a code this starts the
 * code; the apply itself follows when the firewall has taken the code (`onApplyCommandResult`).
 * On an agent that does not, it applies at once, as it always did.
 */
export async function startTemplateApply(actor: Actor, input: { vmId: string; requestId: string; timeZone?: string }, options: { secretNames?: SecretNames } = {}): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentRow(actor.organizationId, input.vmId);
  const features = agent.vm.software?.features ?? null;
  // The same checks the apply makes, before a code is sent for something that cannot be applied.
  const preview = freshPreview(agent.metadata);
  if (!preview || preview.requestId !== input.requestId || preview.state !== "ok") throw new ORPCError("BAD_REQUEST", { message: STALE });
  // The template's secrets, here and only here: this is the person's own request. The apply that
  // follows a code runs inside the firewall's beat, where the firewall cannot be asked anything.
  await mustHaveSecrets(actor, agent.metadata, preview, options.secretNames);
  if (!asksCode(agent.metadata, features)) return applyTemplateToAgent(actor, input, { noCode: "old-agent" });

  const blocked = applyBlockedFor(agent.metadata, { features, status: agent.vm.status, createdAt: agent.vm.createdAt });
  if (blocked) throw new ORPCError("BAD_REQUEST", { message: BLOCKED[blocked] });
  const now = new Date();
  await applyCodeFirewall(actor.organizationId, now);

  const code: Code = { id: cuid(), previewId: preview.requestId, template: preview.template, at: now.toISOString(), byUserId: actor.userId, status: "queued", ...(input.timeZone ? { timeZone: input.timeZone } : {}) };
  // Only over the preview it confirms: one that was cancelled or applied meanwhile gets no code.
  const taken = await db
    .update(vmConfig)
    .set({ metadata: merged({ templateCode: code }) })
    .where(and(eq(vmConfig.vmId, input.vmId), sql`${vmConfig.metadata}->'templatePreview'->>'requestId' = ${preview.requestId}`))
    .returning({ id: vmConfig.id });
  if (!taken.length) throw new ORPCError("BAD_REQUEST", { message: STALE });
  // The firewall keeps one change waiting for an agent, so the earlier one ends there by itself.
  try {
    const autoApprove = await autoApproveRulesForApply(actor.organizationId, agent.vm, agent.metadata, preview);
    await proposeApplyCode({ organizationId: actor.organizationId, userId: actor.userId, changeId: code.id, agents: [{ vmId: agent.vm.id, ref: preview.requestId, autoApprove }], now });
  } catch (error) {
    await db.update(vmConfig).set({ metadata: merged({}, ["templateCode"]) }).where(mine(input.vmId, code.id));
    throw error;
  }
}

/** The person typed the code. The firewall checks it; its answer arrives in `onApplyCommandResult`. */
export async function confirmTemplateCode(actor: Actor, input: { vmId: string; code: string }): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentRow(actor.organizationId, input.vmId);
  const code = agent.metadata.templateCode;
  if (!code || code.status !== "awaiting_code" || (code.expiresAt && new Date(code.expiresAt).getTime() < Date.now())) throw new ORPCError("BAD_REQUEST", { message: "No apply is waiting for a code. Apply again to get a new one." });
  // Marked before the code is sent: written after, it could land on top of the firewall's answer.
  await setCode(input.vmId, code, { checking: true });
  try {
    await confirmApplyCode({ organizationId: actor.organizationId, userId: actor.userId, changeId: code.id, vmId: input.vmId, code: input.code });
  } catch (error) {
    await setCode(input.vmId, code, {}, ["checking"]);
    throw error;
  }
}

/** Drops the code and keeps the preview: the person closed the dialog, or read why it did not go through. */
export async function cancelTemplateCode(actor: Actor, vmId: string): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentRow(actor.organizationId, vmId);
  const code = agent.metadata.templateCode;
  if (!code) return;
  await db.update(vmConfig).set({ metadata: merged({}, ["templateCode"]) }).where(mine(vmId, code.id));
  await forgetApplyCode(actor.organizationId, vmId, code, actor.userId);
}

/**
 * The firewall took the code, or had nobody to send one to: the apply goes on, as the person who
 * pressed Apply, if they may still apply. If it cannot (the preview grew too old while the code was
 * typed, the template was deleted), the card says why and nothing is applied.
 */
async function goOn(organizationId: string, vmId: string, code: Code, tofu: boolean): Promise<void> {
  const [who] = await db.select({ role: member.role }).from(member).where(and(eq(member.organizationId, organizationId), eq(member.userId, code.byUserId))).limit(1);
  const memberRole = who?.role as MemberRole | undefined;
  if (!memberRole || !mayApply(memberRole)) return failed(vmId, code, "The person who asked can no longer apply templates here. Nothing was applied.");
  try {
    await applyTemplateToAgent({ userId: code.byUserId, organizationId, memberRole }, { vmId, requestId: code.previewId, ...(code.timeZone ? { timeZone: code.timeZone } : {}) }, tofu ? { noCode: "nobody" } : {});
  } catch (error) {
    const why = (error instanceof ORPCError && error.message ? error.message : "The apply couldn’t be started. Ask for a new preview and apply again.").slice(0, 300);
    await failed(vmId, code, why);
    // The apply takes the code away with the preview before it can still fail (the grant), and puts
    // only the preview back. The reason is put back with it, so the card does not look as if it worked.
    await db
      .update(vmConfig)
      .set({ metadata: merged({ templateCode: { ...code, status: "failed", error: why, checking: undefined } }) })
      .where(and(eq(vmConfig.vmId, vmId), sql`${vmConfig.metadata}->'templatePreview'->>'requestId' = ${code.previewId}`, sql`not (${vmConfig.metadata} ? 'templateCode')`, sql`(not (${vmConfig.metadata} ? 'templateApplying') or (${vmConfig.metadata}->'templateApplying' ? 'cancelledAt'))`));
  }
}

/** The firewall's answer to `apply.propose` and `apply.confirm` (`firewall.rpc.ts` sends `apply.` results here). */
export async function onApplyCommandResult(box: { id: string; organizationId: string }, row: FirewallCommandRow): Promise<void> {
  if (row.action !== "apply.propose" && row.action !== "apply.confirm") return;
  const result = (row.result ?? {}) as { status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  // From the command, not the result: a handler that threw reports no data at all.
  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  const first = Array.isArray(row.payload.agents) ? (row.payload.agents[0] as { vmId?: unknown } | undefined)?.vmId : row.payload.vmId;
  if (!changeId || typeof first !== "string") return;
  const [found] = await db
    .select({ metadata: vmConfig.metadata })
    .from(vm)
    .innerJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, first), eq(vm.organizationId, box.organizationId)))
    .limit(1);
  const code = found?.metadata?.templateCode;
  // Cancelled, replaced or applied meanwhile: an answer about a change nobody waits for.
  if (!code || code.id !== changeId || code.status === "failed") return;

  switch (result.status) {
    case "applied":
      return goOn(box.organizationId, first, code, data.tofu === true);
    case "awaiting_code":
      return setCode(first, code, {
        status: "awaiting_code",
        ...(typeof data.summary === "string" ? { summary: data.summary.slice(0, 600) } : {}),
        ...(typeof data.sentVia === "string" ? { sentVia: data.sentVia.slice(0, 120) } : {}),
        ...(typeof data.expiresAt === "string" ? { expiresAt: data.expiresAt } : {}),
        ...(typeof data.attemptsLeft === "number" ? { attemptsLeft: data.attemptsLeft } : {}),
      });
    case "invalid_code": {
      const left = typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
      if (left <= 0) return failed(first, code, "Too many wrong codes. Apply again to get a new one.");
      return setCode(first, code, { attemptsLeft: left }, ["checking"]);
    }
    case "expired":
      return failed(first, code, "The code expired. Apply again to get a new one.");
    default:
      return failed(first, code, result.message || "Your firewall couldn’t ask you to confirm. Try again.");
  }
}
