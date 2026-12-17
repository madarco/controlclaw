import "server-only";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db, cuid } from "@/lib/db";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { refreshEmailRules } from "@/app/(email)/lib/email-rules.server";
import { callVmAgent } from "@/app/(vm)/lib/vm-command";
import { issueApplyGrant, mayApply } from "./apply-grant.server";
import { forgetApplyCode } from "./apply-code.server";
import { isSettingTool, prepareSetting, settingHolds } from "./setting-tools.server";
import { firewallKeepsAutoApprove } from "@/app/(mitm)/lib/auto-approve.server";
import { itemToAutoRule, newAutoRuleId, type AutoApproveRule } from "@controlclaw/console-ui/lib/auto-approve-schema";
import { orgTemplateExists, orgTemplateSnapshot, referencedSecrets, templateSecretState } from "./org-templates.server";
import { BUNDLES_FEATURE, usesBundles, CREATE_TEMPLATE_IDS, DEV_TEMPLATE_IDS, STEPS2_FEATURE, commandLine, devTemplatesAllowed, isOrgTemplateId, needsSteps2, snapshotsFor, systemTemplate, TEMPLATE_NAMES, templateLabel, templateOf, templateRuns, type SystemTemplate, type SystemTemplateStep, type TemplateSnapshot } from "./system-templates";
import { besideProblems, type SetItem } from "@controlclaw/templates/schema";
import { NO_CONVERSATION } from "./template-run.schema";
import type { PreviewSettingState, StoredStep, StoredTemplatePreview, StoredTemplateRun, TemplateApplyView, TemplatePreviewStep, TemplateReportBody } from "./template-run.schema";

/**
 * Applying a template to an agent that already runs (docs/features/agent-templates.md).
 *
 * An owner or admin asks for a preview; the console keeps the request and the agent finds it when it
 * asks, with its own key (the poke makes it ask now). The agent answers with a check of the steps
 * only it can see. The settings steps are read here. One Confirm then issues the grant and tells
 * the agent to apply.
 *
 * Rules:
 * - The agent cannot start either. A preview answer is taken only for the preview that is waiting,
 *   and an apply exists only once `applyTemplateToAgent` has run.
 * - What the agent answers is shown and nothing else. The grant is built from this server's copy of
 *   the template and this server's own reading of the settings steps, kept with the preview.
 * - The agent's template changes when the agent reports that it ran the apply, not at Confirm. Until
 *   then the card, the agent's checks and its own template are as they were, so a cancelled apply
 *   and one the agent never did leave nothing to put back.
 * - Every state ends: a preview nobody answers, an apply nobody does. None leaves the card without
 *   something to press.
 * - Applying adds and corrects. Nothing the old template set is undone.
 */

/** How long a preview is handed to the agent, and how long its answer is still taken after that. */
export const PREVIEW_PICKUP_MINUTES = 5;
const PREVIEW_ANSWER_MINUTES = 10;
/** How long a preview that was answered can be confirmed. */
export const PREVIEW_MINUTES = 30;
/** How long a confirmed apply is handed to the agent, and how long the run may then take (the runner's own limit). */
export const APPLY_PICKUP_MINUTES = 30;
const APPLY_RUN_MINUTES = 45;
/** The life of an apply and of its grant: one confirmation covers picking it up and running it, and nothing after. */
export const APPLY_MINUTES = APPLY_PICKUP_MINUTES + APPLY_RUN_MINUTES;
/** A new agent applies its own template in its first minutes. After this long with no report it is not coming. */
export const FIRST_RUN_MINUTES = 120;
/** How long after an apply's time is up its run report is still taken: clocks and a slow last request. */
const REPORT_MARGIN_MINUTES = 5;
const POKE_MS = 4000;

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type Agent = { id: string; name: string; organizationId: string };
type Applying = NonNullable<VmConfigMetadata["templateApplying"]>;
export const APPLY_FEATURE = "templates_apply";
/** How many bundles an agent has a record of, beside its template. The agent keeps as many (vm-agent `MAX_BESIDE`). */
export const AGENT_BUNDLES_MAX = 20;
/** An agent whose Files page shows the files a previewed template keeps, each next to the template's text. */
export const REVIEW_FEATURE = "templates_review";
/** An agent that can fetch one of the organization's own templates and check its hash. */
export const ORG_FEATURE = "templates_org";
/**
 * Whether an agent's software can take one of the organization's templates: it can fetch one at
 * all, and its runner knows every kind of step this one has. A system template travels with the
 * runner and is always taken.
 */
export function takesOrgTemplate(features: string[] | null | undefined, template: { steps: Array<{ kind: string; bundle?: string }> } | null | undefined): boolean {
  return !!features?.includes(ORG_FEATURE) && (!needsSteps2(template) || features.includes(STEPS2_FEATURE)) && (!usesBundles(template) || features.includes(BUNDLES_FEATURE));
}
/** Whether what is kept with the agent under this id is a bundle: applied beside its template. */
export const isBundle = (metadata: VmConfigMetadata | null | undefined, id: string | null | undefined): boolean => !!id && metadata?.templateSnapshots?.[id]?.kind === "bundle";
/** An agent that applies a template only with its firewall's ticket, given after a confirmation code (template-code.server.ts). */
export const CODE_FEATURE = "templates_code";
/** Whether this agent asks for a confirmation code: its software says so, or it refused an apply for want of one. */
export const asksCode = (metadata: VmConfigMetadata | null | undefined, features: string[] | null | undefined) => !!features?.includes(CODE_FEATURE) || metadata?.templateCodeAsked === true;
/** What the agent's check says about a script step it did not run (packages/templates `CHECKED_WHEN_APPLIED`). */
const CHECKED_WHEN_APPLIED = "checked when applied";

const minutesSince = (at: string, now: Date) => (now.getTime() - new Date(at).getTime()) / 60_000;

/** The preview request the agent can still pick up; with `answering`, one whose answer is still taken. */
export function pendingPreviewRequest(metadata: VmConfigMetadata | null | undefined, now = new Date(), answering = false): NonNullable<VmConfigMetadata["templateRequest"]> | null {
  const request = metadata?.templateRequest;
  if (!request) return null;
  return minutesSince(request.at, now) < PREVIEW_PICKUP_MINUTES + (answering ? PREVIEW_ANSWER_MINUTES : 0) ? request : null;
}

/**
 * Where a confirmed apply stands. `live`: the agent may still pick it up or be running it.
 * `lapsed`: its time is up and no report came. Cancelled, or none: null.
 */
export function applyingState(metadata: VmConfigMetadata | null | undefined, now = new Date()): { apply: Applying; state: "live" | "lapsed" } | null {
  const apply = metadata?.templateApplying;
  if (!apply || apply.cancelledAt) return null;
  // One the agent refused is over at once: it will not run it later.
  return { apply, state: !apply.unconfirmed && minutesSince(apply.at, now) < APPLY_MINUTES ? "live" : "lapsed" };
}

