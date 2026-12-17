import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db, cuid } from "@/lib/db";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { agentBatch, agentBatchItem } from "@/lib/db/schema/agent-batch";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { doctorCredentialChoices } from "@/app/(doctor)/lib/doctor.server";
import { doctorModelsForCli } from "@/app/(doctor)/lib/doctor.schema";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import { mayApply } from "./apply-grant.server";
import { merged } from "./template-apply.server";
import { templateOf } from "./system-templates";
import {
  CHECK_REPORT_DAYS,
  CHECK_MAX_AGENTS,
  findingText,
  type BatchCheckView,
  type CheckAskView,
  type CheckCredential,
  type CheckProbe,
  type CheckResultView,
  type CheckUnavailable,
  type TemplateCheckView,
  type TemplateChecksBeat,
} from "./template-check.schema";

/**
 * Testing an agent after a template was applied (docs/features/agent-templates.md, "Testing an
 * agent"; plan in docs/plans/template-ai-sessions.md).
 *
 * The test runs on the organization's firewall: Claude Code with one read-only tool, shut in, no
 * key of the provider in its hands. This file is where the console is with it and decides nothing
 * about what a test may do:
 *
 * - a person asks (an owner or admin, on the agent's Template card or once for a batch), and the
 *   console queues `tplcheck.propose` with ids only;
 * - the firewall asks for a confirmation code the first time with a kind of credential, and for
 *   none after that; the code dialog here only carries what the person types;
 * - the result comes back on the firewall's heartbeat as a state, a verdict and findings from
 *   fixed lists. The report's sentences stay on the firewall and are read there.
 *
 * Nothing is kept in a table: the request and the latest result are in the agent's
 * `vm_config.metadata`, like the rest of what the console knows about an agent's template.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type Ask = NonNullable<VmConfigMetadata["templateCheckAsk"]>;
type Stored = NonNullable<VmConfigMetadata["templateCheck"]>;

/** An agent that answers a test's questions (rust/bins/vm-agent, `templates_check`). */
export const CHECK_AGENT_FEATURE = "templates_check";
/** The credentials a test can use: Claude Code runs with these, and with no other. */
const CHECK_PROVIDERS = ["anthropic", "controlclaw_included", "vercel_gateway"];
const LEFT_OUT: Record<string, string> = {
  unknown: "Your firewall doesn’t know this agent yet. Try again in a minute.",
  "no-template": "The agent says it has no template applied, so there is nothing to test.",
  unreachable: "Your firewall couldn’t ask the agent about its template. Check that the agent is running and up to date.",
  busy: "A test of this agent is already waiting or running.",
  recent: "This agent was tested less than 10 minutes ago. Try again in a few minutes.",
  limit: "Your firewall has reached its limit of tests for today. Try again tomorrow.",
};

const withAsk = (changeId: string) => sql`${vmConfig.metadata}->'templateCheckAsk'->>'id' = ${changeId}`;

/** The credentials and models a test can be run with. */
export async function checkCredentials(organizationId: string): Promise<CheckCredential[]> {
  const all = await doctorCredentialChoices(organizationId);
  return all
    .filter((c) => CHECK_PROVIDERS.includes(c.provider) && c.clis.includes("claude"))
    .map((c) => ({ id: c.id, label: c.label, models: doctorModelsForCli(c, "claude").filter((m) => c.provider === "anthropic" || m.id.startsWith("anthropic/")) }))
    .filter((c) => c.models.length > 0);
}

/** Why the organization's firewall cannot run a test now, or null. */
async function firewallProblem(organizationId: string, now: Date): Promise<{ box: NonNullable<Awaited<ReturnType<typeof findOrgMitmBox>>> | null; why: CheckUnavailable | null }> {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running" || !box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) return { box: null, why: "firewall-off" };
  if (box.updateState?.templateCheck !== true) return { box, why: "firewall-old" };
  return { box, why: null };
}

/** Whether this agent has a template that was applied, and so something to test. */
function hasAppliedTemplate(metadata: VmConfigMetadata | null | undefined): boolean {
  return !!metadata?.template && metadata.templateRun?.state === "applied" && metadata.templateRun.template === metadata.template;
}

function agentProblem(row: { status: string; software: { features?: string[] } | null; metadata: VmConfigMetadata | null }): CheckUnavailable | null {
  if (!hasAppliedTemplate(row.metadata)) return "no-template";
  if (row.status !== "running") return "not-running";
  if (!row.software?.features?.includes(CHECK_AGENT_FEATURE)) return "agent-old";
  return null;
}

