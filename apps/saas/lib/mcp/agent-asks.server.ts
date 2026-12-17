import "server-only";
import { billing } from "@/lib/billing/server";
import { createHash } from "node:crypto";
import { and, count, eq, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { z } from "zod";
import { db } from "@/lib/db";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { rowShapeProblem, withProposedSlugs } from "@/app/(agents)/lib/agent-batch";
import { getAgentBatch, previewAgentBatch, startAgentBatch } from "@/app/(agents)/lib/agent-batch.server";
import { runCreateAgent } from "@/app/(agents)/lib/create-agent.server";
import type { CreateAgentInput } from "@/app/(agents)/lib/agents.schema";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { orgTemplateChoices, orgTemplateSnapshot } from "@/app/(templates)/lib/org-templates.server";
import { CREATE_TEMPLATE_IDS, DEV_TEMPLATE_IDS, devTemplatesAllowed, isOrgTemplateId, systemTemplate, TEMPLATE_NAMES, templateLabel, templateRuns, type SystemTemplate, type TemplateSnapshot } from "@/app/(templates)/lib/system-templates";
import { applyBlockedFor, BLOCKED, previewTemplateForAgent, templateApplyView } from "@/app/(templates)/lib/template-apply.server";
import { agentCreateCost } from "@/app/(agents)/lib/agent-cost.server";
export { billedOnTop } from "@/app/(agents)/lib/agent-cost";
import { runGetAgentTemplate } from "@/app/(templates)/lib/template-run.server";
import {
  askTitle,
  isAgentAsk,
  type AgentAskDetails,
  type AgentAskProposal,
  type AgentAskRow,
  type AgentAskTemplate,
  type requestAgentCreateSchema,
  type requestAgentsCreateSchema,
  type requestTemplateApplySchema, agentWritten } from "@/app/(mcp)/lib/agent-asks";
import { AgentRequestError, fileAgentRequest, settleAgentRequest, type AgentRef } from "./agent-requests.server";

/**
 * Agents and templates over the agent MCP (docs/features/mcp.md, "Agents and templates"): what an
 * agent may read about templates, and its three asks. An ask is a card on Permission requests and
 * nothing more until an owner or admin approves it. Approving runs the function behind the
 * console's own button, as the approver: `runCreateAgent`, `startAgentBatch`, or a preview on the
 * target agent, whose Apply then asks for the confirmation code like any other.
 */

type Row = typeof permissionRequest.$inferSelect;
type Found = { ask: AgentAskTemplate; template: SystemTemplate; snapshot: TemplateSnapshot | null };

const systemIds = (): string[] => [...CREATE_TEMPLATE_IDS, ...(devTemplatesAllowed() ? DEV_TEMPLATE_IDS : [])];

/** A template as the console has it now: one of the system's, or one of this organization's own. Null when there is none. */
async function findTemplate(organizationId: string, id: string): Promise<Found | null> {
  if (isOrgTemplateId(id)) {
    const snapshot = await orgTemplateSnapshot(organizationId, id);
    return snapshot ? { ask: { id, name: snapshot.name, hash: snapshot.hash, org: true }, template: snapshot.template, snapshot } : null;
  }
  const template = systemIds().includes(id) ? systemTemplate(id) : null;
  return template ? { ask: { id, name: TEMPLATE_NAMES[id]?.name ?? id, hash: template.hash, org: false }, template, snapshot: null } : null;
}

async function needTemplate(agent: AgentRef, id: string): Promise<Found> {
  const found = await findTemplate(agent.organizationId, id);
  if (!found) throw new AgentRequestError("NOT_FOUND", "No template with that id. Use templates_list.");
  return found;
}

// ---- reads ----

/** The templates an agent can name: the system's and its organization's own. Names and one line each. */
export async function readTemplates(agent: AgentRef) {
  // The role only says whether the list may be read at all; an agent in Read mode may.
  const own = await orgTemplateChoices(agent.organizationId, "owner");
  return [
    ...systemIds().flatMap((id) => {
      const template = systemTemplate(id);
      return template ? [{ id, name: TEMPLATE_NAMES[id]?.name ?? id, about: TEMPLATE_NAMES[id]?.sub ?? "", steps: template.steps.length, yourOrganizations: false }] : [];
    }),
    ...own.map((t) => ({ id: t.id, name: t.name, about: t.sub, steps: t.template.steps.length, yourOrganizations: true })),
  ];
}

/** One template's steps and to-do list. Titles and kinds only: no file, script or setting value. */
export async function readTemplate(agent: AgentRef, id: string) {
  const { ask, template } = await needTemplate(agent, id);
  return {
    id: ask.id,
    name: ask.name,
    yourOrganizations: ask.org,
    version: ask.hash.slice(0, 12),
    about: template.description,
    steps: template.steps.map((s) => ({ id: s.id, title: s.title ?? s.id, kind: s.kind, ...(s.optional ? { optional: true } : {}) })),
    afterwardsAPersonDoes: (template.todo ?? []).map((t) => ({ title: t.title, why: t.why })),
  };
}

async function peer(agent: AgentRef, agentId: string | undefined) {
  const id = agentId ?? agent.id;
  const [row] = await db
    .select({ id: vm.id, name: vm.name, status: vm.status, role: vm.role, software: vm.software, createdAt: vm.createdAt, metadata: vmConfig.metadata })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, id), eq(vm.organizationId, agent.organizationId)))
    .limit(1);
  if (!row || row.role !== "openclaw") throw new AgentRequestError("NOT_FOUND", "No agent with that id in your organization.");
  return { ...row, label: row.metadata?.displayName ?? row.name };
}

