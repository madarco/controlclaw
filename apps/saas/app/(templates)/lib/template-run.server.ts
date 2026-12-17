import "server-only";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { channelConnection } from "@/lib/db/schema/channels";
import { googleAccount, googleAssignment } from "@/lib/db/schema/google";
import { agentMeetings } from "@/lib/db/schema/meetings";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { doctorSession } from "@/lib/db/schema/doctor";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { issueApplyGrant, mayApply, pendingGrantSteps } from "./apply-grant.server";
import { APPLY_GRANT_MINUTES } from "./apply-grant.schema";
import { isSettingTool, prepareSetting, settingHolds } from "./setting-tools.server";
import { applyBlockedFor, applyChoices, asksCode, isBundle, takesOrgTemplate, applyingState, applyToHandOut, awaitingFirstRun, knownSteps, ownStepIds, pendingPreviewRequest, pokeAgent, recordAppliedRun, recordKeptFiles, recordTemplatePreview, reviewWanted, templateApplyView } from "./template-apply.server";
import { startSkillsFor } from "@/app/(skills)/lib/skill-installs.server";
import { orgTemplateChoices } from "./org-templates.server";
import { captureToHandOut, captureView, sweepCapture } from "./template-capture.server";
import type { OrgTemplateChoice } from "./org-templates.schema";
import { BUNDLES_FEATURE, isOrgTemplateId, needLabel, systemTemplate, templateLabel, templateOf, templateRuns, TODO_CHECKED, todoHref, type SystemTemplate, type SystemTemplateStep } from "./system-templates";
import { applyCodeHow } from "./apply-code.server";
import { NO_CONVERSATION } from "./template-run.schema";
import type { AppliedBundleView, AgentTemplateView, ApplyCodeHow, StoredStep, StoredTemplateRun, StoredTemplateVerify, TemplateReportBody, TemplateTodoItem, TemplateViewStep } from "./template-run.schema";

/**
 * Applying a template when an agent is created (docs/features/agent-templates.md).
 *
 * The control plane confirms the template's ControlClaw settings steps when an owner or admin
 * presses Create (or a button on the agent's card later), tells the agent which template, note and
 * time zone it was given when the agent asks, and keeps what the agent reports back. The agent does
 * the applying.
 *
 * One rule runs through this file: what the agent reports never decides what an owner is asked to
 * click, nor the state shown for a ControlClaw settings step. Those states are read here, from the
 * console's own data: whether the setting holds now (`settingHolds`) and whether this server ever
 * made it (`templateSettingsMade`, written only by `setting_apply`). The agent's reports are used
 * for the other steps, which only the agent can see.
 */

/** A grant made at create has to outlast provisioning; one made for a running agent lasts 30 minutes. */
export const CREATE_GRANT_MINUTES = 120;
/** Reports an agent may send in an hour. A healthy one sends a handful a day. */
export const REPORTS_PER_HOUR = 20;
/** A check of a bundle applied beside the template is stored at most this often, for each bundle. */
export const BUNDLE_VERIFY_GAP_SECONDS = 120;
/** How long a request to run steps again waits for the agent, the life of its grant. */
const RERUN_MINUTES = APPLY_GRANT_MINUTES;
/** How long the agent may take over the steps once it has picked them up: the runner's own limit. */
const RERUN_RUN_MINUTES = 45;

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type SettingStep = SystemTemplateStep & { setting: NonNullable<SystemTemplateStep["setting"]> };
/** What the server itself found for a settings step. */
export type SettingState = "ok" | "unconfirmed" | "pending" | "changed-since" | "unchecked" | "not-yet";

/** The settings steps of a template: one of the release, or the organization's as the agent was given it (`templateOf`). */
export const settingSteps = (template: SystemTemplate | null | undefined): SettingStep[] => (template?.steps ?? []).filter((s): s is SettingStep => !!s.setting);