/** How long the firewall has to answer a request before the card stops waiting for it. Its command expires sooner. */
const ASK_ANSWER_MS = 3 * 60_000;

/**
 * The request as the card shows it. One the firewall never answered (it restarted, or dropped out)
 * and a code nobody typed in time read as "not tested", with a Close, so nothing waits for ever.
 */
function askView(ask: Ask | undefined, now: Date): CheckAskView | null {
  if (!ask) return null;
  const base = { summary: ask.summary ?? null, sentVia: ask.sentVia ?? null, expiresAt: ask.expiresAt ?? null, attemptsLeft: ask.attemptsLeft ?? null, checking: ask.checking === true, error: ask.error ?? null };
  if (ask.status === "queued" && now.getTime() - new Date(ask.at).getTime() > ASK_ANSWER_MS) return { ...base, status: "failed", checking: false, error: "Your firewall didn’t answer. Check it on the Firewall page, then try again." };
  if (ask.status === "awaiting_code" && !ask.checking && ask.expiresAt && new Date(ask.expiresAt).getTime() < now.getTime()) return { ...base, status: "failed", error: "The code expired. Ask for the test again to get a new one." };
  return { ...base, status: ask.status };
}

/** The template was applied after the agent's last test, or it was never tested. */
function untested(metadata: VmConfigMetadata | null | undefined): boolean {
  const last = metadata?.templateCheck;
  const appliedAt = metadata?.templateRun?.at ?? null;
  return !last || (!!appliedAt && new Date(appliedAt).getTime() > new Date(last.at).getTime());
}

/**
 * How long the console goes on believing a test is on its way with no word from the firewall. A
 * running test ends within ten minutes; one waiting its turn can wait behind a batch of 25. After
 * that the firewall was replaced or lost its record, and the card offers the test again.
 */
const RUNNING_ANSWER_MS = 20 * 60_000;
const QUEUED_ANSWER_MS = 5 * 60 * 60_000;

/** The state the card shows: a test nothing was heard of for too long is `lost`. */
function shownState(stored: Stored, now: Date): Stored["state"] | "lost" {
  const age = now.getTime() - new Date(stored.at).getTime();
  if ((stored.state === "running" && age > RUNNING_ANSWER_MS) || (stored.state === "queued" && age > QUEUED_ANSWER_MS)) return "lost";
  return stored.state;
}

function resultView(metadata: VmConfigMetadata, now: Date): CheckResultView | null {
  const stored = metadata.templateCheck;
  if (!stored) return null;
  const template = templateOf(metadata, metadata.template);
  const title = (step: string | null) => (step ? (template?.steps.find((s) => s.id === step)?.title ?? step) : null);
  return {
    checkId: stored.checkId,
    at: stored.at,
    state: shownState(stored, now),
    verdict: stored.verdict,
    model: stored.model,
    reportKept: now.getTime() - new Date(stored.at).getTime() < CHECK_REPORT_DAYS * 86_400_000,
    findings: stored.findings.map((f) => ({ text: findingText({ probe: f.probe as CheckProbe, status: f.status }, title(f.step)), status: f.status })),
    noCode: stored.noCode === true,
  };
}