/** Which template an agent has and how applying it went: step titles and states, nothing a step wrote. */
export async function readTemplateState(agent: AgentRef, agentId: string | undefined) {
  const target = await peer(agent, agentId);
  const view = await runGetAgentTemplate(agent.organizationId, target.id, null);
  return {
    agentId: target.id,
    name: target.label,
    template: view.template ? { id: view.template.id, name: view.template.name } : null,
    state: view.state,
    appliedAt: view.appliedAt,
    steps: view.steps.map((s) => ({ title: s.title, state: s.status })),
    afterwardsAPersonDoes: view.todo.map((t) => ({ title: t.label, done: t.done })),
  };
}

/** A batch that one of this agent's own requests started. Any other batch is not there for it. */
export async function readBatchState(agent: AgentRef, batchId: string) {
  const [mine] = await db
    .select({ id: permissionRequest.id })
    .from(permissionRequest)
    .where(and(eq(permissionRequest.organizationId, agent.organizationId), eq(permissionRequest.vmId, agent.id), eq(permissionRequest.kind, "settings_change"), sql`${permissionRequest.proposal}->'result'->>'batchId' = ${batchId}`))
    .limit(1);
  if (!mine) throw new AgentRequestError("NOT_FOUND", "No batch of yours has that id. request_status gives the batch id once your request was approved.");
  // Read as the console reads it for an owner; only these fields are passed on.
  const batch = await getAgentBatch(agent.organizationId, "owner", batchId);
  return {
    batchId: batch.id,
    status: batch.status,
    template: batch.template,
    counts: batch.counts,
    agents: batch.items.map((i) => ({ name: i.name, state: i.state, agentId: i.agent?.id ?? null, ...(i.error ? { problem: i.error } : {}) })),
  };
}

// ---- asks ----

const fingerprintOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

/** The rows as the console's own dialog would take them: a subdomain from the name where none was given, each checked. */
function rowsOf(given: Array<{ name: string; subdomain?: string; note?: string }>): AgentAskRow[] {
  // Written by an agent: nothing that hides or turns text around is kept (`agentWritten`).
  const clean = given.map((r) => ({ ...r, name: agentWritten(r.name).trim(), note: r.note ? agentWritten(r.note).trim() : undefined }));
  const rows = withProposedSlugs(clean.map((r) => ({ name: r.name, ...(r.subdomain ? { slug: r.subdomain } : {}), ...(r.note ? { note: r.note } : {}) })));
  rows.forEach((row, i) => {
    const problem = rowShapeProblem(row);
    if (problem) throw new AgentRequestError("BAD_REQUEST", `${given.length > 1 ? `Agent ${i + 1}: ` : ""}${problem.message}`);
  });
  if (new Set(rows.map((r) => r.slug)).size !== rows.length) throw new AgentRequestError("BAD_REQUEST", "Two of these agents have the same subdomain.");
  return rows;
}