/** The apply to hand to the agent now: issued, not cancelled, and still within its pickup time. */
export function applyToHandOut(metadata: VmConfigMetadata | null | undefined, now = new Date()): Applying | null {
  const current = applyingState(metadata, now);
  return current?.state === "live" && current.apply.ready && minutesSince(current.apply.at, now) < APPLY_PICKUP_MINUTES ? current.apply : null;
}

/** The template whose steps this agent may read and make as its own right now: the one being applied. */
export function templateBeingApplied(metadata: VmConfigMetadata | null | undefined, now = new Date()): string | null {
  const current = applyingState(metadata, now);
  return current?.state === "live" ? current.apply.template : null;
}

/** The system templates that can be applied to a running agent. Blank has nothing to apply. The organization's own are added by the caller. */
export function applyChoices(): Array<{ id: string; name: string; sub: string }> {
  const ids: string[] = [...CREATE_TEMPLATE_IDS.filter((id) => id !== "blank"), ...(devTemplatesAllowed() ? DEV_TEMPLATE_IDS : [])];
  return ids.filter((id) => systemTemplate(id)).map((id) => ({ id, name: TEMPLATE_NAMES[id]?.name ?? id, sub: TEMPLATE_NAMES[id]?.sub ?? "" }));
}

const settingStepsOf = (template: SystemTemplate) => template.steps.filter((s): s is SystemTemplateStep & { setting: NonNullable<SystemTemplateStep["setting"]> } => !!s.setting);
/** The steps only the agent can see: the ones it is asked to check. */
export const ownStepIds = (template: SystemTemplate) => template.steps.filter((s) => !s.setting).map((s) => s.id);

/** This server's reading of each settings step of a template, for an agent that may not have it yet. Never waits for the firewall. */
async function previewSettings(agent: Agent, template: SystemTemplate): Promise<Record<string, PreviewSettingState>> {
  const entries = await Promise.all(
    settingStepsOf(template).map(async (step): Promise<[string, PreviewSettingState]> => {
      if (!isSettingTool(step.setting.tool)) return [step.id, "unchecked"];
      try {
        const state = await settingHolds(agent, prepareSetting(agent, step.setting.tool, step.setting.values, "template"), { fresh: false });
        return [step.id, state.holds ? "ok" : state.nothingYet ? "not-yet" : "change"];
      } catch {
        return [step.id, "unchecked"];
      }
    }),
  );
  return Object.fromEntries(entries);
}

export async function agentRow(organizationId: string, vmId: string) {
  const [row] = await db
    .select({ vm, configId: vmConfig.id, metadata: vmConfig.metadata })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")))
    .limit(1);
  if (!row) throw new ORPCError("NOT_FOUND");
  // An agent from long ago may have no config row; the request is kept there.
  if (!row.configId) await db.insert(vmConfig).values({ id: cuid(), vmId, metadata: {} }).onConflictDoNothing();
  return { vm: row.vm, metadata: row.metadata ?? {} };
}

/** Whether a new agent is still expected to report the first run of the template it was created with. */
export function awaitingFirstRun(metadata: VmConfigMetadata | null | undefined, createdAt: Date | null | undefined, now = new Date()): boolean {
  if (!metadata?.templateApply || !templateOf(metadata, metadata.template)?.steps.length || metadata.templateRun?.template === metadata.template) return false;
  // With no creation time to go by, it is not held up: an agent must never be locked out for good.
  return !!createdAt && now.getTime() - createdAt.getTime() < FIRST_RUN_MINUTES * 60_000;
}

/** Why a template cannot be applied to this agent now, or null. Each reason ends by itself. */
export function applyBlockedFor(metadata: VmConfigMetadata | null | undefined, agent: { features: string[] | null; status: string; createdAt?: Date | null }, now = new Date()): "old-software" | "not-running" | "busy" | null {
  if (agent.status !== "running") return "not-running";
  if (!agent.features?.includes(APPLY_FEATURE)) return "old-software";
  // An agent that is not told its template yet (its software cannot take it) is not waited for.
  const held = isOrgTemplateId(metadata?.template) && !!agent.features && !takesOrgTemplate(agent.features, templateOf(metadata, metadata?.template));
  if (applyingState(metadata, now)?.state === "live" || (awaitingFirstRun(metadata, agent.createdAt, now) && !held)) return "busy";
  return null;
}

/** Makes the agent ask now instead of at its next round. Best effort: it carries nothing. */
export async function pokeAgent(agent: Parameters<typeof callVmAgent>[0]): Promise<void> {
  await callVmAgent(agent, "/templates/poke", "POST", POKE_MS).catch(() => undefined);
}