async function agentRows(organizationId: string, vmIds: string[]) {
  if (!vmIds.length) return [];
  return db
    .select({ id: vm.id, name: vm.name, status: vm.status, software: vm.software, metadata: vmConfig.metadata })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(inArray(vm.id, vmIds), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")));
}

/** What the Template card shows about testing this agent. */
export async function templateCheckView(organizationId: string, vmId: string, memberRole: MemberRole | null | undefined, now = new Date()): Promise<TemplateCheckView> {
  const [row] = await agentRows(organizationId, [vmId]);
  if (!row) throw new ORPCError("NOT_FOUND");
  const metadata = row.metadata ?? {};
  const may = !!memberRole && mayApply(memberRole);
  const has = hasAppliedTemplate(metadata);
  const last = resultView(metadata, now);
  // The request and its code are for whoever can act on them: a member sees the result, not the dialog.
  const empty = { hasTemplate: has, canStart: false, credentials: [], ask: may ? askView(metadata.templateCheckAsk, now) : null, last, canOpenReport: !!last && last.reportKept };
  const suggest = has && untested(metadata);
  if (!may || !has) return { ...empty, unavailable: has ? null : "no-template", suggest: suggest && may };
  const [firewall, credentials] = await Promise.all([firewallProblem(organizationId, now), checkCredentials(organizationId)]);
  const unavailable = agentProblem(row) ?? firewall.why ?? (credentials.length ? null : "no-credential");
  return { ...empty, canStart: !unavailable, unavailable, credentials, suggest };
}

/** The agents of a batch, and whether they can be tested with one question. Owners and admins only. */
export async function batchCheckView(actor: Actor, batchId: string, now = new Date()): Promise<BatchCheckView> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const rows = await batchAgents(actor.organizationId, batchId);
  const [firewall, credentials] = await Promise.all([firewallProblem(actor.organizationId, now), checkCredentials(actor.organizationId)]);
  // Offered: the agents that can be tested and were not, since their template was applied.
  const ready = rows.filter((r) => !agentProblem(r) && !r.metadata?.templateCheckAsk && untested(r.metadata));
  // The batch's request, from an agent that still waits on it rather than one the firewall left out.
  const ofBatch = rows.filter((r) => r.metadata?.templateCheckAsk?.batchId === batchId);
  const asking = ofBatch.find((r) => r.metadata?.templateCheckAsk?.status !== "failed") ?? ofBatch[0];
  const unavailable = firewall.why ?? (credentials.length ? null : "no-credential");
  return {
    ready: ready.length,
    now: Math.min(ready.length, CHECK_MAX_AGENTS),
    canStart: ready.length > 0 && !unavailable,
    unavailable: ready.length > 0 ? unavailable : null,
    credentials,
    ask: askView(asking?.metadata?.templateCheckAsk, now),
    askVmId: asking?.id ?? null,
    agents: rows.map((r) => {
      const asked = askView(r.metadata?.templateCheckAsk, now);
      // An agent the firewall left out is not waiting: its row says why, by name.
      if (asked?.status === "failed") return { vmId: r.id, name: r.name, state: "left" as const, verdict: null, reason: asked.error ?? "Your firewall didn’t start a test of this agent." };
      if (asked) return { vmId: r.id, name: r.name, state: "asking" as const, verdict: null };
      const stored = r.metadata?.templateCheck;
      return { vmId: r.id, name: r.name, state: stored ? shownState(stored, now) : ("none" as const), verdict: stored?.verdict ?? null };
    }),
  };
}

async function batchAgents(organizationId: string, batchId: string) {
  const items = await db
    .select({ vmId: agentBatchItem.vmId })
    .from(agentBatchItem)
    .innerJoin(agentBatch, eq(agentBatch.id, agentBatchItem.batchId))
    .where(and(eq(agentBatchItem.batchId, batchId), eq(agentBatch.organizationId, organizationId)));
  return agentRows(organizationId, items.flatMap((i) => (i.vmId ? [i.vmId] : [])));
}

/**
 * A person asked for a test of these agents. The firewall is told which agents, which credential
 * and which model, by id; it asks each agent what template it has, and decides about the code.
 */
