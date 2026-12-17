import "server-only";
import { and, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { ORPCError, createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { member, teamMember, team, user } from "@/lib/db/schema/auth";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { runAsMcp } from "@/lib/mcp/call-context";
import { hasPermission, isValidRole, type MemberRole } from "@/lib/permissions";
import { callTool } from "@/lib/tools/catalog-tool";
import { templateLabel, templateOf } from "./system-templates";
import { APPLY_GRANT_KEEP_DAYS, APPLY_GRANT_MINUTES, type ApplyGrantView, type IssueApplyGrantInput } from "./apply-grant.schema";
import { SettingStepError, checksForItself, nothingToSet, prepareSetting, settingHolds, valuesHash, type SettingAgent } from "./setting-tools.server";

/**
 * The apply grant (docs/plans/agent-templates.md, "Decisions"). An owner or admin confirms an apply
 * once; that is this row. While it is active, each agent it names may make exactly the
 * `controlclaw.setting` changes it lists, for itself, through its firewall's gate. A change runs
 * the console's own procedure as the person who confirmed, with their role read again at that
 * moment. The agent box holds no token: the grant is found by the agent's id, which the firewall
 * signs.
 *
 * A grant never stands in for a confirmation code. The tools a template may name are ones that
 * need none (`SETTING_TOOLS`).
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type GrantRow = typeof templateApplyGrant.$inferSelect;

const view = (row: GrantRow): ApplyGrantView => ({
  grantId: row.id,
  templateName: row.templateName,
  vmIds: row.vmIds,
  steps: row.writes.length,
  expiresAt: row.expiresAt.toISOString(),
  revokedAt: row.revokedAt?.toISOString() ?? null,
});

/** The role a person must hold for every tool a template can name: owner or admin. */
export function mayApply(role: MemberRole): boolean {
  return hasPermission(role, "manageEgressRules") && hasPermission(role, "manageSecurityRules");
}

export async function issueApplyGrant(actor: Actor, input: IssueApplyGrantInput, options: { minutes?: number; now?: Date; /** The name to show for one of the organization's own templates. */ label?: string | null; /** A transaction the grant is written in. The caller then says it in Activity once that is committed (`grantConfirmedEvent`). */ tx?: DbTx } = {}): Promise<ApplyGrantView> {
  const now = options.now ?? new Date();
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const vmIds = [...new Set(input.vmIds)];
  const agents = await db
    .select({ id: vm.id, name: vm.name })
    .from(vm)
    .where(and(eq(vm.organizationId, actor.organizationId), eq(vm.role, "openclaw"), inArray(vm.id, vmIds)));
  if (agents.length !== vmIds.length) throw new ORPCError("BAD_REQUEST", { message: "Every agent must be an agent of this organization." });

  const stepIds = new Set<string>();
  for (const step of input.steps) {
    if (stepIds.has(step.stepId)) throw new ORPCError("BAD_REQUEST", { message: `step "${step.stepId}" is listed twice` });
    stepIds.add(step.stepId);
    try {
      // Checked now, against one of the agents, so a mistake is found when the person confirms and
      // not on the agent in the middle of a run.
      prepareSetting({ ...(agents[0] as { id: string; name: string }), organizationId: actor.organizationId }, step.tool, step.values, `${input.templateName}: ${step.stepId}`);
    } catch (error) {
      if (error instanceof SettingStepError) throw new ORPCError("BAD_REQUEST", { message: `step "${step.stepId}": ${error.message}` });
      throw error;
    }
  }

  const q = options.tx ?? db;
  // Old grants of this organization go when a new one is made, so the table needs no job of its own.
  await q
    .delete(templateApplyGrant)
    .where(and(eq(templateApplyGrant.organizationId, actor.organizationId), lt(templateApplyGrant.expiresAt, new Date(now.getTime() - APPLY_GRANT_KEEP_DAYS * 86_400_000))));

  const [row] = await q
    .insert(templateApplyGrant)
    .values({
      id: cuid(),
      organizationId: actor.organizationId,
      createdByUserId: actor.userId,
      templateName: input.templateName,
      vmIds,
      writes: input.steps.map((s) => ({ stepId: s.stepId, tool: s.tool, valuesHash: valuesHash(s.values) })),
      expiresAt: new Date(now.getTime() + (options.minutes ?? APPLY_GRANT_MINUTES) * 60_000),
    })
    .returning();
  if (!row) throw new Error("The apply could not be confirmed");
  const said = grantConfirmedEvent(actor, { grantId: row.id, template: row.templateName, label: options.label ?? null, agents: vmIds.length, steps: row.writes.length });
  // Inside a caller's transaction nothing is said yet: the grant is not there until it commits.
  if (!options.tx) await emit(said);
  return view(row);
}

/** A transaction of this database, as `db.transaction` hands it to its callback. */
export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The Activity entry for a grant that was made. */
export function grantConfirmedEvent(actor: Actor, g: { grantId: string; template: string; label: string | null; agents: number; steps: number }) {
  return {
    type: "template_apply.confirmed" as const,
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    payload: { grantId: g.grantId, template: g.template, ...(g.label ? { templateLabel: g.label } : {}), agents: g.agents, steps: g.steps },
  };
}

export async function revokeApplyGrant(actor: Actor, grantId: string, now = new Date()): Promise<ApplyGrantView> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const [row] = await db
    .update(templateApplyGrant)
    .set({ revokedAt: now })
    .where(and(eq(templateApplyGrant.id, grantId), eq(templateApplyGrant.organizationId, actor.organizationId), isNull(templateApplyGrant.revokedAt)))
    .returning();
  if (!row) throw new ORPCError("NOT_FOUND");
  await emit({ type: "template_apply.revoked", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { grantId: row.id, template: row.templateName } });
  return view(row);
}

/** A grant covers this agent right now: not expired, not revoked, and the agent's run not finished. */
function covers(agent: SettingAgent, now: Date) {
  return and(
    eq(templateApplyGrant.organizationId, agent.organizationId),
    gt(templateApplyGrant.expiresAt, now),
    isNull(templateApplyGrant.revokedAt),
    sql`${templateApplyGrant.vmIds} ? ${agent.id}`,
    sql`not (${templateApplyGrant.finished} ? ${agent.id})`,
  );
}

async function activeGrants(agent: SettingAgent, now: Date): Promise<GrantRow[]> {
  return db.select().from(templateApplyGrant).where(covers(agent, now)).orderBy(desc(templateApplyGrant.createdAt)).limit(50);
}

/** The steps of a template that an active grant lets this agent make and that it has not made yet. */
export async function pendingGrantSteps(agent: SettingAgent, templateName: string, now = new Date()): Promise<Set<string>> {
  const steps = new Set<string>();
  for (const row of await activeGrants(agent, now)) {
    if (row.templateName !== templateName) continue;
    for (const write of row.writes) {
      const state = row.applied[`${agent.id}:${write.stepId}`];
      if (!state || state.startsWith("pending")) steps.add(write.stepId);
    }
  }
  return steps;
}

export async function hasActiveGrant(agent: SettingAgent, now = new Date()): Promise<boolean> {
  const [row] = await db.select({ id: templateApplyGrant.id }).from(templateApplyGrant).where(covers(agent, now)).limit(1);
  return !!row;
}

/**
 * `setting_read`: whether a step already holds for the calling agent. Allowed when the agent may
 * read its ControlClaw settings, or while a confirmed apply covers it.
 */
export async function readSetting(agent: SettingAgent, mayRead: boolean, input: { tool: string; values: Record<string, unknown> }, now = new Date()) {
  if (!mayRead && !(await ownTemplateStep(agent, input)) && !(await hasActiveGrant(agent, now)))
    throw new SettingStepError("READ_OFF", `this setting cannot be read: "Agents can edit ControlClaw settings" is off for this agent, and no apply is confirmed`);
  const state = await settingHolds(agent, prepareSetting(agent, input.tool, input.values, "template"));
  // For the runner a step with nothing to act on yet is not something to apply or to fail on. The
  // console shows it as "no mailbox yet" from its own reading, not from the agent's.
  return { holds: state.holds || state.nothingYet === true, message: state.message };
}

/**
 * Whether this is a settings step of the template the agent was created with, values and all, by
 * the server's own copy of that template. Such a read is always answered: the agent's periodic
 * check of its template needs it after the grant has ended, whatever the organization's switch
 * says, and it tells the agent one thing only, whether its own rule is there.
 */
async function ownTemplateStep(agent: SettingAgent, input: { tool: string; values: Record<string, unknown> }): Promise<boolean> {
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, agent.id)).limit(1);
  const hash = valuesHash(input.values);
  const has = (templateId: string | null | undefined) => (templateOf(config?.metadata, templateId)?.steps ?? []).some((step) => step.setting?.tool === input.tool && valuesHash(step.setting.values) === hash);
  // Also a step of the template an owner confirmed for this running agent, while the agent applies it.
  return (!!config?.metadata?.templateApply && has(config.metadata.template)) || has(await beingApplied(config?.metadata));
}