export const merged = (fields: Partial<VmConfigMetadata>, remove: Array<keyof VmConfigMetadata> = []) =>
  remove.reduce((value, key) => sql`(${value}) - ${key}::text`, sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) || ${JSON.stringify(fields)}::jsonb`);

export const BLOCKED = {
  "old-software": "Update this agent first: its software cannot apply a template to a running agent yet.",
  "not-running": "The agent has to be running.",
  busy: "The agent is still applying a template. Wait for it, or cancel that apply first.",
} as const;

/** An owner or admin asks what applying a template to this agent would change. Changes nothing on the agent. */
export type SecretNames = (actor: Actor) => Promise<string[] | null>;

/**
 * Before an apply starts: the secrets the previewed template refers to are asked of the firewall
 * once more, since one can be deleted after the preview. Called when the person presses Apply, in
 * their own request, and never later: what follows a confirmation code runs while the firewall's
 * beat is being handled, and the firewall cannot answer a question from inside its own beat.
 *
 * One short wait. If the firewall does not answer in it, the answer it gave for this preview is
 * taken; with neither, the apply is refused and says so.
 */
export async function mustHaveSecrets(actor: Actor, metadata: VmConfigMetadata, preview: { requestId: string; template: string }, names?: SecretNames): Promise<void> {
  const template = templateOf(metadata, preview.template);
  if (!template) return;
  let state = await templateSecretState(actor, template, names).catch(() => ({ unchecked: true as const }));
  const atPreview = metadata.templatePreviewSecrets?.requestId === preview.requestId ? metadata.templatePreviewSecrets : null;
  if (state && "unchecked" in state && atPreview?.missing) state = { missing: atPreview.missing };
  if (state && "unchecked" in state) throw new ORPCError("BAD_REQUEST", { message: SECRETS_UNCHECKED });
  if (state?.missing.length) throw new ORPCError("BAD_REQUEST", { message: NO_SECRET(state.missing) });
}
const NO_SECRET = (names: string[]) => `You have no secret called ${names.join(", ")}, which this template passes to an MCP server. Add ${names.length === 1 ? "it" : "them"} under Secrets, then ask for a new preview.`;
const SECRETS_UNCHECKED = "Your firewall didn’t report your secrets, so ControlClaw couldn’t check the ones this template uses. Try again in a moment.";

export async function previewTemplateForAgent(actor: Actor, vmId: string, templateId: string, timeZone?: string, options: { secretNames?: SecretNames } = {}): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  // One of the organization's own is read now and kept with the agent as it is at this moment.
  const snapshot = isOrgTemplateId(templateId) ? await orgTemplateSnapshot(actor.organizationId, templateId) : null;
  const template = snapshot?.template ?? (applyChoices().some((c) => c.id === templateId) ? systemTemplate(templateId) : null);
  if (!template) throw new ORPCError("BAD_REQUEST", { message: "That template can’t be applied." });
  const agent = await agentRow(actor.organizationId, vmId);
  const blocked = applyBlockedFor(agent.metadata, { features: agent.vm.software?.features ?? null, status: agent.vm.status, createdAt: agent.vm.createdAt });
  if (blocked) throw new ORPCError("BAD_REQUEST", { message: BLOCKED[blocked] });
  if (snapshot && !agent.vm.software?.features?.includes(ORG_FEATURE)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software can't apply your organization's templates yet." });
  if (snapshot && !takesOrgTemplate(agent.vm.software?.features, snapshot.template)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software can't apply every step of this template yet." });
  // A bundle the agent's template already carries has its steps and its to-do items on the card
  // under the template: a second record of it beside the template would say them twice.
  const carried = snapshot?.kind === "bundle" && agent.metadata.templateApply ? templateOf(agent.metadata, agent.metadata.template)?.steps.some((step) => !!step.bundle && step.bundle === snapshot.template.name) : false;
  if (carried) throw new ORPCError("BAD_REQUEST", { message: `This agent's template already uses the bundle ${snapshot!.template.name}. To update the bundle, copy the template to a new one, which uses the newest bundle version, and apply that.` });
  // All of it is on one agent: the bundle's jobs and MCP servers are held to the rules together with
  // those of the agent's template and of its other bundles. An earlier version of this bundle is not
  // counted: this one takes its place. The agent's runner makes the same check from its own files.
  if (snapshot?.kind === "bundle") {
    const items = (template: SystemTemplate): SetItem[] => template.steps.map((step) => ({ id: step.id, ...(step.schedule ? { job: step.schedule } : {}), ...(step.mcp ? { server: step.mcp.name } : {}) }));
    const own = agent.metadata.templateApply ? templateOf(agent.metadata, agent.metadata.template) : null;
    const has = [
      ...(own ? [{ from: "the agent’s template", steps: items(own) }] : []),
      ...Object.entries(agent.metadata.templateBundles ?? {})
        .filter(([id, b]) => id !== templateId && b.run.state === "applied" && b.snapshot.template.name !== snapshot.template.name)
        .map(([, b]) => ({ from: `the bundle ${b.snapshot.name}`, steps: items(b.snapshot.template) })),
    ];
    const clash = besideProblems(items(snapshot.template), has);
    if (clash.length) throw new ORPCError("BAD_REQUEST", { message: `This bundle cannot be applied beside what the agent already has: ${clash.join("; ")}.` });
  }
  // An agent that does not know a bundle from a template would make the bundle its template.
  if (snapshot?.kind === "bundle" && !agent.vm.software?.features?.includes(BUNDLES_FEATURE)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software can't apply bundles yet." });
  // Kept: the template the agent has and one it may still be applying. An earlier preview's is dropped.
  const snapshots = snapshot ? { templateSnapshots: snapshotsFor(agent.metadata, [agent.metadata.template, agent.metadata.templateApplying?.template], { id: templateId, snapshot }) } : {};
  // An apply that lapsed is over once a new preview is asked for. Its record stays, so a run that
  // happened all the same is still recognised.
  const requestId = cuid();
  const lapsed = applyingState(agent.metadata)?.state === "lapsed" ? { templateApplying: { ...agent.metadata.templateApplying!, cancelledAt: new Date().toISOString() } } : {};
  await db
    .update(vmConfig)
    .set({ metadata: merged({ templateRequest: { id: requestId, kind: "preview", template: templateId, at: new Date().toISOString(), byUserId: actor.userId, ...(timeZone ? { timeZone } : {}) }, ...lapsed, ...snapshots }, ["templatePreview", "templateCode"]) })
    .where(eq(vmConfig.vmId, vmId));
  // A code that was waiting was for the preview that is now gone.
  if (agent.metadata.templateCode) await forgetApplyCode(actor.organizationId, vmId, agent.metadata.templateCode, actor.userId);
  // The mailbox mode is on the firewall: asked for now, so the answer is here when the agent's is.
  if (settingStepsOf(template).some((s) => s.setting.tool === "email_set_agent_outbound")) await refreshEmailRules(actor.organizationId).catch(() => undefined);
  await pokeAgent(agent.vm);
  // A secret the template refers to may have been deleted since it was saved: asked of the firewall
  // now, while the agent looks, and kept for this preview. The agent is not held up by it.
  const secrets = await templateSecretState(actor, template, options.secretNames).catch(() => ({ unchecked: true as const }));
  await db.update(vmConfig).set({ metadata: secrets ? merged({ templatePreviewSecrets: { requestId, ...secrets } }) : merged({}, ["templatePreviewSecrets"]) }).where(eq(vmConfig.vmId, vmId));
}

/**
 * Drops whatever is waiting: a preview (asked or answered), or an apply that was confirmed. For a
 * preview nothing was changed. For an apply the grant ends at once and the agent is no longer told
 * to apply; if it had already started, what it did stays and its report is still taken.
 */
export async function cancelTemplateRequest(actor: Actor, vmId: string): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentRow(actor.organizationId, vmId);
  const apply = applyingState(agent.metadata)?.apply;
  if (apply) {
    // Only the one field is written, in the database: a Confirm that is still finishing must not
    // be undone by what was read here, and must see that it was cancelled.
    await db
      .update(vmConfig)
      .set({ metadata: sql`jsonb_set(${vmConfig.metadata}, '{templateApplying,cancelledAt}', to_jsonb(${new Date().toISOString()}::text))` })
      .where(and(eq(vmConfig.vmId, vmId), sql`${vmConfig.metadata}->'templateApplying'->>'id' = ${apply.id}`));
    // By agent, not by the id stored with the apply: a Confirm cut off between issuing the grant and
    // recording it leaves a grant no record points at.
    await endGrantsForAgentAlone(actor.organizationId, vmId);
    await emit({ type: "template.apply_cancelled", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { vmId, name: agent.vm.name, template: apply.template, templateLabel: templateLabel(agent.metadata, apply.template) } });
  }
  await db.update(vmConfig).set({ metadata: merged({}, ["templateRequest", "templatePreview", "templateCode"]) }).where(eq(vmConfig.vmId, vmId));
  if (agent.metadata.templateCode) await forgetApplyCode(actor.organizationId, vmId, agent.metadata.templateCode, actor.userId);
  // So the agent learns now that nothing is waiting, and drops what it kept for the Files page.
  if (agent.vm.software?.features?.includes(REVIEW_FEATURE)) await pokeAgent(agent.vm);
}