async function startChecks(actor: Actor, input: { vmIds: string[]; credentialId: string; model: string; batchId?: string }, now = new Date()): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const { box, why } = await firewallProblem(actor.organizationId, now);
  if (!box || why === "firewall-off") throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t responding, and tests run on it. Check it on the Firewall page." });
  if (why === "firewall-old") throw new ORPCError("BAD_REQUEST", { message: "Update your firewall first, on the Firewall page: its software cannot test an agent yet." });
  const credential = (await checkCredentials(actor.organizationId)).find((c) => c.id === input.credentialId);
  if (!credential || !credential.models.some((m) => m.id === input.model)) throw new ORPCError("BAD_REQUEST", { message: "Choose an Anthropic key or your included AI tokens, and one of the models offered: a test runs with Claude Code." });
  const rows = (await agentRows(actor.organizationId, input.vmIds)).filter((r) => !agentProblem(r)).slice(0, CHECK_MAX_AGENTS);
  if (!rows.length) throw new ORPCError("BAD_REQUEST", { message: "None of these agents can be tested now: an agent needs a template that was applied, to be running, and up-to-date software." });
  const ask: Ask = { id: cuid(), at: now.toISOString(), byUserId: actor.userId, credentialId: input.credentialId, model: input.model, status: "queued", ...(input.batchId ? { batchId: input.batchId } : {}) };
  const ids = rows.map((r) => r.id);
  // The firewall keeps one request waiting for its code: a new one takes its place. Whoever has the
  // earlier one's dialog open is told so, instead of typing a code that no longer works.
  const earlier = await db
    .select({ vmId: vmConfig.vmId, ask: sql<Ask>`${vmConfig.metadata}->'templateCheckAsk'` })
    .from(vmConfig)
    .innerJoin(vm, eq(vm.id, vmConfig.vmId))
    .where(and(eq(vm.organizationId, actor.organizationId), sql`${vmConfig.metadata}->'templateCheckAsk'->>'status' = 'awaiting_code'`));
  for (const old of earlier) {
    if (ids.includes(old.vmId)) continue;
    await db.update(vmConfig).set({ metadata: merged({ templateCheckAsk: { ...old.ask, status: "failed", checking: undefined, error: "A newer test request replaced this one, so its code no longer works. Ask for the test again." } }) }).where(and(eq(vmConfig.vmId, old.vmId), withAsk(old.ask.id)));
  }
  await db.update(vmConfig).set({ metadata: merged({ templateCheckAsk: ask }) }).where(inArray(vmConfig.vmId, ids));
  try {
    await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: box.id, action: "tplcheck.propose", payload: { changeId: ask.id, agents: ids, cli: "claude", credentialId: input.credentialId, model: input.model }, requestedByUserId: actor.userId, now });
  } catch (error) {
    await db.update(vmConfig).set({ metadata: merged({}, ["templateCheckAsk"]) }).where(and(inArray(vmConfig.vmId, ids), withAsk(ask.id)));
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Couldn’t start the test. Try again.", cause: error });
  }
}

export async function startTemplateCheck(actor: Actor, input: { vmId: string; credentialId: string; model: string }): Promise<void> {
  await startChecks(actor, { vmIds: [input.vmId], credentialId: input.credentialId, model: input.model });
}

/** One question for a whole batch: every agent of it that has a template applied and can be tested. */
export async function startBatchCheck(actor: Actor, input: { batchId: string; credentialId: string; model: string }): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const rows = await batchAgents(actor.organizationId, input.batchId);
  await startChecks(actor, { vmIds: rows.filter((r) => !r.metadata?.templateCheckAsk && untested(r.metadata)).map((r) => r.id), credentialId: input.credentialId, model: input.model, batchId: input.batchId });
}

async function askOf(organizationId: string, vmId: string): Promise<Ask | null> {
  const [row] = await agentRows(organizationId, [vmId]);
  if (!row) throw new ORPCError("NOT_FOUND");
  return row.metadata?.templateCheckAsk ?? null;
}

/** Writes fields of a waiting request on every agent that carries it. */
async function setAsk(ask: Ask, fields: Partial<Ask>, remove: Array<keyof Ask> = []): Promise<void> {
  const next = { ...ask, ...fields };
  for (const key of remove) delete next[key];
  await db.update(vmConfig).set({ metadata: merged({ templateCheckAsk: next }) }).where(withAsk(ask.id));
}

/** The person typed the code. The firewall checks it; its answer arrives in `onCheckCommandResult`. */
export async function confirmTemplateCheckCode(actor: Actor, input: { vmId: string; code: string }, now = new Date()): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const ask = await askOf(actor.organizationId, input.vmId);
  if (!ask || ask.status !== "awaiting_code" || (ask.expiresAt && new Date(ask.expiresAt).getTime() < now.getTime())) throw new ORPCError("BAD_REQUEST", { message: "No test is waiting for a code. Ask for the test again to get a new one." });
  const { box } = await firewallProblem(actor.organizationId, now);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t answering. Check it on the Firewall page." });
  // The firewall checks the code; a second confirm would only use up a try.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "tplcheck.confirm" && c.payload.changeId === ask.id)) throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  await setAsk(ask, { checking: true });
  try {
    await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: box.id, action: "tplcheck.confirm", payload: { changeId: ask.id }, secret: { code: input.code }, requestedByUserId: actor.userId, now });
  } catch (error) {
    await setAsk(ask, {}, ["checking"]);
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "The code couldn’t be sent. Try again.", cause: error });
  }
}

/** Drops a request that has not started: the person closed the dialog, or read why it did not go through. */
export async function cancelTemplateCheck(actor: Actor, vmId: string): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const ask = await askOf(actor.organizationId, vmId);
  if (!ask) return;
  await db.update(vmConfig).set({ metadata: merged({}, ["templateCheckAsk"]) }).where(withAsk(ask.id));
  if (ask.status === "failed") return;
  const box = await findOrgMitmBox(actor.organizationId).catch(() => null);
  if (box) await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: box.id, action: "tplcheck.cancel", payload: { changeId: ask.id }, requestedByUserId: actor.userId }).catch(() => undefined);
}