async function file(agent: AgentRef, proposal: AgentAskProposal, reason: string, key: unknown, appliesTo: string) {
  return fileAgentRequest(agent, { proposal: proposal as unknown as Record<string, unknown>, title: askTitle(proposal), fingerprint: fingerprintOf(key), appliesTo, reason: agentWritten(reason) });
}

/** A new agent is created from a template. A bundle is refused when it is asked for, not when a person approves. */
async function needTemplateToCreate(agent: AgentRef, id: string): Promise<Found> {
  const found = await needTemplate(agent, id);
  if (found.snapshot?.kind === "bundle") throw new AgentRequestError("BAD_REQUEST", "That is a bundle, not a template. An agent is created from a template; a bundle is applied to an agent that already runs.");
  return found;
}

export async function askAgentCreate(agent: AgentRef, input: z.output<typeof requestAgentCreateSchema>) {
  const { ask } = await needTemplateToCreate(agent, input.template);
  const rows = rowsOf([input]);
  return file(agent, { family: "agent_create", template: ask, rows, ...(input.timeZone ? { timeZone: input.timeZone } : {}), agentName: agent.name }, input.reason, ["agent_create", ask.id, ask.hash, rows, ...(input.timeZone ? [input.timeZone] : [])], "A new agent");
}

export async function askAgentsCreate(agent: AgentRef, input: z.output<typeof requestAgentsCreateSchema>) {
  const { ask } = await needTemplateToCreate(agent, input.template);
  const rows = rowsOf(input.agents);
  return file(agent, { family: "agent_batch", template: ask, rows, ...(input.timeZone ? { timeZone: input.timeZone } : {}), agentName: agent.name }, input.reason, ["agent_batch", ask.id, ask.hash, rows, ...(input.timeZone ? [input.timeZone] : [])], `${rows.length} new agents`);
}

export async function askTemplateApply(agent: AgentRef, input: z.output<typeof requestTemplateApplySchema>) {
  const { ask, template } = await needTemplate(agent, input.template);
  // As in the console: a template with nothing to apply is not offered.
  if (!template.steps.length) throw new AgentRequestError("BAD_REQUEST", "That template has nothing to apply.");
  const target = await peer(agent, input.agentId);
  // One at a time for an agent, whoever asks: a second card for the same target would only be noise.
  // The very same ask from the same agent (same template, same files) is not counted: it gets its
  // waiting request back, below. One for the template as it was before an edit is counted.
  const [waiting] = await db
    .select({ n: count() })
    .from(permissionRequest)
    .where(and(eq(permissionRequest.organizationId, agent.organizationId), eq(permissionRequest.kind, "settings_change"), eq(permissionRequest.status, "pending"), sql`${permissionRequest.proposal}->>'family' = 'template_apply'`, sql`${permissionRequest.proposal}->'target'->>'id' = ${target.id}`, sql`not (${permissionRequest.vmId} = ${agent.id} and ${permissionRequest.proposal}->'template'->>'id' = ${ask.id} and ${permissionRequest.proposal}->'template'->>'hash' = ${ask.hash})`));
  if ((waiting?.n ?? 0) > 0) throw new AgentRequestError("CONFLICT", "A request to apply a template to that agent is already waiting for the owner.");
  const self = target.id === agent.id;
  return file(agent, { family: "template_apply", template: ask, target: { id: target.id, name: target.label, self }, agentName: agent.name }, input.reason, ["template_apply", ask.id, ask.hash, target.id], self ? `Only ${agent.name}` : target.label);
}

// ---- the card ----