/**
 * The template whose kept files the agent's Files page should still offer for review: the one in a
 * preview that is asked or shown. None once it is confirmed, cancelled or too old.
 */
export function reviewWanted(metadata: VmConfigMetadata | null | undefined, now = new Date()): string | null {
  if (applyingState(metadata, now)?.state === "live") return null;
  const shown = freshPreview(metadata, now);
  return pendingPreviewRequest(metadata, now, true)?.template ?? (shown?.state === "ok" ? shown.template : null);
}

/** How many second looks one preview gets, and how far apart: each costs the agent a run of its runner and a report. */
export const LOOKS_PER_PREVIEW = 6;
const LOOK_GAP_SECONDS = 20;

/** When each file a template keeps was last written, as the agent said: only for the template's own steps that are such files. */
function keptOf(template: SystemTemplate, body: TemplateReportBody): Record<string, string> {
  const keeps = new Set(template.steps.filter((s) => s.ifMissing && !s.setting).map((s) => s.id));
  return Object.fromEntries(Object.entries(body.kept ?? {}).filter(([id]) => keeps.has(id)));
}

/**
 * The agent's answer to a preview. Taken only for the preview that is waiting, and only about the
 * steps it was asked to check. The settings steps are read here, at this moment, and kept with it.
 * When each kept file was last written follows in a second message (`recordKeptFiles`): listing them
 * must not hold up or lose the answer itself.
 */
export async function recordTemplatePreview(agent: Agent, metadata: VmConfigMetadata, body: TemplateReportBody, now = new Date()): Promise<"ok" | "ignored"> {
  const request = pendingPreviewRequest(metadata, now, true);
  if (!request || request.id !== body.requestId || request.template !== body.template) return "ignored";
  if (request.refresh) return recordLook(agent, metadata, request, body, now);
  const template = templateOf(metadata, request.template);
  if (!template) return "ignored";
  const own = new Set(ownStepIds(template));
  const kept = keptOf(template, body);
  const steps = (body.report?.steps ?? [])
    .filter((s) => own.has(s.id))
    .map((s) => ({ id: s.id, status: s.status === "ok" ? ("ok" as const) : s.status === "would-change" ? ("would-change" as const) : ("failed" as const), ...(s.status === "ok" && s.message === "kept as it is" ? { kept: true as const } : {}), ...(s.status === "would-change" && s.message === CHECKED_WHEN_APPLIED ? { later: true as const } : {}), ...(s.status === "would-change" && s.message === NO_CONVERSATION ? { noConversation: true as const } : {}) }));
  const preview: StoredTemplatePreview = {
    requestId: request.id,
    template: request.template,
    at: now.toISOString(),
    state: body.missing ? "missing" : body.broken || (own.size > 0 && !body.report) ? "broken" : "ok",
    steps,
    settings: await previewSettings(agent, template),
    ...(Object.keys(kept).length ? { kept } : {}),
  };
  await db
    .update(vmConfig)
    .set({ metadata: merged({ templatePreview: preview }, ["templateRequest"]) })
    // Only while that request is still the one waiting: a newer one is not answered by an older check.
    .where(and(eq(vmConfig.vmId, agent.id), sql`${vmConfig.metadata}->'templateRequest'->>'id' = ${request.id}`));
  return "ok";
}

/**
 * The answer to a second look: only when each kept file was last written. It adds to the preview
 * that is shown and changes nothing else of it: the steps, the settings, its id and its time stay,
 * so a Confirm pressed with what the card showed a moment ago still names it. An answer that says
 * nothing, or whose preview is gone, changes nothing.
 */
async function recordLook(agent: Agent, metadata: VmConfigMetadata, request: NonNullable<VmConfigMetadata["templateRequest"]>, body: TemplateReportBody, now: Date): Promise<"ok"> {
  const shown = freshPreview(metadata, now);
  const template = templateOf(metadata, request.template);
  const kept = template ? keptOf(template, body) : {};
  const mine = and(eq(vmConfig.vmId, agent.id), sql`${vmConfig.metadata}->'templateRequest'->>'id' = ${request.id}`);
  if (!shown || shown.template !== request.template || shown.state !== "ok" || !Object.keys(kept).length) {
    await db.update(vmConfig).set({ metadata: merged({}, ["templateRequest"]) }).where(mine);
    return "ok";
  }
  // What they were at the first look stays the point of comparison through every later one.
  await db.update(vmConfig).set({ metadata: merged({ templatePreview: { ...shown, kept, baseline: request.baseline ?? shown.baseline ?? shown.kept } }, ["templateRequest"]) }).where(mine);
  return "ok";
}

/**
 * What follows a preview's answer: when each kept file was last written. Taken once, for the
 * preview that is shown and that has none yet.
 */
export async function recordKeptFiles(agent: Agent, metadata: VmConfigMetadata, body: TemplateReportBody, now = new Date()): Promise<"ok" | "ignored"> {
  const shown = freshPreview(metadata, now);
  if (!shown || shown.requestId !== body.requestId || shown.template !== body.template || shown.state !== "ok" || shown.kept) return "ignored";
  const template = templateOf(metadata, shown.template);
  const kept = template ? keptOf(template, body) : {};
  if (!Object.keys(kept).length) return "ignored";
  await db
    .update(vmConfig)
    .set({ metadata: merged({ templatePreview: { ...shown, kept } }) })
    .where(and(eq(vmConfig.vmId, agent.id), sql`${vmConfig.metadata}->'templatePreview'->>'requestId' = ${shown.requestId}`, sql`not (${vmConfig.metadata}->'templatePreview' ? 'kept')`));
  return "ok";
}

/**
 * A second look at the preview that is shown, asked for when the person comes back from the agent's
 * Files page: the agent says again when each kept file was last written, and the card says which
 * were edited since the first look. The preview that is shown stays, and stays confirmable, until
 * the new answer arrives; Confirm never waits for this. A preview gets a small number of looks, not
 * too close together, and their answers are not counted against the agent's reports for the hour:
 * looking again must never use up what the apply's own report needs.
 */