/** The template an owner confirmed for this running agent and that it is applying now (template-apply.server.ts). */
async function beingApplied(metadata: VmConfigMetadata | null | undefined): Promise<string | null> {
  return (await import("./template-apply.server")).templateBeingApplied(metadata);
}

const NO_GRANT = "this change needs an owner to confirm the apply in the console. Nothing was changed.";
/** A write in flight is `pending:<when>`. One older than 90 seconds was cut off (the request was killed) and is free again. */
const PENDING = "pending:";
const CLAIM_WAIT_MS = 30_000;
const CLAIM_POLL_MS = 400;

/** The person who confirmed, as they are now: removed, banned or demoted since, and null. */
export async function confirmerRole(grant: Pick<GrantRow, "createdByUserId" | "organizationId">, permission: Parameters<typeof hasPermission>[1]): Promise<MemberRole | null> {
  const [who] = await db
    .select({ role: member.role, banned: user.banned })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.userId, grant.createdByUserId), eq(member.organizationId, grant.organizationId)))
    .limit(1);
  if (!who || who.banned || !isValidRole(who.role) || !hasPermission(who.role as MemberRole, permission)) return null;
  return who.role as MemberRole;
}

/**
 * Takes the one write a grant allows for this agent and step, in a single statement: it succeeds
 * only if the grant still covers the agent at that moment (not revoked, expired or finished since it
 * was read) and nobody has taken the write before. The row is the lock, so no connection is held
 * while the console procedure runs.
 */