const TEMPLATE_GONE = "The template was changed or deleted since the agent asked, so this was not carried out. The agent can ask again.";

/** What the card shows about an ask, read from the console's own data at this moment. */
export async function agentAskDetails(organizationId: string, memberRole: MemberRole, requestId: string, deps: { /** Tests only: stands in for Stripe. */ prices?: typeof billing.planPrices } = {}): Promise<AgentAskDetails> {
  if (!hasPermission(memberRole, "viewRequests")) throw new ORPCError("FORBIDDEN");
  const [row] = await db.select().from(permissionRequest).where(and(eq(permissionRequest.id, requestId), eq(permissionRequest.organizationId, organizationId), eq(permissionRequest.kind, "settings_change"))).limit(1);
  const proposal = row?.proposal as unknown;
  if (!row || !isAgentAsk(proposal)) throw new ORPCError("NOT_FOUND");
  const found = await findTemplate(organizationId, proposal.template.id);
  // What the template runs and writes is shown to those who may apply one, as on the Templates page.
  const manage = mayApply(memberRole);
  const template: AgentAskDetails["template"] = found
    ? {
        id: found.ask.id,
        name: found.ask.name,
        org: found.ask.org,
        hash: found.ask.hash,
        changed: found.ask.hash !== proposal.template.hash,
        description: found.template.description,
        steps: found.template.steps.map((s) => ({ id: s.id, title: s.title ?? s.id, kind: s.kind })),
        todo: (found.template.todo ?? []).map((t) => ({ title: t.title, why: t.why })),
        runs: found.snapshot && manage ? templateRuns(found.snapshot) : null,
      }
    : null;
  if (proposal.family === "template_apply") {
    const [target] = await db
      .select({ id: vm.id, name: vm.name, status: vm.status, software: vm.software, createdAt: vm.createdAt, metadata: vmConfig.metadata })
      .from(vm)
      .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
      .where(and(eq(vm.id, proposal.target.id), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")))
      .limit(1);
    const blocked = target ? applyBlockedFor(target.metadata, { features: target.software?.features ?? null, status: target.status, createdAt: target.createdAt }) : null;
    return {
      family: proposal.family,
      template,
      rows: [],
      plan: null,
      target: {
        id: proposal.target.id,
        name: target ? (target.metadata?.displayName ?? target.name) : proposal.target.name,
        self: proposal.target.self,
        exists: !!target,
        current: target?.metadata?.templateApply ? (templateLabel(target.metadata, target.metadata.template) ?? null) : null,
        blocked: blocked ? BLOCKED[blocked] : null,
        // A new preview takes the place of what waits there: said before the person approves.
        waiting: ((phase) => (phase === "code" ? "code" : phase === "previewing" || phase === "previewed" ? "preview" : null))(target ? templateApplyView(target.metadata, {}, new Date(), target.software?.features ?? null)?.phase : undefined),
      },
    };
  }
  // Which subdomains are taken, and the plan, are for those who may create agents.
  const checked = hasPermission(memberRole, "manageAgents") ? await previewAgentBatch(organizationId, proposal.rows) : null;
  return {
    family: proposal.family,
    template,
    rows: proposal.rows.map((row, i) => ({ name: row.name, slug: row.slug, note: row.note ?? null, problem: checked?.rows[i]?.message ?? null, warning: checked?.rows[i]?.warning ?? null })),
    plan: checked ? { adds: checked.creatable, remaining: checked.remaining, planLabel: checked.planLabel, blocked: checked.blocked, running: !!checked.running, cost: checked.creatable ? await agentCreateCost(organizationId, checked.creatable, deps.prices ?? billing.planPrices) : null } : null,
    target: null,
  };
}

// ---- approval ----

/**
 * Before the request is settled: a reason to leave it waiting. Several agents are created by one
 * batch at a time, so an approval while another batch runs is refused and the card stays.
 */
export async function approvalHeldBack(row: Row): Promise<string | null> {
  const proposal = row.proposal as unknown;
  if (!isAgentAsk(proposal) || proposal.family !== "agent_batch") return null;
  const preview = await previewAgentBatch(row.organizationId, []);
  return preview.running ? "Another batch of agents is still being created. Approve this when it has finished." : null;
}

const refusal = (error: unknown, fallback: string) => (error instanceof ORPCError && error.message && error.message.length < 300 ? error.message : fallback);

/**
 * Carries out an approved ask, as the approver: their role is what counts, and their name is on
 * what is created. Refuses when the template is no longer the one the agent asked about. Sets
 * `applied` or `failed`, and keeps what was started (the agent's id, the batch's) with the request.
 */
export async function applyAgentAsk(
  row: Row,
  approver: { userId: string; memberRole: MemberRole; /** Their browser's time zone, for an agent that has none. */ timeZone?: string },
  /** Tests only: what stands in for creating real machines. */
  deps: { create?: typeof runCreateAgent; startBatch?: typeof startAgentBatch } = {},
): Promise<Row> {
  const proposal = row.proposal as unknown;
  const actor = { userId: approver.userId, organizationId: row.organizationId, memberRole: approver.memberRole };
  const fail = (why: string) => settleAgentRequest(row, approver.userId, "failed", why);
  if (!isAgentAsk(proposal)) return fail("This request cannot be applied.");
  const done = (result: NonNullable<AgentAskProposal["result"]>) => settleAgentRequest(row, approver.userId, "applied", null, { ...proposal, result } as unknown as Record<string, unknown>);

  // The request has left "pending" by now: a read that fails must still settle it, or it is stuck.
  let found: Awaited<ReturnType<typeof findTemplate>>;
  try {
    found = await findTemplate(row.organizationId, proposal.template.id);
  } catch (error) {
    console.error("[mcp] the template of an approved ask could not be read", { requestId: row.id, error });
    return fail("The template could not be read just now, so this was not carried out. The agent can ask again.");
  }
  // The zone the agent asked for, else the approver's browser's.
  const askedZone = proposal.family !== "template_apply" ? proposal.timeZone : undefined;
  const zone = askedZone ? { timeZone: askedZone } : approver.timeZone ? { timeZone: approver.timeZone } : {};
  if (!found || found.ask.hash !== proposal.template.hash) return fail(TEMPLATE_GONE);
  // The same two checks the console's own procedures make before these functions.
  if (found.ask.org && !mayApply(approver.memberRole)) return fail("Only an owner or admin can use one of your organization's templates.");

  if (proposal.family === "template_apply") {
    try {
      // Nothing is changed on the target: this asks it what the template would change. Apply, and
      // the confirmation code with it, is the person's next step on that agent's Template card.
      await previewTemplateForAgent(actor, proposal.target.id, proposal.template.id, approver.timeZone);
    } catch (error) {
      return fail(refusal(error, "The preview could not be asked for. Apply the template from the agent's page instead."));
    }
    return done({ previewAsked: true });
  }

  if (!hasPermission(approver.memberRole, "manageAgents")) return fail("Only owners and admins can create agents.");
  try {
    if (proposal.family === "agent_create") {
      const row0 = proposal.rows[0];
      if (!row0) return fail("This request cannot be applied.");
      const input: CreateAgentInput = { name: row0.name, slug: row0.slug, template: proposal.template.id as CreateAgentInput["template"], channels: [], ...(row0.note ? { note: row0.note } : {}), ...zone };
      const created = await (deps.create ?? runCreateAgent)(actor, input, { orgSnapshot: found.snapshot });
      return done({ agentId: created.id });
    }
    const { batchId } = await (deps.startBatch ?? startAgentBatch)(actor, { rows: proposal.rows, template: proposal.template.id as CreateAgentInput["template"], ...(found.ask.org ? { templateHash: found.ask.hash } : {}), ...zone });
    return done({ batchId });
  } catch (error) {
    // The person is told in the console's own words when it has some; the rest is for the log.
    if (!(error instanceof ORPCError)) console.error("[mcp] an approved ask could not be carried out", { requestId: row.id, error });
    return fail(refusal(error, "The agents could not be created. Create them from the Agents page instead."));
  }
}