export async function recheckTemplatePreview(actor: Actor, vmId: string): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentRow(actor.organizationId, vmId);
  const preview = freshPreview(agent.metadata);
  // Nothing to look at again, or a look is already under way: not an error, there is just nothing to do.
  if (!preview || preview.state !== "ok" || !preview.kept || pendingPreviewRequest(agent.metadata) || applyingState(agent.metadata)?.state === "live") return;
  if (!agent.vm.software?.features?.includes(REVIEW_FEATURE)) return;
  const now = new Date();
  if ((preview.looks ?? 0) >= LOOKS_PER_PREVIEW || (preview.lookedAt && now.getTime() - new Date(preview.lookedAt).getTime() < LOOK_GAP_SECONDS * 1000)) return;
  const request = { id: cuid(), kind: "preview" as const, template: preview.template, at: now.toISOString(), byUserId: actor.userId, refresh: true as const, baseline: preview.baseline ?? preview.kept };
  await db
    .update(vmConfig)
    .set({ metadata: merged({ templateRequest: request, templatePreview: { ...preview, looks: (preview.looks ?? 0) + 1, lookedAt: now.toISOString() } }) })
    // Only over the preview it is a second look at.
    // Also over an earlier second look that the agent never answered: that one is over.
    .where(and(eq(vmConfig.vmId, vmId), sql`${vmConfig.metadata}->'templatePreview'->>'requestId' = ${preview.requestId}`, sql`(not (${vmConfig.metadata} ? 'templateRequest') or ${vmConfig.metadata}->'templateRequest'->>'refresh' = 'true')`));
  await pokeAgent(agent.vm);
}

/** Ends every confirmation that covers this agent and no other, except `keep`. */
async function endGrantsForAgentAlone(organizationId: string, vmId: string, keep?: string | null): Promise<void> {
  await db
    .update(templateApplyGrant)
    .set({ revokedAt: new Date() })
    .where(and(eq(templateApplyGrant.organizationId, organizationId), isNull(templateApplyGrant.revokedAt), sql`${templateApplyGrant.vmIds} = ${JSON.stringify([vmId])}::jsonb`, ...(keep ? [ne(templateApplyGrant.id, keep)] : [])));
}

/** The preview an owner can still confirm. */
export function freshPreview(metadata: VmConfigMetadata | null | undefined, now = new Date()): StoredTemplatePreview | null {
  const preview = metadata?.templatePreview;
  return preview && minutesSince(preview.at, now) < PREVIEW_MINUTES ? preview : null;
}

/** The template a preview was made for: the system one, or the organization's as it was kept with the preview. */
async function previewedTemplate(organizationId: string, metadata: VmConfigMetadata, preview: { template: string }) {
  let template = applyChoices().some((c) => c.id === preview.template) ? systemTemplate(preview.template) : null;
  if (isOrgTemplateId(preview.template)) {
    // What was previewed is what is applied: the template as it was kept with the preview, and only
    // while the organization still has it with those same files.
    const kept = metadata.templateSnapshots?.[preview.template];
    const now = await orgTemplateSnapshot(organizationId, preview.template);
    if (!kept || !now || now.hash !== kept.hash) throw new ORPCError("BAD_REQUEST", { message: "That template was deleted or changed since the preview. Preview it again." });
    template = kept.template;
  }
  if (!template) throw new ORPCError("BAD_REQUEST", { message: "That template can’t be applied." });
  return template;
}

/**
 * The template's Auto approve Allow rules this apply sets, for a firewall that keeps the rules
 * (docs/features/agent-templates.md). An Allow lets more through, so the firewall wants its code for
 * it; the apply's own code covers it: the firewall lists each rule in that code's message and adds it
 * once the code is right. Ask and Block rules only narrow and are made by the run, as before.
 */
export async function autoApproveRulesForApply(organizationId: string, agent: { id: string; name: string }, metadata: VmConfigMetadata, preview: { template: string; settings: Record<string, string> }): Promise<AutoApproveRule[]> {
  if (!(await firewallKeepsAutoApprove(organizationId))) return [];
  const template = await previewedTemplate(organizationId, metadata, preview);
  const rules = settingStepsOf(template)
    .filter((s) => s.setting.tool === "security_create_rule" && s.setting.values.effect === "allow" && preview.settings[s.id] === "change")
    .map((s) => {
      const input = prepareSetting({ ...agent, organizationId }, s.setting.tool, s.setting.values, "template").input as { name: string; description?: string; kinds?: string[]; titleLike?: string | null; titleMatch?: "contains" | "exact"; effect: "allow" };
      return itemToAutoRule(newAutoRuleId(), { ...input, vmId: agent.id });
    });
  // As many as the firewall takes with one apply.
  if (rules.length > AUTO_APPROVE_PER_APPLY) throw new ORPCError("BAD_REQUEST", { message: `A template can add at most ${AUTO_APPROVE_PER_APPLY} Auto approve Allow rules to an agent at once.` });
  return rules;
}

/** The firewall's limit on the Auto approve rules one apply adds to an agent. */
const AUTO_APPROVE_PER_APPLY = 20;

/**
 * The one Confirm. Issues the grant for exactly the settings steps the preview showed as to be set,
 * with this server's values, and tells the agent to apply. The template becomes the agent's when
 * the agent reports the run (`recordAppliedRun`).
 *
 * Not called from a page: `startTemplateApply` (template-code.server.ts) is what Apply runs, and it
 * comes here once the firewall has taken the confirmation code, or when none is asked. An agent that
 * asks for a code does nothing with an apply it holds no ticket for, whoever calls this.
 *
 * Two Confirms at once: the preview is taken by one statement, so only one of them goes on. If the
 * grant cannot be issued the preview is put back, and earlier grants are ended only after the new
 * one exists.
 */