async function claim(agent: SettingAgent, grantId: string, key: string, now: Date): Promise<string | null> {
  const mine = `${PENDING}${now.toISOString()}:${cuid()}`;
  const rows = await db
    .update(templateApplyGrant)
    .set({ applied: sql`${templateApplyGrant.applied} || jsonb_build_object(${key}::text, ${mine}::text)` })
    .where(
      and(
        eq(templateApplyGrant.id, grantId),
        covers(agent, now),
        // Free: never taken, or taken by a request that was cut off (older than 90 seconds, or the
        // bare "pending" an earlier version wrote, which has no time and so can never finish).
        sql`(not (${templateApplyGrant.applied} ? ${key}) or ${templateApplyGrant.applied}->>(${key}::text) = 'pending' or (left(${templateApplyGrant.applied}->>(${key}::text), 8) = 'pending:' and substr(${templateApplyGrant.applied}->>(${key}::text), 9, 24)::timestamptz < now() - interval '90 seconds'))`,
      ),
    )
    .returning({ id: templateApplyGrant.id });
  return rows.length > 0 ? mine : null;
}

/** Ends a write this request took: made (`at`) or given back. Only its own: a request that was cut off and overtaken changes nothing. */
const settle = (grantId: string, key: string, mine: string, at: Date | null) =>
  db
    .update(templateApplyGrant)
    .set({ applied: at ? sql`${templateApplyGrant.applied} || jsonb_build_object(${key}::text, ${at.toISOString()}::text)` : sql`${templateApplyGrant.applied} - ${key}::text` })
    .where(and(eq(templateApplyGrant.id, grantId), sql`${templateApplyGrant.applied}->>(${key}::text) = ${mine}`));