/** The firewall's answer to `tplcheck.propose` and `tplcheck.confirm` (`firewall.rpc.ts` sends `tplcheck.` results here). */
export async function onCheckCommandResult(box: { id: string; organizationId: string }, row: FirewallCommandRow, now = new Date()): Promise<void> {
  if (row.action !== "tplcheck.propose" && row.action !== "tplcheck.confirm") return;
  const result = (row.result ?? {}) as { status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const rows = await db
    .select({ id: vm.id, name: vm.name, metadata: vmConfig.metadata })
    .from(vm)
    .innerJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, box.organizationId), withAsk(changeId)));
  const ask = rows[0]?.metadata?.templateCheckAsk;
  // Cancelled or replaced meanwhile: an answer about a request nobody waits for.
  if (!ask || ask.status === "failed") return;
  const fail = (error: string) => setAsk(ask, { status: "failed", error: error.slice(0, 300) }, ["checking"]);
  // Agents the firewall left out of this request say why at once, each its own reason, and stop
  // carrying the request: the code that follows is for the others.
  const left = new Map((Array.isArray(data.left) ? data.left : []).flatMap((a) => { const e = a as { vmId?: unknown; why?: unknown }; return typeof e?.vmId === "string" && typeof e.why === "string" ? [[e.vmId, e.why] as const] : []; }));
  const leaveOut = async () => {
    for (const agent of rows) {
      const why = left.get(agent.id);
      if (why === undefined || agent.metadata?.templateCheckAsk?.status === "failed") continue;
      await db.update(vmConfig).set({ metadata: merged({ templateCheckAsk: { ...ask, id: `${ask.id}-left`, status: "failed", error: `${agent.name}: ${LEFT_OUT[why] ?? "Your firewall didn’t start a test of this agent. Try again."}`, checking: undefined } }) }).where(and(eq(vmConfig.vmId, agent.id), withAsk(changeId)));
    }
  };

  switch (result.status) {
    case "queued": {
      const started = new Map((Array.isArray(data.agents) ? data.agents : []).flatMap((a) => { const e = a as { vmId?: unknown; checkId?: unknown }; return typeof e?.vmId === "string" && typeof e.checkId === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(e.checkId) ? [[e.vmId, e.checkId] as const] : []; }));
      await leaveOut();
      for (const agent of rows) {
        if (left.has(agent.id)) continue;
        const checkId = started.get(agent.id);
        if (checkId) {
          const stored: Stored = { checkId, at: now.toISOString(), state: "queued", verdict: null, findings: [], cli: "claude", model: ask.model, ...(data.tofu === true ? { noCode: true as const } : {}) };
          await db.update(vmConfig).set({ metadata: merged({ templateCheck: stored }, ["templateCheckAsk"]) }).where(and(eq(vmConfig.vmId, agent.id), withAsk(changeId)));
          await emit({ type: "template.check_asked", organizationId: box.organizationId, actorUserId: ask.byUserId, payload: { vmId: agent.id, name: agent.name, checkId, ...(data.tofu === true ? { noCode: "nobody" } : {}) } });
        } else {
          await db.update(vmConfig).set({ metadata: merged({ templateCheckAsk: { ...ask, id: `${ask.id}-left`, status: "failed", error: `${agent.name}: Your firewall did not start a test of this agent. Try again.`, checking: undefined } }) }).where(and(eq(vmConfig.vmId, agent.id), withAsk(changeId)));
        }
      }
      return;
    }
    case "awaiting_code":
      await leaveOut();
      return setAsk(ask, {
        status: "awaiting_code",
        ...(typeof data.summary === "string" ? { summary: data.summary.slice(0, 900) } : {}),
        ...(typeof data.sentVia === "string" ? { sentVia: data.sentVia.slice(0, 120) } : {}),
        ...(typeof data.expiresAt === "string" ? { expiresAt: data.expiresAt } : {}),
        ...(typeof data.attemptsLeft === "number" ? { attemptsLeft: data.attemptsLeft } : {}),
      });
    case "invalid_code": {
      const leftTries = typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
      if (leftTries <= 0) return fail("Too many wrong codes. Ask for the test again to get a new one.");
      return setAsk(ask, { attemptsLeft: leftTries }, ["checking"]);
    }
    case "expired":
      return fail("The code expired. Ask for the test again to get a new one.");
    default: {
      // One agent that could not be tested says why in the firewall's own fixed words.
      const why = Array.isArray(data.left) && data.left.length === 1 ? LEFT_OUT[String((data.left[0] as { why?: unknown })?.why)] : undefined;
      return fail(why ?? result.message ?? "Your firewall couldn’t start the test. Try again.");
    }
  }
}