export async function applyTemplateToAgent(actor: Actor, input: { vmId: string; requestId: string; timeZone?: string }, how: { noCode?: "nobody" | "old-agent" } = {}): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentRow(actor.organizationId, input.vmId);
  const metadata = agent.metadata;
  const preview = freshPreview(metadata);
  const stale = new ORPCError("BAD_REQUEST", { message: "That preview is no longer current. Ask for a new one." });
  if (!preview || preview.requestId !== input.requestId || preview.state !== "ok") throw stale;
  const template = await previewedTemplate(actor.organizationId, metadata, preview);
  const blocked = applyBlockedFor(metadata, { features: agent.vm.software?.features ?? null, status: agent.vm.status, createdAt: agent.vm.createdAt });
  if (blocked) throw new ORPCError("BAD_REQUEST", { message: BLOCKED[blocked] });

  // What was previewed as "will be set" or "set when there is a mailbox". A step that already held,
  // or could not be read, is not in the grant: if it is needed after all, the card asks for it.
  const steps = settingStepsOf(template).filter((s) => isSettingTool(s.setting.tool) && (preview.settings[s.id] === "change" || preview.settings[s.id] === "not-yet"));
  const apply: Applying = { id: cuid(), template: template.id, at: new Date().toISOString(), byUserId: actor.userId, ready: false, grantId: null, steps: steps.map((s) => s.id), preview: preview.requestId, ...(isBundle(metadata, template.id) ? { beside: true as const } : {}), ...(how.noCode ? { noCode: how.noCode } : {}), ...(input.timeZone ? { timeZone: input.timeZone } : {}) };
  const mine = sql`${vmConfig.metadata}->'templateApplying'->>'id' = ${apply.id}`;

  // Takes the preview: the one statement two Confirms race on.
  const taken = await db
    .update(vmConfig)
    .set({ metadata: merged({ templateApplying: apply }, ["templatePreview", "templateRequest", "templateCode"]) })
    .where(and(eq(vmConfig.vmId, input.vmId), sql`${vmConfig.metadata}->'templatePreview'->>'requestId' = ${preview.requestId}`))
    .returning({ id: vmConfig.id });
  if (!taken.length) throw stale;

  let grantId: string | null = null;
  let cancelled = false;
  try {
    if (steps.length) grantId = (await issueApplyGrant(actor, { templateName: template.id, vmIds: [input.vmId], steps: steps.map((s) => ({ stepId: s.id, tool: s.setting.tool, values: s.setting.values })) }, { minutes: APPLY_MINUTES, label: templateLabel(metadata, template.id) })).grantId;
    // One confirmation at a time for this agent. Earlier ones for it alone end here; one that covers
    // several agents ends for this agent only.
    await endGrantsForAgentAlone(actor.organizationId, input.vmId, grantId);
    await db
      .update(templateApplyGrant)
      .set({ finished: sql`${templateApplyGrant.finished} || jsonb_build_object(${input.vmId}::text, ${new Date().toISOString()}::text)` })
      .where(and(eq(templateApplyGrant.organizationId, actor.organizationId), isNull(templateApplyGrant.revokedAt), sql`${templateApplyGrant.vmIds} ? ${input.vmId}`, sql`jsonb_array_length(${templateApplyGrant.vmIds}) > 1`));
    // Handed to the agent from here on, unless it was cancelled while the grant was being issued.
    const ready = await db
      .update(vmConfig)
      .set({ metadata: sql`jsonb_set(jsonb_set(${vmConfig.metadata}, '{templateApplying,grantId}', ${JSON.stringify(grantId)}::jsonb), '{templateApplying,ready}', 'true'::jsonb)` })
      .where(and(eq(vmConfig.vmId, input.vmId), mine, sql`not (${vmConfig.metadata}->'templateApplying' ? 'cancelledAt')`))
      .returning({ id: vmConfig.id });
    cancelled = !ready.length;
  } catch (error) {
    // Nothing was confirmed: the grant just issued, if any, ends, and the preview is there again.
    // An earlier grant that was already ended stays ended; ending is always the safe side.
    if (grantId) await db.update(templateApplyGrant).set({ revokedAt: new Date() }).where(eq(templateApplyGrant.id, grantId)).catch(() => undefined);
    await db.update(vmConfig).set({ metadata: merged({ templatePreview: preview }, ["templateApplying"]) }).where(and(eq(vmConfig.vmId, input.vmId), mine, sql`not (${vmConfig.metadata}->'templateApplying' ? 'cancelledAt')`));
    throw error;
  }
  if (cancelled) {
    // Cancel has ended this agent's grants already, or ran before this one existed: end it here.
    if (grantId) await db.update(templateApplyGrant).set({ revokedAt: new Date() }).where(eq(templateApplyGrant.id, grantId));
    throw new ORPCError("BAD_REQUEST", { message: "This apply was cancelled." });
  }
  await emit({ type: "template.apply_asked", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { vmId: input.vmId, name: agent.vm.name, template: template.id, templateLabel: templateLabel(metadata, template.id), ...(apply.beside ? { bundle: true } : { before: metadata.templateApply ? (metadata.template ?? null) : null, beforeLabel: metadata.templateApply ? templateLabel(metadata, metadata.template) : null }), ...(how.noCode ? { noCode: how.noCode } : {}) } });
  await pokeAgent(agent.vm);
}

/**
 * The agent reports that it ran an apply. This is when the template becomes the agent's, in one
 * statement that succeeds only for the apply this server has on record, and only while that run can
 * still be going. A cancelled apply's run is taken within that time: it happened, and the card has
 * to say what the agent now has.
 */