/** Merges fields into `vm_config.metadata` in the database, so two writers do not undo each other. */
export { mergeMetadata as mergeTemplateMetadata };
async function mergeMetadata(vmId: string, fields: Partial<VmConfigMetadata>, remove: Array<keyof VmConfigMetadata> = []): Promise<void> {
  const merged = sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) || ${JSON.stringify(fields)}::jsonb`;
  await db
    .update(vmConfig)
    .set({ metadata: remove.reduce((value, key) => sql`(${value}) - ${key}::text`, merged) })
    .where(eq(vmConfig.vmId, vmId));
}

/**
 * Whether an agent created now will have its template applied: only when this release has that
 * template, and never when the agent starts from a backup (the restore brings its own setup, and
 * the two have no order). Decided once, at create. An agent created as "Personal assistant" before
 * that template has files stays as it is when the files ship later. The same for an onboarding
 * draft saved before templates did anything (`chosenBeforeTemplates`): its `support` was a label,
 * not today's Support agent template. One of the organization's own templates always has files: the
 * caller has read it.
 */
export function templateAppliesAtCreate(templateId: string | null | undefined, options: { restoringFromBackup?: boolean; chosenBeforeTemplates?: boolean } = {}): boolean {
  return (!!systemTemplate(templateId) || isOrgTemplateId(templateId)) && !options.restoringFromBackup && !options.chosenBeforeTemplates;
}

/**
 * Pressing Create is the owner's one confirmation for the template's ControlClaw settings steps:
 * the grant is issued here, for exactly those steps and this agent. Someone who may not change
 * those settings gets no grant, and the steps stay unconfirmed. Never throws: a template must not
 * be able to fail the creation of an agent.
 */
export async function confirmTemplateAtCreate(input: { vmId: string; templateId: string | null | undefined; actor: Actor | null }): Promise<void> {
  try {
    if (!input.templateId || !input.actor || !mayApply(input.actor.memberRole)) return;
    const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, input.vmId)).limit(1);
    // Nothing will be applied to this agent (it starts from a backup), so there is nothing to confirm.
    if (!config?.metadata?.templateApply) return;
    const steps = settingSteps(templateOf(config.metadata, input.templateId)).filter((s) => isSettingTool(s.setting.tool));
    if (!steps.length) return;
    const grant = await issueApplyGrant(
      input.actor,
      { templateName: input.templateId, vmIds: [input.vmId], steps: steps.map((s) => ({ stepId: s.id, tool: s.setting.tool, values: s.setting.values })) },
      { minutes: CREATE_GRANT_MINUTES, label: templateLabel(config.metadata, input.templateId) },
    );
    await mergeMetadata(input.vmId, { templateGrantId: grant.grantId, templateSettingsConfirmed: steps.map((s) => s.id) });
  } catch (error) {
    console.error("[templates] could not confirm the template's settings at create", { vmId: input.vmId, error });
  }
}

/** A request to run steps again that the agent can still pick up. */
function pendingRerun(metadata: VmConfigMetadata | null | undefined, now = new Date(), minutes = RERUN_MINUTES): NonNullable<VmConfigMetadata["templateRerun"]> | null {
  const rerun = metadata?.templateRerun;
  return rerun && now.getTime() - new Date(rerun.at).getTime() < minutes * 60_000 ? rerun : null;
}

/**
 * The state of each ControlClaw settings step, read by the server: does it hold now, did this
 * server ever make it, is a confirmation waiting for the agent. A read that cannot be done now (the
 * firewall is restarting) is `unchecked`, never a guess.
 */
export async function readSettingStates(agent: { id: string; name: string; organizationId: string }, metadata: VmConfigMetadata, bundleId?: string): Promise<Record<string, SettingState>> {
  // For a bundle applied beside the template: its own steps, and what was made under its own apply.
  const bundle = bundleId ? metadata.templateBundles?.[bundleId] : null;
  const templateId = bundleId ?? metadata.template;
  const steps = settingSteps(bundleId ? bundle?.snapshot.template : templateOf(metadata, metadata.template));
  if (!steps.length || !templateId) return {};
  const made = new Set(bundle ? bundle.settingsMade : (metadata.templateSettingsMade ?? []));
  const pending = await pendingGrantSteps(agent, templateId).catch(() => new Set<string>());
  const entries = await Promise.all(
    steps.map(async (step): Promise<[string, SettingState]> => {
      if (!isSettingTool(step.setting.tool)) return [step.id, "unconfirmed"];
      try {
        // For a page, so nothing here waits for the firewall: what it last said, or "could not be checked".
        const state = await settingHolds(agent, prepareSetting(agent, step.setting.tool, step.setting.values, "template"), { fresh: false });
        if (state.holds) return [step.id, "ok"];
        if (state.nothingYet) return [step.id, "not-yet"];
        if (pending.has(step.id)) return [step.id, "pending"];
        return [step.id, made.has(step.id) ? "changed-since" : "unconfirmed"];
      } catch {
        return [step.id, "unchecked"];
      }
    }),
  );
  return Object.fromEntries(entries);
}

/**
 * An owner or admin asks, on the agent's card, for steps to be run again:
 * - `confirm`: settings steps that were never confirmed;
 * - `set-again`: settings steps this server made and that are different now;
 * - `try-again`: other steps that failed.
 * Which steps those are is worked out here, and for settings steps a grant is issued for exactly
 * them, with the server's own values. The agent finds the request the next time it asks (within
 * two minutes) and runs only those steps.
 */
export async function rerunTemplateForAgent(actor: Actor, vmId: string, what: "confirm" | "set-again" | "try-again"): Promise<AgentTemplateView> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const view = await runGetAgentTemplate(actor.organizationId, vmId, actor.memberRole);
  const [row] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, vmId)).limit(1);
  if (!row?.metadata?.templateApply || !row.metadata.template) throw new ORPCError("NOT_FOUND");
  // Once the agent has applied the rest of its template: it runs these steps on their own.
  if (row.metadata.templateRun?.state !== "applied") throw new ORPCError("BAD_REQUEST", { message: "The agent has not applied its template yet. Try again in a few minutes." });
  // While another template is being applied, the steps of the one it has are left alone.
  if (applyingState(row.metadata)?.state === "live") throw new ORPCError("BAD_REQUEST", { message: "The agent is applying another template. Wait for it, or cancel that apply first." });
  const ids = what === "confirm" ? view.unconfirmed : what === "set-again" ? view.changedSince : view.failed;
  if (!ids.length) throw new ORPCError("BAD_REQUEST", { message: what === "try-again" ? "No step is waiting to be tried again." : "Nothing is waiting to be confirmed." });
  let grantId: string | null = null;
  if (what !== "try-again") {
    const steps = settingSteps(templateOf(row.metadata, row.metadata.template)).filter((s) => ids.includes(s.id) && isSettingTool(s.setting.tool));
    if (!steps.length) throw new ORPCError("BAD_REQUEST", { message: "Nothing is waiting to be confirmed." });
    // One confirmation at a time: an earlier one for this agent alone that was not used up ends
    // here, so pressing the button twice does not leave a second grant to make the step again later.
    await db
      .update(templateApplyGrant)
      .set({ revokedAt: new Date() })
      .where(and(eq(templateApplyGrant.organizationId, actor.organizationId), eq(templateApplyGrant.templateName, row.metadata.template), isNull(templateApplyGrant.revokedAt), sql`${templateApplyGrant.vmIds} = ${JSON.stringify([vmId])}::jsonb`));
    const grant = await issueApplyGrant(actor, { templateName: row.metadata.template, vmIds: [vmId], steps: steps.map((s) => ({ stepId: s.id, tool: s.setting.tool, values: s.setting.values })) }, { label: templateLabel(row.metadata, row.metadata.template) });
    grantId = grant.grantId;
    await mergeMetadata(vmId, { templateSettingsConfirmed: [...new Set([...(row.metadata.templateSettingsConfirmed ?? []), ...steps.map((s) => s.id)])] });
  }
  await mergeMetadata(vmId, { templateRerun: { grantId, steps: ids, at: new Date().toISOString() } }, ["templateRerunFailed"]);
  // An agent that asks only now and then is told to ask now. One with older software asks every two minutes by itself.
  const [agent] = await db.select().from(vm).where(and(eq(vm.id, vmId), eq(vm.organizationId, actor.organizationId))).limit(1);
  if (agent?.software?.features?.includes("templates_apply")) await pokeAgent(agent);
  return runGetAgentTemplate(actor.organizationId, vmId, actor.memberRole);
}

export type TemplateAssignment = {
  template: string | null;
  note: string;
  name: string;
  timeZone: string;
  runId: string | null;
  /** Steps an owner or admin asked for again, for the agent to run now. */
  /** `at` tells two requests for the same steps apart: the agent runs each request once. */
  rerun: { runId: string | null; steps: string[]; at: string } | null;
  /** A preview or an apply an owner or admin asked for on this running agent (template-apply.server.ts). */
  request: { id: string; kind: "preview" | "apply"; template: string; steps: string[]; runId: string | null; /** A bundle: the agent keeps its template and records the bundle beside it. Said with the preview too, so the firewall's code is for exactly that. */ beside?: true; /** For an apply: the preview it was confirmed from, which the firewall's ticket names. */ preview?: string; bundle?: { hash: string }; /** A second look: only say when the kept files were last written. */ look?: true } | null;
  /** The template whose kept files the agent's Files page should still offer for review, or null: the agent drops what it kept for any other. */
  review?: string | null;
  /** An owner or admin pressed Save as template: the agent reads its setup and sends it, once, under this id. */
  capture?: { id: string } | null;
  /** The skills of the organization's directory a new agent starts with, each as a payload to fetch (skill-installs.server.ts). */
  skills?: { id: string; items: Array<{ payload: string; hash: string; runId: string | null }> } | null;
  /**
   * Set when `template` is one of the organization's own: the hash of its files. The agent fetches
   * them (`/api/vm-agent/template/bundle`) and runs them only if they have this hash.
   */
  bundle?: { hash: string };
};

/** The hash of an organization's template as this agent was given it; nothing for a system template. */
const bundleOf = (metadata: VmConfigMetadata | null | undefined, id: string | null | undefined): { bundle?: { hash: string } } => {
  const hash = isOrgTemplateId(id) ? metadata?.templateSnapshots?.[id]?.hash : undefined;
  return hash ? { bundle: { hash } } : {};
};

/** The failing steps of a check whose job has no conversation to deliver to, by the runner's fixed word for it. */
function noConversationOf(steps: StoredStep[], own: Array<{ id: string }>): { noConversation?: string[] } {
  const ids = steps.filter((s) => s.status === "failed" && s.message === NO_CONVERSATION && own.some((o) => o.id === s.id)).map((s) => s.id);
  return ids.length ? { noConversation: ids } : {};
}
/** `morning-brief` as "the morning brief has no conversation to deliver to: …". The name is the template's, never the agent's. */
export const noConversationWords = (name: string) => `the ${name.replaceAll("-", " ")} has no conversation to deliver to, so its answer is never sent. Try again ties it to the agent's own conversation; its time and its message stay`;