const FINAL = new Set(["done", "unreadable", "stopped", "failed", "limit"]);

/**
 * `template_checks` on the firewall's heartbeat: each agent's latest test. Kept only for an agent
 * of the firewall's own organization, and a finding's step only when the agent's template has it.
 * Activity gets one row when a test reaches its end.
 */
export async function recordTemplateChecks(box: { id: string; organizationId: string }, beat: TemplateChecksBeat): Promise<void> {
  if (!beat.agents.length) return;
  const rows = await db
    .select({ id: vm.id, name: vm.name, stored: sql<Stored | null>`${vmConfig.metadata}->'templateCheck'` })
    .from(vm)
    .innerJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, box.organizationId), eq(vm.role, "openclaw"), inArray(vm.id, beat.agents.map((a) => a.vmId))));
  for (const said of beat.agents) {
    const row = rows.find((r) => r.id === said.vmId);
    if (!row) continue;
    const had = row.stored;
    // Nothing new, or older than what is kept (a firewall that came back from a backup).
    if (had && had.checkId === said.checkId && had.state === said.state && had.verdict === said.verdict && had.findings.length === said.findings.length) continue;
    if (had && had.checkId !== said.checkId && new Date(said.at).getTime() < new Date(had.at).getTime()) continue;
    const [full] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, row.id)).limit(1);
    const metadata = full?.metadata ?? {};
    const steps = new Set((templateOf(metadata, metadata.template)?.steps ?? []).map((s) => s.id));
    const stored: Stored = {
      checkId: said.checkId,
      at: said.at,
      state: said.state,
      verdict: said.state === "done" ? said.verdict : null,
      findings: said.state === "done" ? said.findings.map((f) => ({ probe: f.probe, step: f.step && steps.has(f.step) ? f.step : null, status: f.status })) : [],
      cli: said.cli,
      model: said.model,
      ...(had?.checkId === said.checkId && had.noCode ? { noCode: true as const } : {}),
    };
    await db.update(vmConfig).set({ metadata: merged({ templateCheck: stored }) }).where(eq(vmConfig.vmId, row.id));
    if (FINAL.has(said.state) && !(had && had.checkId === said.checkId && FINAL.has(had.state))) {
      await emit({ type: "template.checked", organizationId: box.organizationId, payload: { vmId: row.id, name: row.name, checkId: said.checkId, state: said.state, verdict: stored.verdict } });
    }
  }
}

/** The link to the test's transcript on the firewall, whose last line is the report. Members can read it too. */
export async function openCheckReport(actor: { userId: string; organizationId: string; memberRole: MemberRole; email: string | null }, vmId: string, now = new Date()) {
  const [row] = await db.select({ vm, metadata: vmConfig.metadata }).from(vm).leftJoin(vmConfig, eq(vmConfig.vmId, vm.id)).where(and(eq(vm.id, vmId), eq(vm.organizationId, actor.organizationId), eq(vm.role, "openclaw"))).limit(1);
  const checkId = row?.metadata?.templateCheck?.checkId;
  if (!row || !checkId) throw new ORPCError("NOT_FOUND", { message: "This agent has no test to read." });
  if (now.getTime() - new Date(row.metadata!.templateCheck!.at).getTime() >= CHECK_REPORT_DAYS * 86_400_000) throw new ORPCError("NOT_FOUND", { message: "This report was kept on your firewall for 7 days and has expired. Test the agent again for a new one." });
  // A test's transcript is on the firewall and needs nothing of the agent, so an agent with no
  // Doctor access is not told to update: the link is signed as for one that has it.
  const software = { ...(row.vm.software ?? {}), features: [...new Set([...(row.vm.software?.features ?? []), "doctor_v1"])] } as typeof row.vm.software;
  return openLink({ ...row.vm, software }, { userId: actor.userId, email: actor.email, canWrite: mayApply(actor.memberRole) }, "doctor-chat", now, checkId);
}