export async function recordAppliedRun(agent: Agent, metadata: VmConfigMetadata, body: TemplateReportBody, run: StoredTemplateRun, now = new Date()): Promise<boolean> {
  const apply = metadata.templateApplying;
  if (!apply || !body.requestId || apply.id !== body.requestId || apply.template !== body.template) return false;
  // The agent did nothing: it asks for a confirmation code and held no ticket for this apply. The
  // apply is over, its grant ends, and the agent is known to ask for a code from now on.
  if (body.unconfirmed) {
    await db
      .update(vmConfig)
      .set({ metadata: sql`jsonb_set(${vmConfig.metadata}, '{templateApplying,unconfirmed}', 'true'::jsonb) || '{"templateCodeAsked": true}'::jsonb` })
      .where(and(eq(vmConfig.vmId, agent.id), sql`${vmConfig.metadata}->'templateApplying'->>'id' = ${apply.id}`));
    await endGrantsForAgentAlone(agent.organizationId, agent.id);
    return true;
  }
  // Only while such a run can still be going. Picked up within its half hour and run for its 45
  // minutes, it reports by minute 75; a cancelled one that had been picked up, within 45 minutes of
  // the cancel. Later than that it is not this apply's run, whoever sends it.
  if (minutesSince(apply.at, now) > APPLY_MINUTES + REPORT_MARGIN_MINUTES) return false;
  if (apply.cancelledAt && minutesSince(apply.cancelledAt, now) > APPLY_RUN_MINUTES + REPORT_MARGIN_MINUTES) return false;
  // One of the organization's templates that was deleted meanwhile does not become the agent's:
  // deleting it ended this apply, and there is nothing left to show for it.
  if (isOrgTemplateId(apply.template) && !(await orgTemplateExists(agent.organizationId, apply.template))) return false;
  const same = !!metadata.templateApply && metadata.template === apply.template;
  // The settings steps this server made under the apply's grant: its own record, not the agent's word.
  const [grant] = apply.grantId ? await db.select({ applied: templateApplyGrant.applied }).from(templateApplyGrant).where(eq(templateApplyGrant.id, apply.grantId)).limit(1) : [];
  const made = apply.steps.filter((id) => {
    const state = grant?.applied[`${agent.id}:${id}`];
    return !!state && !state.startsWith("pending");
  });
  const snapshot = metadata.templateSnapshots?.[apply.template];
  if (apply.beside && snapshot) {
    // A bundle: recorded beside the template, which stays the agent's, with its run, its checks and
    // what was confirmed under it. The version that was applied is kept in the record itself.
    // An earlier version of the same bundle (another id, the same name in its file) gives way to this one.
    const { [apply.template]: before, ...rest } = metadata.templateBundles ?? {};
    const slug = snapshot.template.name;
    // A run that did not happen (the agent could not get or run the files) changed nothing on the
    // agent: what was applied before, this version or an older one, stays on record.
    const happened = run.state === "applied";
    const others = happened ? Object.fromEntries(Object.entries(rest).filter(([, b]) => !slug || b.snapshot.template.name !== slug)) : rest;
    // As many as the agent keeps a record of (vm-agent `MAX_BESIDE`): the oldest give way.
    const kept = Object.fromEntries(Object.entries(others).sort(([, a], [, b]) => a.run.at.localeCompare(b.run.at)).slice(-(AGENT_BUNDLES_MAX - 1)));
    const entry = !happened && before?.run.state === "applied" ? { ...before, againFailedAt: run.at } : { snapshot, run, settingsMade: before?.snapshot.hash === snapshot.hash ? [...new Set([...before.settingsMade, ...made])] : made };
    const taken = await db
      .update(vmConfig)
      .set({ metadata: merged({ templateBundles: { ...kept, [apply.template]: entry }, templateSnapshots: snapshotsFor(metadata, [metadata.template]), ...(!metadata.timeZone && apply.timeZone ? { timeZone: apply.timeZone } : {}) }, ["templateApplying"]) })
      .where(and(eq(vmConfig.vmId, agent.id), sql`${vmConfig.metadata}->'templateApplying'->>'id' = ${apply.id}`))
      .returning({ id: vmConfig.id });
    return taken.length > 0;
  }
  const rows = await db
    .update(vmConfig)
    .set({
      metadata: merged(
        {
          template: apply.template,
          templateApply: true,
          templateRun: run,
          // The same template again keeps what was confirmed, made and ticked off under it.
          templateSettingsConfirmed: same ? [...new Set([...(metadata.templateSettingsConfirmed ?? []), ...apply.steps])] : apply.steps,
          templateSettingsMade: same ? [...new Set([...(metadata.templateSettingsMade ?? []), ...made])] : made,
          // Items of a bundle applied beside the template (`<bundle>:<item>`) stay ticked.
          ...(same ? {} : { templateTodoDone: (metadata.templateTodoDone ?? []).filter((id) => Object.keys(metadata.templateBundles ?? {}).some((bundle) => id.startsWith(`${bundle}:`))) }),
          ...(apply.grantId ? { templateGrantId: apply.grantId } : {}),
          ...(!metadata.timeZone && apply.timeZone ? { timeZone: apply.timeZone } : {}),
          ...(metadata.templateApply && metadata.template && !same ? { templatePrevious: { template: metadata.template, until: run.at, ...(isOrgTemplateId(metadata.template) ? { name: templateLabel(metadata, metadata.template) ?? undefined } : {}) } } : {}),
          // Only the template the agent has from now on is kept with it.
          templateSnapshots: snapshotsFor(metadata, [apply.template]),
          // A bundle this template carries is the template's from now on: its own record beside it goes.
          ...(metadata.templateBundles ? { templateBundles: Object.fromEntries(Object.entries(metadata.templateBundles).filter(([, b]) => !snapshot?.template.steps.some((step) => !!step.bundle && step.bundle === b.snapshot.template.name))) } : {}),
        },
        // What the agent said about the template it had, and what was waiting for it, no longer applies.
        ["templateApplying", "templateVerify", "templateRerun", "templateMailboxChange", ...(apply.grantId ? [] : (["templateGrantId"] as const))],
      ),
    })
    .where(and(eq(vmConfig.vmId, agent.id), sql`${vmConfig.metadata}->'templateApplying'->>'id' = ${apply.id}`))
    .returning({ id: vmConfig.id });
  return rows.length > 0;
}

/** The steps of a report that are a template's own, as they are stored. */
export const knownSteps = (template: SystemTemplate | null, steps: StoredStep[]): StoredStep[] => {
  const known = new Set((template?.steps ?? []).map((s) => s.id));
  return steps.filter((s) => known.has(s.id));
};

const WILL: Record<string, string> = { file: "Will be written", line: "Will be added", run: "Will be run", "controlclaw.setting": "Will be set", "openclaw.schedule": "Will be scheduled", "openclaw.mcp": "Will be added, or changed to match" };

/** For one of the organization's own templates: the hash of its files, and its steps that run a script. */
function orgOf(metadata: VmConfigMetadata | null | undefined, id: string): TemplateApplyView["org"] {
  const kept: TemplateSnapshot | undefined = isOrgTemplateId(id) ? metadata?.templateSnapshots?.[id] : undefined;
  return kept ? templateRuns(kept) : null;
}

/** How long the firewall is given to say where the code went before the card says it did not answer. */
const CODE_SEND_SECONDS = 150;

/**
 * Where the confirmation code for this preview is. Read-driven: a code that ran out, or a firewall
 * that never answered, is said as the reason the apply did not go through, with nothing to sweep.
 */
function codeView(metadata: VmConfigMetadata | null | undefined, previewId: string, now: Date): Pick<TemplateApplyView, "code" | "codeError"> {
  const code = metadata?.templateCode;
  if (!code || code.previewId !== previewId) return { code: null, codeError: null };
  if (code.status === "failed") return { code: null, codeError: code.error ?? "That didn’t go through. Apply again." };
  if (code.status === "queued") {
    if (minutesSince(code.at, now) * 60 > CODE_SEND_SECONDS) return { code: null, codeError: "Your firewall didn’t answer. Check it on the Firewall page, then apply again." };
    return { code: { id: code.id, state: "sending", summary: null, sentVia: null, expiresAt: null, attemptsLeft: null, checking: false }, codeError: null };
  }
  if (code.expiresAt && new Date(code.expiresAt).getTime() < now.getTime()) return { code: null, codeError: "The code expired. Apply again to get a new one." };
  return { code: { id: code.id, state: "waiting", summary: code.summary ?? null, sentVia: code.sentVia ?? null, expiresAt: code.expiresAt ?? null, attemptsLeft: code.attemptsLeft ?? null, checking: code.checking === true }, codeError: null };
}