/**
 * An agent created from one of the organization's templates whose software cannot take one
 * (`templates_org`): the console deploys before the agents' software does, so for a while a new
 * agent may be such a box. It is not told its template. It then applies nothing and records
 * nothing, and when it has been updated it asks again and is told. `unknown`: the agent has not
 * said what its software can do yet, so nothing is decided.
 */
export function orgTemplateHeld(metadata: VmConfigMetadata | null | undefined, features: string[] | null | undefined): "held" | "unknown" | null {
  if (!metadata?.templateApply || !isOrgTemplateId(metadata.template) || metadata.templateRun?.template === metadata.template) return null;
  if (!features) return "unknown";
  return takesOrgTemplate(features, templateOf(metadata, metadata.template)) ? null : "held";
}

/**
 * What an agent is told when it asks: its template, the note, its name, its time zone and the run
 * id of its grant. `not-yet`: ask again in a moment (the route answers 503).
 */
export async function templateAssignment(vmRow: { id: string; name: string; role: string; organizationId?: string; software?: { features?: string[] } | null }): Promise<TemplateAssignment | "not-yet"> {
  const none: TemplateAssignment = { template: null, note: "", name: "", timeZone: "UTC", runId: null, rerun: null, request: null };
  if (vmRow.role !== "openclaw") return none;
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, vmRow.id)).limit(1);
  const metadata = config?.metadata ?? null;
  // The agent asks at least every quarter of an hour: the moment a draft nobody saved is removed.
  await sweepCapture(vmRow.id, metadata).catch(() => undefined);
  const held = orgTemplateHeld(metadata, vmRow.software?.features ?? null);
  // Told "no template" it would settle on that until its next start: so it is asked to come back.
  if (held === "unknown") return "not-yet";
  if (held === "held") {
    // The confirmation given at Create is not left open for a box that cannot use it. When the
    // agent has been updated its settings steps wait on the card for an owner or admin to confirm.
    if (metadata?.templateGrantId) {
      await db.update(templateApplyGrant).set({ revokedAt: new Date() }).where(and(eq(templateApplyGrant.id, metadata.templateGrantId), isNull(templateApplyGrant.revokedAt)));
      await mergeMetadata(vmRow.id, {}, ["templateGrantId", "templateSettingsConfirmed"]);
    }
  }
  // Only an agent created with a template to apply. One made before templates has an id stored
  // too, and is told it has none: nothing is ever applied to it, now or after a later release.
  // A confirmed apply first, for as long as it is handed out; otherwise a preview that is waiting.
  // A preview names the steps to check: the ones only the agent can see. The settings steps are read here.
  const applying = applyToHandOut(metadata);
  const preview = applying ? null : pendingPreviewRequest(metadata);
  const previewed = templateOf(metadata, preview?.template);
  const asked: TemplateAssignment["request"] = applying
    ? { id: applying.id, kind: "apply", template: applying.template, steps: [], runId: applying.grantId, ...(applying.preview ? { preview: applying.preview } : {}), ...(applying.beside ? { beside: true as const } : {}), ...bundleOf(metadata, applying.template) }
    : preview && previewed
      ? { id: preview.id, kind: "preview", template: preview.template, steps: ownStepIds(previewed), runId: null, ...(isBundle(metadata, preview.template) ? { beside: true as const } : {}), ...bundleOf(metadata, preview.template), ...(preview.refresh ? { look: true as const } : {}) }
      : null;
  // An agent that is not told its own template yet still takes what an owner asks of it, when its
  // software can: a preview or an apply of a system template. Not one of the organization's own.
  const request = held === "held" && isOrgTemplateId(asked?.template) ? null : asked;
  // The note and the zone go with a request too: a preview fills files the same way an apply does.
  // An agent with a firewall applies with the zone its preview was made with, so the preview is
  // told the same one the apply would be: the person's own, for an agent that has none yet.
  const timeZone = metadata?.timeZone ?? applying?.timeZone ?? preview?.timeZone ?? "UTC";
  // Asked only when something was recorded for this agent: an agent with no skills to start with costs no query here.
  const skills = vmRow.organizationId ? await startSkillsFor({ id: vmRow.id, organizationId: vmRow.organizationId, role: vmRow.role, name: vmRow.name, software: vmRow.software }) : null;
  if (!metadata?.templateApply || held === "held") return { ...none, note: request ? (metadata?.note ?? "") : "", name: metadata?.displayName ?? vmRow.name, timeZone, request, review: reviewWanted(metadata), capture: captureToHandOut(metadata), ...(skills ? { skills } : {}) };
  const rerun = pendingRerun(metadata);
  return {
    template: metadata.template ?? null,
    note: metadata.note ?? "",
    name: metadata.displayName ?? vmRow.name,
    timeZone,
    runId: metadata.templateGrantId ?? null,
    rerun: rerun ? { runId: rerun.grantId, steps: rerun.steps, at: rerun.at } : null,
    request,
    review: reviewWanted(metadata),
    capture: captureToHandOut(metadata),
    ...(skills ? { skills } : {}),
    ...bundleOf(metadata, metadata.template),
  };
}