/** The settings step of the agent's own assigned system template, from the server's copy. */
async function ownTemplateSetting(agent: SettingAgent, templateName: string, stepId: string): Promise<{ tool: string; values: Record<string, unknown> } | null> {
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, agent.id)).limit(1);
  const own = (!!config?.metadata?.templateApply && config.metadata.template === templateName) || (await beingApplied(config?.metadata)) === templateName;
  if (!own) return null;
  return templateOf(config?.metadata, templateName)?.steps.find((step) => step.id === stepId)?.setting ?? null;
}

/**
 * Written by the server when it has made a settings step of an agent's own template: this, and not
 * anything the agent says, is how the console knows a step was made before.
 */
async function recordMade(agent: SettingAgent, templateName: string, stepId: string): Promise<void> {
  await db
    .update(vmConfig)
    .set({ metadata: sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) || jsonb_build_object('templateSettingsMade', coalesce(${vmConfig.metadata}->'templateSettingsMade', '[]'::jsonb) || to_jsonb(${stepId}::text))` })
    .where(and(eq(vmConfig.vmId, agent.id), sql`${vmConfig.metadata}->>'template' = ${templateName}`, sql`not (coalesce(${vmConfig.metadata}->'templateSettingsMade', '[]'::jsonb) ? ${stepId})`));
}
export { recordMade as recordTemplateSettingMade };

/**
 * `setting_apply`: makes the change, if a confirmed apply lists exactly this step with these values
 * and the write has not been made under it yet. A write is made once per grant: asked again, the
 * answer is "not changed", also when the rule has been removed or altered since. Bringing it back
 * needs a new confirmation.
 */
export async function applySetting(
  agent: SettingAgent,
  input: { runId?: string | null; template: string; stepId: string; tool: string; values: Record<string, unknown> },
  now = new Date(),
): Promise<{ ok: true; changed: boolean; message: string }> {
  // A step of the agent's own template is taken from the server's copy of that template, by its id.
  // An agent whose release has the step with other values is told so, in words, not "no grant".
  const own = await ownTemplateSetting(agent, input.template, input.stepId);
  if (own && (own.tool !== input.tool || valuesHash(own.values) !== valuesHash(input.values)))
    throw new SettingStepError("OUTDATED", "this agent's copy of the template is not the console's. Update the agent, then try again. Nothing was changed.");
  const values = own?.values ?? input.values;
  const hash = valuesHash(values);
  const matching = (await activeGrants(agent, now)).filter(
    (row) =>
      (!input.runId || row.id === input.runId) &&
      row.templateName === input.template &&
      row.writes.some((w) => w.stepId === input.stepId && w.tool === input.tool && w.valuesHash === hash),
  );
  if (!matching.length) throw new SettingStepError("NO_GRANT", NO_GRANT);
  const prepared = prepareSetting(agent, input.tool, values, `${input.template}: ${input.stepId}`);

  // Each grant that lists the step is tried: one whose confirmer has lost the role does not stand
  // in the way of another person's.
  let grant: GrantRow | null = null;
  let memberRole: MemberRole | null = null;
  for (const candidate of matching) {
    memberRole = await confirmerRole(candidate, prepared.tool.permission);
    if (memberRole) {
      grant = candidate;
      break;
    }
  }
  if (!grant || !memberRole) throw new SettingStepError("FORBIDDEN", "the person who confirmed this apply can no longer change these settings. Nothing was changed.");

  // The name a person knows the template by: one of the organization's own has an id of the console's.
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, agent.id)).limit(1);
  const label = templateLabel(config?.metadata, grant.templateName) ?? grant.templateName;
  const key = `${agent.id}:${input.stepId}`;
  const deadline = Date.now() + CLAIM_WAIT_MS;
  let mine: string | null = null;
  while (!(mine = await claim(agent, grant.id, key, new Date()))) {
    const [current] = await db.select().from(templateApplyGrant).where(and(eq(templateApplyGrant.id, grant.id), covers(agent, new Date()))).limit(1);
    // Revoked, expired or finished between the read above and now.
    if (!current) throw new SettingStepError("NO_GRANT", NO_GRANT);
    const state = current.applied[key];
    // Made already under this confirmation. Not made again, whatever has happened to it since.
    if (state && !state.startsWith("pending")) return { ok: true, changed: false, message: checksForItself(input.tool) ? "already made under this confirmation" : (await settingHolds(agent, prepared)).message };
    // The same call is in flight (a retry that overlaps the first): wait for it instead of answering early.
    if (Date.now() > deadline) throw new SettingStepError("FAILED", "this change is still being made. Run it again in a minute.");
    await new Promise((resolve) => setTimeout(resolve, CLAIM_POLL_MS));
  }

  // Nothing to act on (no mailbox yet): the write is not used up, so it can be made when there is.
  if (await nothingToSet(agent, prepared)) {
    await settle(grant.id, key, mine, null);
    return { ok: true, changed: false, message: (await settingHolds(agent, prepared)).message };
  }
  let outcome: unknown = null;
  try {
    if (!checksForItself(input.tool)) {
      const before = await settingHolds(agent, prepared);
      if (before.holds) {
        await settle(grant.id, key, mine, new Date());
        if (own) await recordMade(agent, grant.templateName, input.stepId);
        return { ok: true, changed: false, message: before.message };
      }
    }
    const teams = await db
      .select({ id: teamMember.teamId })
      .from(teamMember)
      .innerJoin(team, eq(team.id, teamMember.teamId))
      .where(and(eq(teamMember.userId, grant.createdByUserId), eq(team.organizationId, agent.organizationId)));
    const client = createRouterClient((await import("@/lib/orpc.router")).router, {
      context: {
        headers: new Headers(),
        principal: { kind: "user", userId: grant.createdByUserId, organizationId: agent.organizationId, memberRole, teamIds: teams.map((t) => t.id), scopes: [], clientId: `template:${grant.id}` },
      },
    });
    const role = memberRole;
    outcome = await runAsMcp({ client: `template ${label}`, principal: `agent:${agent.id}` }, () =>
      callTool(prepared.tool, client, prepared.input as never, { memberRole: role, organizationId: agent.organizationId }),
    );
  } catch (error) {
    // Nothing was made, so the write is given back and the step can be tried again.
    await settle(grant.id, key, mine, null);
    console.error("[templates] setting_apply failed", { tool: input.tool, grant: grant.id, error });
    throw new SettingStepError("FAILED", "the console refused this change. Make it in the console instead.", { cause: error });
  }
  await settle(grant.id, key, mine, new Date());
  // An Auto approve Allow rule on a firewall that keeps the rules, with no apply code to cover it (at
  // create, Set it again): the firewall holds it for its code. The write is used up, so a retry does
  // not send another code; the step holds once a person types the code on Security rules.
  if ((outcome as { status?: unknown } | null)?.status === "awaiting_code")
    throw new SettingStepError("FAILED", "this Auto approve rule lets more through, so it needs your firewall's code: type it on Security rules, under Auto approve.");
  if (own) await recordMade(agent, grant.templateName, input.stepId);
  await emit({
    type: "template_apply.setting",
    organizationId: agent.organizationId,
    actorUserId: grant.createdByUserId,
    payload: { grantId: grant.id, template: grant.templateName, templateLabel: label, vmId: agent.id, agent: agent.name, stepId: input.stepId, tool: input.tool },
  });
  // A tool that checked for itself has said whether it changed anything; reading the firewall again
  // would only add a round trip to a call that has a minute in all.
  if (checksForItself(input.tool)) return { ok: true, changed: (outcome as { changed?: boolean } | null)?.changed !== false, message: "the mailbox's mode is as the template has it" };
  const after = await settingHolds(agent, prepared);
  return { ok: true, changed: true, message: after.message };
}

/** `setting_finish`: the agent's run is over, so the grant is over for that agent. */
export async function finishApply(agent: SettingAgent, runId: string, now = new Date()): Promise<{ ok: true }> {
  // Added in the database, not read and written back: the agents of one apply finish at about the
  // same time, and none of them may undo another's entry.
  await db
    .update(templateApplyGrant)
    .set({ finished: sql`${templateApplyGrant.finished} || jsonb_build_object(${agent.id}::text, ${now.toISOString()}::text)` })
    .where(and(eq(templateApplyGrant.id, runId), eq(templateApplyGrant.organizationId, agent.organizationId), sql`${templateApplyGrant.vmIds} ? ${agent.id}`));
  return { ok: true };
}