/** The preview or apply as the console shows it. `done` says which to-do destinations are already done. */
export function templateApplyView(metadata: VmConfigMetadata | null | undefined, done: Partial<Record<string, boolean>> = {}, now = new Date(), features: string[] | null = null): TemplateApplyView | null {
  const head = (requestId: string, templateId: string, at: string) =>
    ({ requestId, template: { id: templateId, name: templateLabel(metadata, templateId) ?? templateId }, bundle: isBundle(metadata, templateId) || !!metadata?.templateApplying?.beside && metadata.templateApplying.template === templateId, org: orgOf(metadata, templateId), at, reason: null, code: null, codeError: null, noCode: null, steps: [], wouldChange: 0, unknown: 0, todo: [], worthApplying: false, review: false, rechecking: false, canRecheck: false }) satisfies Partial<TemplateApplyView>;
  const applying = applyingState(metadata, now);
  if (applying?.state === "live") return { ...head(applying.apply.id, applying.apply.template, applying.apply.at), phase: "applying", noCode: applying.apply.noCode ?? null };

  const request = metadata?.templateRequest;
  // A second look leaves the first answer on the card until its own arrives, or for good if it never does.
  // One the agent never answers is not said as "no answer" either: nobody asked a question the card should answer.
  const rechecking = !!request?.refresh && !!freshPreview(metadata, now);
  if (request && !request.refresh) {
    const age = minutesSince(request.at, now);
    if (age < PREVIEW_PICKUP_MINUTES) return { ...head(request.id, request.template, request.at), phase: "previewing" };
    // Not answered in time. Said for a while, so the person who asked sees it; then it is gone.
    if (age < PREVIEW_MINUTES) return { ...head(request.id, request.template, request.at), phase: "unavailable", reason: "no-answer" };
  }
  const preview = freshPreview(metadata, now);
  const template = templateOf(metadata, preview?.template);
  if (!preview || !template) {
    // An apply the agent never reported: said until it is dismissed or another is asked for.
    return applying?.state === "lapsed" ? { ...head(applying.apply.id, applying.apply.template, applying.apply.at), phase: "not-applied", reason: applying.apply.unconfirmed ? "no-code" : null } : null;
  }
  if (preview.state !== "ok") return { ...head(preview.requestId, preview.template, preview.at), phase: "unavailable", reason: preview.state === "missing" ? "no-such-template" : "no-report" };

  const secrets = metadata?.templatePreviewSecrets?.requestId === preview.requestId ? metadata.templatePreviewSecrets : null;
  const said = new Map(preview.steps.map((s) => [s.id, s.status]));
  const keptOnAgent = new Set(preview.steps.filter((s) => s.kept).map((s) => s.id));
  const laterOnAgent = new Set(preview.steps.filter((s) => s.later).map((s) => s.id));
  const steps: TemplatePreviewStep[] = template.steps.map((step) => {
    const common = { id: step.id, title: step.title ?? step.id, kind: step.kind, ...(step.optional ? { optional: true } : {}), ...(step.mcp ? { mcp: step.mcp.managed ? { managed: step.mcp.name } : step.mcp.command ? { runs: commandLine(step.mcp.command, step.mcp.args) } : { address: step.mcp.url ?? "" } } : {}) };
    if (step.setting) {
      const state = preview.settings[step.id] ?? "unchecked";
      if (state === "ok") return { ...common, change: "none", says: "Already set" };
      if (state === "change") return { ...common, change: "change", says: "Will be set" };
      if (state === "not-yet") return { ...common, change: "later", says: "Set when the agent has a mailbox" };
      return { ...common, change: "unknown", says: "Couldn’t be checked. If it needs setting, the card asks you afterwards" };
    }
    const status = said.get(step.id);
    if (status === "ok" && step.ifMissing) {
      const before = preview.baseline?.[step.id];
      const edited = !!before && !!preview.kept?.[step.id] && before !== preview.kept[step.id];
      return { ...common, change: "kept", says: edited ? "Kept as it is now: it was edited on the agent since this preview was first shown" : "Kept as it is: the agent already has this file", ...(edited ? { edited: true } : {}), ...(preview.kept?.[step.id] ? { reviewable: true } : {}) };
    }
    if (step.skill) {
      // A skill the agent changed is left as it is; the runner says so in one of its fixed messages.
      if (status === "ok" && keptOnAgent.has(step.id)) return { ...common, change: "kept", says: "Changed on this agent, kept as it is" };
      if (status === "ok") return { ...common, change: "none", says: step.skill.from ? "Already in place" : `Already switched ${step.skill.enabled ? "on" : "off"}` };
      if (status === "would-change") return { ...common, change: "change", says: step.skill.from ? "Will be installed" : `Will be switched ${step.skill.enabled ? "on" : "off"}` };
    }
    // A job that is there and tied to no conversation: OpenClaw never delivers its answer. Only that is corrected.
    if (step.schedule && status === "would-change" && preview.steps.some((s) => s.id === step.id && s.noConversation)) return { ...common, change: "change", says: "Will be corrected: the job exists but has no conversation to deliver to. Its time and message stay" };
    // A job a person paused or moved is the agent's now; the runner says so in one of its fixed messages.
    if (step.schedule && status === "ok") return keptOnAgent.has(step.id) ? { ...common, change: "kept", says: "Kept as it is: the agent has this job, paused or changed" } : { ...common, change: "none", says: "Already scheduled" };
    // A secret the server is given that the organization does not have (any more): said on its row.
    const lacks = step.mcp && secrets?.missing ? referencedSecrets({ steps: [step] }).filter((name) => secrets.missing!.includes(name)) : [];
    if (lacks.length) return { ...common, change: "unknown", says: `Cannot be applied: you have no secret called ${lacks.join(", ")}. Add ${lacks.length === 1 ? "it" : "them"} under Secrets, then ask again` };
    if (step.mcp && secrets?.unchecked && referencedSecrets({ steps: [step] }).length && status !== "ok") return { ...common, change: "unknown", says: "Its secrets couldn’t be checked: your firewall didn’t answer. Ask again in a moment" };
    if (step.mcp && status === "ok") return { ...common, change: "none", says: "Already set" };
    if (status === "ok") return { ...common, change: "none", says: "Already in place" };
    // A script step of one of the organization's templates: the agent runs no script of it before a code was given.
    if (status === "would-change" && laterOnAgent.has(step.id)) return { ...common, change: "later", says: "Checked when applied: the agent runs none of this template’s scripts before you confirm" };
    if (status === "would-change") return { ...common, change: "change", says: step.ifMissing ? "Will be written: the agent has no such file" : (WILL[step.kind] ?? "Will be set") };
    return { ...common, change: "unknown", says: "Couldn’t be checked" };
  });
  // A bundle is "what the agent has" when this same version of it was applied.
  const current = isBundle(metadata, preview.template) ? (metadata?.templateBundles?.[preview.template]?.snapshot.hash === metadata?.templateSnapshots?.[preview.template]?.hash ? preview.template : null) : metadata?.templateApply ? metadata.template : null;
  const wouldChange = steps.filter((s) => s.change === "change").length;
  const unknown = steps.filter((s) => s.change === "unknown").length;
  const code = codeView(metadata, preview.requestId, now);
  return {
    ...head(preview.requestId, preview.template, preview.at),
    phase: code.code ? "code" : "previewed",
    ...code,
    steps,
    wouldChange,
    unknown,
    todo: (template.todo ?? []).map((item) => ({ id: item.id, label: item.title, why: item.why, done: done[item.go] === true })),
    // A script that is only checked when applied may change something too.
    worthApplying: wouldChange > 0 || unknown > 0 || laterOnAgent.size > 0 || current !== preview.template,
    // Offered when the agent said it has such files and its Files page can show them next to the template's text.
    review: !!features?.includes(REVIEW_FEATURE) && steps.some((s) => s.reviewable),
    rechecking: rechecking && minutesSince(request!.at, now) < PREVIEW_PICKUP_MINUTES,
    canRecheck: (preview.looks ?? 0) < LOOKS_PER_PREVIEW,
  };
}