/**
 * Counts this report against the agent's hour, in one statement, so reports sent together cannot
 * all read the same count. False when the hour is used up.
 */
async function withinReportLimit(vmId: string, now: Date): Promise<boolean> {
  const fresh = JSON.stringify({ since: now.toISOString(), count: 1 });
  const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
  const rows = await db
    .update(vmConfig)
    .set({
      metadata: sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) || jsonb_build_object('templateReports',
        case when ${vmConfig.metadata}->'templateReports' is null or (${vmConfig.metadata}->'templateReports'->>'since')::timestamptz < ${hourAgo}::timestamptz
          then ${fresh}::jsonb
          else jsonb_build_object('since', ${vmConfig.metadata}->'templateReports'->>'since', 'count', (${vmConfig.metadata}->'templateReports'->>'count')::int + 1)
        end)`,
    })
    .where(
      and(
        eq(vmConfig.vmId, vmId),
        sql`(${vmConfig.metadata}->'templateReports' is null or (${vmConfig.metadata}->'templateReports'->>'since')::timestamptz < ${hourAgo}::timestamptz or (${vmConfig.metadata}->'templateReports'->>'count')::int < ${REPORTS_PER_HOUR})`,
      ),
    )
    .returning({ id: vmConfig.id });
  return rows.length > 0;
}

/**
 * Keeps what the agent reported, for the steps only the agent can see. Only from an agent that was
 * given a template to apply, and only about that template's own steps. What it says about
 * ControlClaw settings steps is stored with the rest and never used: their state is read here.
 */
export async function recordTemplateReport(vmRow: { id: string; organizationId: string; name: string; role: string }, body: TemplateReportBody, now = new Date()): Promise<"ok" | "ignored" | "too-many"> {
  if (vmRow.role !== "openclaw") return "ignored";
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, vmRow.id)).limit(1);
  const metadata = config?.metadata;
  // The answer to a preview is about a template the agent may not have: its own rules, before the rest.
  if (body.kind === "preview") {
    if (!metadata) return "ignored";
    const waiting = pendingPreviewRequest(metadata, now, true);
    const self = { id: vmRow.id, name: metadata.displayName ?? vmRow.name, organizationId: vmRow.organizationId };
    // What follows an answer that was already taken: when each kept file was last written. Once per preview.
    if (!waiting || waiting.id !== body.requestId) return body.kept && !body.report ? recordKeptFiles(self, metadata, body, now) : "ignored";
    // The answer to a second look is not counted against the hour: the console asked for it, a few
    // times per preview at most, and it must not use up what an apply's own report needs.
    if (!waiting.refresh && !(await withinReportLimit(vmRow.id, now))) return "too-many";
    return recordTemplatePreview({ id: vmRow.id, name: metadata.displayName ?? vmRow.name, organizationId: vmRow.organizationId }, metadata, body, now);
  }
  // The run of an apply an owner confirmed: this is when that template becomes the agent's.
  if (body.kind === "run" && body.requestId && metadata?.templateApplying?.id === body.requestId && metadata.templateApplying.template === body.template) {
    if (!(await withinReportLimit(vmRow.id, now))) return "too-many";
    // Refused for want of a confirmation code: nothing ran, so there is no run to keep.
    if (body.unconfirmed) return (await recordAppliedRun({ id: vmRow.id, name: vmRow.name, organizationId: vmRow.organizationId }, metadata, body, { template: body.template, at: now.toISOString(), state: "broken", result: null, restart: null, steps: [], needs: [] }, now)) ? "ok" : "ignored";
    const result = body.report?.result ?? null;
    const applied: StoredTemplateRun = {
      template: body.template,
      at: now.toISOString(),
      state: body.missing ? "missing" : body.broken || !body.report ? "broken" : "applied",
      result: result === "would-change" ? null : result,
      restart: body.report?.restart ?? null,
      steps: knownSteps(templateOf(metadata, body.template), body.report?.steps ?? []),
      needs: [],
    };
    if (!(await recordAppliedRun({ id: vmRow.id, name: vmRow.name, organizationId: vmRow.organizationId }, metadata, body, applied, now))) return "ignored";
    // An apply starts from the template's own files: what an earlier repair changed on this agent is gone.
    // Not for a bundle applied beside the template: the template's files, and its repair, are as they were.
    if (metadata.templateRepaired && !metadata.templateApplying.beside && !body.report?.repaired?.length) await mergeMetadata(vmRow.id, {}, ["templateRepaired"]);
    if (applied.state === "applied")
      await emit({
        type: applied.result === "failed" ? "template.apply_failed" : "template.applied",
        organizationId: vmRow.organizationId,
        payload: { vmId: vmRow.id, name: vmRow.name, template: body.template, templateLabel: templateLabel(metadata, body.template), ...(metadata.templateApplying.beside ? { bundle: true } : {}), changed: applied.steps.filter((s) => s.status === "changed").length, failed: applied.steps.filter((s) => s.status === "failed").map((s) => s.id) },
      });
    return "ok";
  }
  // A check of a bundle that was applied beside the template: kept with that bundle, and only about its own steps.
  const beside = body.kind === "verify" ? metadata?.templateBundles?.[body.template] : undefined;
  if (beside) {
    // Not counted against the agent's hour: a round of checks sends one report per bundle, and that
    // must not use up what a preview or an apply needs. Each bundle's check is taken at most once
    // in a while instead, so this cannot be written to without limit either.
    if (beside.verify && now.getTime() - new Date(beside.verify.at).getTime() < BUNDLE_VERIFY_GAP_SECONDS * 1000) return "ok";
    if (!body.report) return "ok";
    const own = beside.snapshot.template.steps.filter((s) => !s.setting);
    const ok = new Set((body.report.steps ?? []).filter((s) => s.status === "ok").map((s) => s.id));
    const verify: StoredTemplateVerify = { template: body.template, at: now.toISOString(), holds: own.filter((s) => ok.has(s.id)).length, total: own.length, failing: own.filter((s) => !ok.has(s.id)).map((s) => s.id), ...noConversationOf(body.report.steps ?? [], own) };
    // Only that bundle's entry, in the database, and only while it is still the version that was checked.
    await db
      .update(vmConfig)
      .set({ metadata: sql`jsonb_set(${vmConfig.metadata}, ${`{templateBundles,${body.template},verify}`}::text[], ${JSON.stringify(verify)}::jsonb)` })
      .where(and(eq(vmConfig.vmId, vmRow.id), sql`${vmConfig.metadata}->'templateBundles'->${body.template}->'snapshot'->>'hash' = ${beside.snapshot.hash}`));
    return "ok";
  }
  if (!metadata?.templateApply || metadata.template !== body.template) return "ignored";
  if (!(await withinReportLimit(vmRow.id, now))) return "too-many";
  const template = templateOf(metadata, body.template);
  const settings = new Set(settingSteps(template).map((s) => s.id));
  const known = new Set((template?.steps ?? []).map((s) => s.id));
  const steps: StoredStep[] = (body.report?.steps ?? []).filter((s) => known.has(s.id));
  const previous = metadata.templateRun?.template === body.template ? metadata.templateRun : null;

  // An update of the agent shipped other files for this template, so the repair is no longer in
  // use. Whatever report says so (a check, a run, steps run again): the line goes, and Activity
  // says why, once.
  if (metadata.templateRepaired && body.report?.repairOutdated) {
    await mergeMetadata(vmRow.id, {}, ["templateRepaired"]);
    await emit({ type: "template.repair_outdated", organizationId: vmRow.organizationId, payload: { vmId: vmRow.id, name: vmRow.name, template: body.template, templateLabel: templateLabel(metadata, body.template), steps: metadata.templateRepaired.steps } });
  }

  if (body.kind === "repair") {
    // Only after a repair of a template step that this server recorded for this agent. The
    // transcript is kept seven days on the firewall, and the changes can be read again that long.
    if (!body.session || !body.report || !template || !previous) return "ignored";
    const [session] = await db
      .select({ id: doctorSession.id })
      .from(doctorSession)
      .where(and(eq(doctorSession.id, body.session), eq(doctorSession.vmId, vmRow.id), eq(doctorSession.organizationId, vmRow.organizationId), eq(doctorSession.kind, "template-repair"), inArray(doctorSession.state, ["running", "ended", "failed"]), gt(doctorSession.createdAt, new Date(now.getTime() - 8 * 24 * 3600_000))))
      .limit(1);
    if (!session) return "ignored";
    const own = template.steps.filter((s) => !settings.has(s.id));
    const holds = new Set(steps.filter((s) => s.status === "ok").map((s) => s.id));
    // A check changes nothing, so a step it finds holding is one that holds now, also where the run said it failed.
    const merged = previous.steps.map((s) => (holds.has(s.id) && s.status === "failed" ? { ...s, status: "ok" as const, message: "holds" } : s));
    const failed = merged.some((s) => s.status === "failed" && !settings.has(s.id) && !template.steps.find((t) => t.id === s.id)?.optional);
    const repaired = (body.report.repaired ?? []).filter((id) => own.some((s) => s.id === id));
    const verify: StoredTemplateVerify = { template: body.template, at: now.toISOString(), holds: own.filter((s) => holds.has(s.id)).length, total: own.length, failing: own.filter((s) => !holds.has(s.id)).map((s) => s.id), ...noConversationOf(steps, own) };
    await mergeMetadata(
      vmRow.id,
      {
        templateRun: { ...previous, steps: merged, result: failed ? "failed" : previous.result === "failed" ? "changed" : previous.result },
        templateVerify: verify,
        ...(repaired.length ? { templateRepaired: { template: body.template, sessionId: session.id, at: now.toISOString(), steps: repaired } } : {}),
      },
      repaired.length ? [] : ["templateRepaired"],
    );
    if (repaired.length && metadata.templateRepaired?.sessionId !== session.id)
      await emit({ type: "template.step_repaired", organizationId: vmRow.organizationId, payload: { vmId: vmRow.id, name: vmRow.name, template: body.template, templateLabel: templateLabel(metadata, body.template), steps: repaired, holds: !failed } });
    return "ok";
  }

  if (body.kind === "verify") {
    if (!body.report || !template) return "ok";
    // The steps a repair changed are the ones the agent still runs from its repair folder. When it
    // says it runs none, the template was applied again and its own scripts are back.
    if (metadata.templateRepaired && !(body.report.repaired ?? []).length) {
      await mergeMetadata(vmRow.id, {}, ["templateRepaired"]);
    }
    // The agent's own steps only. The settings steps are counted from the server's reading.
    const own = template.steps.filter((s) => !settings.has(s.id));
    const ok = new Set(steps.filter((s) => s.status === "ok").map((s) => s.id));
    const verify: StoredTemplateVerify = { template: body.template, at: now.toISOString(), holds: own.filter((s) => ok.has(s.id)).length, total: own.length, failing: own.filter((s) => !ok.has(s.id)).map((s) => s.id), ...noConversationOf(steps, own) };
    await mergeMetadata(vmRow.id, { templateVerify: verify });
    return "ok";
  }

  if (body.kind === "rerun") {
    // Only an answer to a request that is waiting, and only about the steps that request named.
    // Picked up within the half hour, and the run itself may take its 45 minutes (vm-agent RUN_TIMEOUT_MS).
    const rerun = pendingRerun(metadata, now, RERUN_MINUTES + RERUN_RUN_MINUTES);
    // The agent could not run them: the files that were applied could not be had. Kept for the card.
    if (rerun && previous && body.missing && !body.report) {
      await mergeMetadata(vmRow.id, { templateRerunFailed: { steps: rerun.steps, at: now.toISOString() } }, ["templateRerun"]);
      return "ok";
    }
    if (!rerun || !previous || !body.report) return "ignored";
    const asked = new Set(rerun.steps);
    const again = steps.filter((s) => asked.has(s.id));
    const order = new Map((template?.steps ?? []).map((s, i) => [s.id, i]));
    const merged = previous.steps.filter((s) => !again.some((n) => n.id === s.id)).concat(again).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const failed = merged.some((s) => s.status === "failed" && !settings.has(s.id) && !template?.steps.find((t) => t.id === s.id)?.optional);
    // The last check is older than this answer for the steps that ran again, so it is brought up to
    // date for them: a step that now holds would otherwise stay "does not hold" until the next check.
    const checked = metadata.templateVerify?.template === body.template ? metadata.templateVerify : null;
    const own = new Set(again.filter((s) => !settings.has(s.id)).map((s) => s.id));
    const stillFailing = again.filter((s) => own.has(s.id) && s.status !== "ok" && s.status !== "changed").map((s) => s.id);
    const failing = checked ? checked.failing.filter((id) => !own.has(id)).concat(stillFailing) : [];
    await mergeMetadata(
      vmRow.id,
      {
        templateRun: { ...previous, steps: merged, result: failed ? "failed" : previous.result === "failed" ? "changed" : previous.result },
        ...(checked ? { templateVerify: { ...checked, failing, holds: checked.total - failing.length, noConversation: (checked.noConversation ?? []).filter((id) => failing.includes(id) && !own.has(id)) } } : {}),
      },
      ["templateRerun"],
    );
    return "ok";
  }

  const result = body.report?.result ?? null;
  const run: StoredTemplateRun = {
    template: body.template,
    at: now.toISOString(),
    state: body.unconfirmed ? "needs-code" : body.missing ? "missing" : body.broken || !body.report ? "broken" : "applied",
    result: result === "would-change" ? null : result,
    restart: body.report?.restart ?? null,
    steps,
    needs: (body.report?.needs ?? []).filter((n) => n.step === "" || known.has(n.step)),
  };
  await mergeMetadata(vmRow.id, { templateRun: run }, metadata.templateRepaired && !body.report?.repaired?.length ? ["templateRepaired"] : []);
  // One line on Activity when the outcome is new, not one per report.
  if (run.state === "applied" && (previous?.state !== run.state || previous.result !== run.result))
    await emit({
      type: run.result === "failed" ? "template.apply_failed" : "template.applied",
      organizationId: vmRow.organizationId,
      payload: { vmId: vmRow.id, name: vmRow.name, template: body.template, templateLabel: templateLabel(metadata, body.template), changed: steps.filter((s) => s.status === "changed").length, failed: steps.filter((s) => s.status === "failed").map((s) => s.id) },
    });
  return "ok";
}

/** What the console already knows about an agent, for the to-do items it can tick off by itself. */
export type TodoFacts = Partial<Record<(typeof TODO_CHECKED)[number], boolean>>;

const SETTING_VIEW: Record<SettingState, { status: TemplateViewStep["status"]; message: string | null }> = {
  ok: { status: "ok", message: "holds" },
  unconfirmed: { status: "unconfirmed", message: "an owner has to confirm" },
  pending: { status: "waiting", message: null },
  "changed-since": { status: "changed-since", message: "changed since the template set it" },
  unchecked: { status: "unchecked", message: "could not be checked" },
  "not-yet": { status: "not-yet", message: "no mailbox yet" },
};

/**
 * A template's steps as the card shows them: the agent's run and its last check laid over the steps
 * only the agent can see, and the server's own reading for the ControlClaw settings steps. Also
 * used for a bundle applied beside the template.
 */
function viewSteps(template: SystemTemplate, run: StoredTemplateRun | null, verify: StoredTemplateVerify | null, settings: Record<string, SettingState>): { steps: TemplateViewStep[]; checked: boolean } {
  // A check made after the run says how things are now: a step someone repaired by hand holds, and
  // one that was undone does not.
  const checked = run?.state === "applied" && verify && verify.at > run.at ? verify : null;
  const reported = new Map((run?.steps ?? []).map((s) => [s.id, s]));
  const settingIds = new Set(settingSteps(template).map((s) => s.id));
  const stoppedAt = run?.state === "applied" && !checked ? template.steps.findIndex((s) => !settingIds.has(s.id) && !s.optional && reported.get(s.id)?.status === "failed") : -1;
  const steps: TemplateViewStep[] = template.steps.map((step, index) => {
    const common = { id: step.id, title: step.title ?? step.id, kind: step.kind, ...(step.optional ? { optional: true } : {}) };
    if (settingIds.has(step.id)) {
      // Before the agent has run at all there is nothing to show but "waiting", unless nobody confirmed.
      const state = settings[step.id] ?? (run?.state === "applied" ? "unchecked" : "pending");
      return { ...common, ...SETTING_VIEW[state] };
    }
    const got = reported.get(step.id);
    if (checked)
      return checked.failing.includes(step.id)
        ? { ...common, status: "failed" as const, message: checked.noConversation?.includes(step.id) && step.schedule ? noConversationWords(step.schedule.name) : "does not hold" }
        : { ...common, status: got?.status === "changed" ? ("changed" as const) : ("ok" as const), message: got?.status === "changed" ? "changed" : "holds" };
    if (got) return { ...common, status: got.status === "unconfirmed" ? ("failed" as const) : got.status, message: got.message };
    return { ...common, status: run?.state === "applied" ? (stoppedAt >= 0 && index > stoppedAt ? "not-run" : "waiting") : "waiting", message: null };
  });
  return { steps, checked: !!checked };
}

/**
 * The view the console draws from: the template's own step list (from the repo), the agent's
 * reports laid over the steps only the agent can see, and the server's own reading (`settings`)
 * for the ControlClaw settings steps.
 */
export function agentTemplateView(
  metadata: VmConfigMetadata | null | undefined,
  agent: { id?: string; features: string[] | null; status: string; createdAt?: Date | null },
  viewer: { memberRole?: MemberRole | null } = {},
  facts: TodoFacts = {},
  settings: Record<string, SettingState> = {},
  /** The organization's own templates, for someone who may apply one. */
  org: OrgTemplateChoice[] = [],
  /** What an apply will do about the code (`applyCodeHow`). Not asked: a code is sent. */
  codeHow: ApplyCodeHow = "code",
  /** The server's reading of the settings steps of each bundle applied beside the template, by bundle id. */
  bundleSettings: Record<string, Record<string, SettingState>> = {},
): AgentTemplateView {
  const id = metadata?.template ?? null;
  // Applying a template to this running agent: who may, what is waiting, and what it had before.
  const mayManage = !!viewer.memberRole && mayApply(viewer.memberRole);
  const blocked = mayManage ? applyBlockedFor(metadata, agent) : null;
  // An agent whose software cannot fetch a template is not offered the organization's own, and one
  // that does not know a bundle from a template is not offered a bundle.
  const taken = org.filter((t) => takesOrgTemplate(agent.features, t.template) && (t.kind !== "bundle" || !!agent.features?.includes(BUNDLES_FEATURE)));
  const manages = !!viewer.memberRole && mayApply(viewer.memberRole);
  const marks = new Set(metadata?.templateTodoDone ?? []);
  const applied = Object.entries(metadata?.templateBundles ?? {}).sort(([, a], [, b]) => a.run.at.localeCompare(b.run.at));
  const bundles: AppliedBundleView[] = applied.map(([bundleId, bundle]) => {
    const shown = viewSteps(bundle.snapshot.template, bundle.run, bundle.verify ?? null, bundleSettings[bundleId] ?? {});
    return {
      id: bundleId,
      name: bundle.snapshot.name,
      state: bundle.run.state !== "applied" ? "not-applied" : shown.steps.some((s) => (s.status === "failed" || s.status === "unconfirmed" || s.status === "changed-since") && !s.optional) ? "failed" : "applied",
      at: bundle.run.at,
      againFailedAt: bundle.againFailedAt ?? null,
      steps: shown.steps,
      verify: bundle.verify && shown.checked ? { holds: bundle.verify.holds, total: bundle.verify.total, at: bundle.verify.at } : null,
      // The list is newest first: the first bundle with this name is its newest version.
      newer: !!bundle.snapshot.template.name && (org.find((t) => t.kind === "bundle" && t.template.name === bundle.snapshot.template.name)?.id ?? bundleId) !== bundleId,
    };
  });
  // What a person still has to do for each bundle joins the template's list. Ids are `<bundle>:<item>`.
  const bundleTodo: TemplateTodoItem[] = applied.flatMap(([bundleId, bundle]) =>
    bundle.run.state !== "applied"
      ? []
      : (bundle.snapshot.template.todo ?? []).map((item) => {
          const known = (TODO_CHECKED as readonly string[]).includes(item.go);
          return { id: `${bundleId}:${item.id}`, label: item.title, why: item.why, href: agent.id ? todoHref(item.go, agent.id) : null, required: !item.optional, done: known ? facts[item.go as keyof TodoFacts] === true : marks.has(`${bundleId}:${item.id}`), manual: !known, go: item.go };
        }),
  );
  const applyFields = {
    canApply: mayManage && !blocked,
    applyBlocked: blocked,
    choices: mayManage ? [...applyChoices(), ...taken.map((t) => ({ id: t.id, name: t.name, sub: t.sub, org: templateRuns(t), ...(t.kind === "bundle" ? { bundle: true as const } : {}) }))] : [],
    orgNeedsUpdate: mayManage && !blocked && taken.length < org.length,
    bundles,
    asksCode: mayManage && asksCode(metadata, agent.features),
    codeHow: mayManage && asksCode(metadata, agent.features) ? codeHow : null,
    apply: mayManage ? templateApplyView(metadata, facts, new Date(), agent.features) : null,
    capture: captureView(metadata, agent, viewer.memberRole),
    previous: metadata?.templateApply && metadata.templatePrevious ? { name: metadata.templatePrevious.name ?? templateLabel(metadata, metadata.templatePrevious.template) ?? metadata.templatePrevious.template, until: metadata.templatePrevious.until } : null,
  };
  const base: AgentTemplateView = {
    template: id ? { id, name: templateLabel(metadata, id) ?? id, ...(isOrgTemplateId(id) ? { org: true as const } : {}) } : null,
    note: metadata?.note?.trim() || null,
    state: "none",
    reason: null,
    steps: [],
    todo: bundleTodo,
    canMark: manages && bundleTodo.length > 0,
    verify: null,
    appliedAt: null,
    unconfirmed: [],
    changedSince: [],
    failed: [],
    repair: null,
    repaired: [],
    canConfirm: false,
    confirming: false, rerunFilesGone: null,
    timeZone: null,
    ...applyFields,
  };
  const template = templateOf(metadata, id);
  if (!id || !template || (!template.steps.length && !template.todo?.length) || !metadata?.templateApply) return base;

  const run = metadata.templateRun?.template === id ? metadata.templateRun : null;
  const verify = metadata.templateVerify?.template === id ? metadata.templateVerify : null;
  const settingIds = new Set(settingSteps(template).map((s) => s.id));
  const { steps } = viewSteps(template, run, verify, settings);

  const unconfirmed = steps.filter((s) => s.status === "unconfirmed").map((s) => s.id);
  const changedSince = steps.filter((s) => s.status === "changed-since").map((s) => s.id);
  const failed = steps.filter((s) => s.status === "failed" && !settingIds.has(s.id)).map((s) => s.id);
  const marked = marks;
  const vmId = agent.id ?? "";
  // (Ids that start with an underscore are the console's own: a template's ids cannot.)
  const todo: TemplateTodoItem[] = [
    // Every step may be fine and the restart they asked for not: said as something to do, not as a failed step.
    ...(run?.restart === "failed" ? [{ id: "_restart", label: "Restart the agent", why: "OpenClaw didn’t restart after the template ran, so the changes aren’t active yet.", href: null, required: true, done: false, manual: false }] : []),
    ...(template.todo ?? []).map((item) => {
      const known = (TODO_CHECKED as readonly string[]).includes(item.go);
      return { id: item.id, label: item.title, why: item.why, href: vmId ? todoHref(item.go, vmId) : null, required: !item.optional, done: known ? facts[item.go as keyof TodoFacts] === true : marked.has(item.id), manual: !known, go: item.go };
    }),
    // A step's own `needs` (a template written by hand): no page is known for them.
    ...template.steps.flatMap((step) => step.needs.map((need) => ({ id: `_need-${step.id}-${need}`, label: needLabel(need), why: null, href: null, required: true, done: marked.has(`_need-${step.id}-${need}`), manual: true }))),
    ...steps.filter((s) => s.status === "unconfirmed").map((s) => ({ id: `_confirm-${s.id}`, label: `An owner has to confirm: ${s.title}`, why: null, href: null, required: true, done: false, manual: false })),
    ...bundleTodo,
  ];
  // An agent whose software predates templates never asks, so nothing will ever be reported. One
  // that cannot take the organization's templates is not told its template until it can.
  const supported = agent.features === null ? true : agent.features.includes("templates") && orgTemplateHeld(metadata, agent.features) !== "held";
  let state: AgentTemplateView["state"] = "waiting";
  let reason: AgentTemplateView["reason"] = null;
  if (run?.state === "applied") state = steps.some((s) => s.status === "failed" && !s.optional) ? "failed" : "applied";
  else if (run) [state, reason] = ["unsupported", run.state === "missing" ? "no-such-template" : run.state === "needs-code" ? "needs-code" : "no-report"];
  else if (agent.status === "running" && !supported) [state, reason] = ["unsupported", "old-software"];
  // Created long enough ago that its report is not coming: said so, instead of "Waiting" for ever.
  else if (agent.createdAt && !awaitingFirstRun(metadata, agent.createdAt)) [state, reason] = ["unsupported", "no-report"];
  const rerun = pendingRerun(metadata);
  const manage = !!viewer.memberRole && mayApply(viewer.memberRole);
  // The step the run stopped at, or else the first it could do without (a download that was blocked, say).
  const runFailures = run?.state === "applied" ? run.steps.filter((s) => s.status === "failed" && !settingIds.has(s.id) && template.steps.some((t) => t.id === s.id)) : [];
  const runFailed = runFailures.find((s) => !template.steps.find((t) => t.id === s.id)?.optional) ?? runFailures[0] ?? null;
  const usesZone = template.steps.some((s) => s.id === "morning-brief");
  return {
    ...base,
    state,
    reason,
    steps,
    todo,
    canMark: manage,
    verify: verify ? { holds: verify.holds, total: verify.total, at: verify.at, failing: verify.failing } : null,
    appliedAt: run?.state === "applied" ? run.at : null,
    unconfirmed,
    changedSince,
    failed,
    // The step the run stopped at, while it still does not hold. The firewall asks the agent itself before any code is sent.
    repair: manage && runFailed && failed.includes(runFailed.id) ? { step: runFailed.id, title: template.steps.find((t) => t.id === runFailed.id)?.title ?? runFailed.id } : null,
    repaired: metadata.templateRepaired?.template === id ? metadata.templateRepaired.steps.filter((s) => template.steps.some((t) => t.id === s)) : [],
    // Once the agent has applied the rest: before that it could not run these steps on their own.
    canConfirm: manage && run?.state === "applied" && applyingState(metadata)?.state !== "live",
    // Asked for, the agent has not answered, and at least one of the steps is still as it was.
    // Not after a later apply: that one brought its own files.
    rerunFilesGone: metadata.templateRerunFailed && run?.state === "applied" && metadata.templateRerunFailed.at > run.at ? metadata.templateRerunFailed.steps.length : null,
    confirming: !!rerun && rerun.steps.some((s) => unconfirmed.includes(s) || changedSince.includes(s) || failed.includes(s) || settings[s] === "pending"),
    timeZone: usesZone ? (metadata.timeZone ?? "UTC") : null,
  };
}

async function todoFacts(organizationId: string, vmId: string): Promise<TodoFacts> {
  return (await todoFactsFor(organizationId, [vmId])).get(vmId) ?? {};
}

/** The same facts for several agents of one organization, in one read of each table. */
export async function todoFactsFor(organizationId: string, vmIds: readonly string[]): Promise<Map<string, TodoFacts>> {
  const ids = [...new Set(vmIds)];
  if (!ids.length) return new Map();
  const [channels, google, meetings, mailboxes] = await Promise.all([
    db.selectDistinct({ vmId: channelConnection.vmId }).from(channelConnection).where(and(eq(channelConnection.organizationId, organizationId), inArray(channelConnection.vmId, ids), eq(channelConnection.state, "active"))),
    // The account this agent was given, and only while that account is connected.
    db
      .selectDistinct({ vmId: googleAssignment.vmId })
      .from(googleAssignment)
      .innerJoin(googleAccount, eq(googleAccount.id, googleAssignment.accountId))
      .where(and(eq(googleAssignment.organizationId, organizationId), inArray(googleAssignment.vmId, ids), eq(googleAccount.state, "active"))),
    db.select({ vmId: agentMeetings.vmId, applied: agentMeetings.applied }).from(agentMeetings).where(and(eq(agentMeetings.organizationId, organizationId), inArray(agentMeetings.vmId, ids))),
    db.selectDistinct({ vmId: agentmailInbox.vmId }).from(agentmailInbox).where(and(eq(agentmailInbox.organizationId, organizationId), inArray(agentmailInbox.vmId, ids))),
  ]);
  const has = (rows: Array<{ vmId: string | null }>) => new Set(rows.map((r) => r.vmId));
  const [channel, assigned, mailbox] = [has(channels), has(google), has(mailboxes)];
  const meetingsOn = new Set(meetings.filter((m) => m.applied?.enabled === true).map((m) => m.vmId));
  return new Map(ids.map((id) => [id, { "connect-channel": channel.has(id), "connect-google": assigned.has(id), "turn-on-meetings": meetingsOn.has(id), "add-mailbox": mailbox.has(id) }]));
}

export async function runGetAgentTemplate(organizationId: string, vmId: string, memberRole?: MemberRole | null): Promise<AgentTemplateView> {
  const [row] = await db
    .select({ metadata: vmConfig.metadata, software: vm.software, status: vm.status, name: vm.name, createdAt: vm.createdAt })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")))
    .limit(1);
  if (!row) throw new ORPCError("NOT_FOUND");
  await sweepCapture(vmId, row.metadata).catch(() => undefined);
  const template = row.metadata?.templateApply ? templateOf(row.metadata, row.metadata.template) : null;
  const applied = Object.entries(row.metadata?.templateBundles ?? {});
  const self = { id: vmId, name: row.metadata?.displayName ?? row.name, organizationId };
  // Also for a template that is being previewed: its to-do list says what is done already.
  const previewed = templateOf(row.metadata, row.metadata?.templateRequest?.template ?? row.metadata?.templatePreview?.template);
  const [facts, settings, org, codeHow, bundleSettings] = await Promise.all([
    template?.todo?.length || previewed?.todo?.length || applied.some(([, b]) => b.snapshot.template.todo?.length) ? todoFacts(organizationId, vmId) : {},
    template && row.metadata ? readSettingStates({ id: vmId, name: row.metadata.displayName ?? row.name, organizationId }, row.metadata) : {},
    orgTemplateChoices(organizationId, memberRole, { bundles: true }),
    // Only for someone who may apply, on an agent that asks for a code: nobody else is shown it.
    memberRole && mayApply(memberRole) && asksCode(row.metadata, row.software?.features) ? applyCodeHow(organizationId) : ("code" as const),
    Promise.all(applied.map(async ([id]) => [id, await readSettingStates(self, row.metadata!, id)] as const)).then(Object.fromEntries) as Promise<Record<string, Record<string, SettingState>>>,
  ]);
  return agentTemplateView(row.metadata, { id: vmId, features: row.software?.features ?? null, status: row.status, createdAt: row.createdAt }, { memberRole }, facts, settings, org, codeHow, bundleSettings);
}

/**
 * An owner or admin ticks off, or unticks, a to-do item the console cannot check itself (a secret
 * on the firewall, files in the workspace). Items the console can check are not marked by hand.
 */
export async function markTemplateTodo(actor: Actor, input: { vmId: string; todoId: string; done: boolean }): Promise<AgentTemplateView> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const view = await runGetAgentTemplate(actor.organizationId, input.vmId, actor.memberRole);
  if (!view.todo.some((item) => item.id === input.todoId && item.manual)) throw new ORPCError("BAD_REQUEST", { message: "That item cannot be marked by hand." });
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, input.vmId)).limit(1);
  const marked = new Set(config?.metadata?.templateTodoDone ?? []);
  if (input.done) marked.add(input.todoId);
  else marked.delete(input.todoId);
  await mergeMetadata(input.vmId, { templateTodoDone: [...marked] });
  return runGetAgentTemplate(actor.organizationId, input.vmId, actor.memberRole);
}
