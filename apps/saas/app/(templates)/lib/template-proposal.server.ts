import "server-only";
import { and, count, desc, eq, gt, lte, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { bundleHash, type BundleFile } from "@controlclaw/templates/bundle";
import systemFiles from "@/lib/templates/system-files.generated.json";
import { cuid, db } from "@/lib/db";
import { member, user } from "@/lib/db/schema/auth";
import { doctorSession } from "@/lib/db/schema/doctor";
import { templateProposal } from "@/lib/db/schema/templates";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { mayApply } from "./apply-grant.server";
import { checkBundle, readOrgBundle } from "./org-templates.server";
import { isOrgTemplateId, TEMPLATE_NAMES } from "./system-templates";
import { PROPOSAL_DAYS, PROPOSAL_LIMIT, type ProposalDetail, type ProposalDraft, type ProposalListItem, type TemplateProposalBody } from "./template-proposal.schema";

/**
 * Proposed updates to a template (docs/features/agent-templates.md, "Repairing a failed step").
 *
 * A proposal is what a Doctor repair changed in a template's files on one agent. It comes from the
 * organization's firewall when a person pressed Send there, and it is kept for an owner or admin to
 * read. Nothing here applies it: not to the agent, not to the template, not to any other agent. The
 * one thing a person can do with it is open the editor on a copy of the template with the change in
 * it, and that copy is saved through the same check and the same save as a template they typed.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type Row = typeof templateProposal.$inferSelect;

/** A proposal the firewall sent was read and not taken. The words are for the person who pressed Send. */
export class ProposalRefused extends Error {}

function mustManage(actor: Pick<Actor, "memberRole">): void {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can read proposed updates to templates." });
}

/** The template's files as this server has them now: an organization's from its row, one of ControlClaw's from this release. */
async function baseOf(organizationId: string, template: string): Promise<{ name: string; hash: string; files: BundleFile[] } | null> {
  if (isOrgTemplateId(template)) {
    const bundle = await readOrgBundle(organizationId, template);
    return bundle ? { name: bundle.name, hash: bundle.hash, files: bundle.files } : null;
  }
  const files = (systemFiles as Record<string, BundleFile[]>)[template];
  return files ? { name: TEMPLATE_NAMES[template]?.name ?? template, hash: bundleHash(files), files } : null;
}

const overlay = (base: BundleFile[], changed: BundleFile[]): BundleFile[] => [...base.filter((f) => !changed.some((c) => c.path === f.path)), ...changed.map((f) => ({ path: f.path, executable: f.executable, content: f.content }))];

/**
 * Takes a proposal from a firewall, or refuses it. `box` is the firewall the request's token
 * belongs to: its organization is the only organization this function ever writes for.
 *
 * Checked before anything is stored:
 * - the session is a template repair of this organization, started through this firewall, on the
 *   agent the body names, and it has ended;
 * - the template is one this server has, and its files here are the ones the repair started from;
 * - the files are a change (each differs from the template's copy, or is new), and the template with
 *   them in place passes the same check as a template an owner types: the schema, the sizes, text
 *   only, the settings steps, and the search for secrets in every line.
 */
export async function ingestTemplateProposal(box: { id: string; organizationId: string; role: string }, body: TemplateProposalBody, now = new Date()): Promise<{ id: string }> {
  if (box.role !== "mitm") throw new ORPCError("FORBIDDEN");
  const [session] = await db
    .select({ id: doctorSession.id, state: doctorSession.state, vmId: doctorSession.vmId, createdAt: doctorSession.createdAt })
    .from(doctorSession)
    .where(and(eq(doctorSession.id, body.sessionId), eq(doctorSession.organizationId, box.organizationId), eq(doctorSession.firewallVmId, box.id), eq(doctorSession.kind, "template-repair")))
    .limit(1);
  if (!session || session.vmId !== body.vmId) throw new ProposalRefused("ControlClaw has no repair of a template step with this session.");
  if (session.state !== "ended" && session.state !== "failed") throw new ProposalRefused("The repair hasn’t ended yet. Stop it first.");
  // A transcript is kept seven days on the firewall; a proposal for an older session is not one of its.
  if (now.getTime() - session.createdAt.getTime() > 8 * 24 * 3600_000) throw new ProposalRefused("This repair is too old to propose from.");

  const [agent] = await db
    .select({ id: vm.id, name: vm.name, metadata: vmConfig.metadata })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, body.vmId), eq(vm.organizationId, box.organizationId), eq(vm.role, "openclaw")))
    .limit(1);
  if (!agent) throw new ProposalRefused("The agent this repair ran on is no longer there.");
  // The template the repair says it was of is the one this server gave the agent.
  if (agent.metadata?.template !== body.template) throw new ProposalRefused("This agent has another template now.");

  const base = await baseOf(box.organizationId, body.template);
  if (!base) throw new ProposalRefused("ControlClaw no longer has this template, so there is nothing to compare the change with.");
  if (base.hash !== body.pack.base) throw new ProposalRefused("The template’s files on the agent aren’t the ones ControlClaw has now. Apply the template to the agent again before proposing a change to it.");

  const byPath = new Map(base.files.map((f) => [f.path, f]));
  const changed = body.pack.files.filter((f) => {
    const was = byPath.get(f.path);
    return !was || was.content !== f.content || was.executable !== f.executable;
  });
  if (!changed.length) throw new ProposalRefused("These files are the template’s own: nothing was changed.");
  const checked = checkBundle(box.organizationId, overlay(base.files, changed));
  if (!checked.ok) throw new ProposalRefused(`The template with this change in it is not one ControlClaw can keep: ${checked.problems.slice(0, 3).join("; ").slice(0, 240)}`);
  if (!checked.summary.steps.some((s) => s.id === body.step)) throw new ProposalRefused("The template has no step with this name.");
  // Which steps each changed file belongs to, from this server's own copy: a step's hash changes
  // when a file it names does. What the agent said about it (`pack.steps`) is not used.
  const own = checkBundle(box.organizationId, base.files);
  const fileSteps: Record<string, string[]> = {};
  for (const file of changed) {
    const one = own.ok ? checkBundle(box.organizationId, overlay(base.files, [file])) : null;
    fileSteps[file.path] = own.ok && one?.ok ? one.bundle.steps.filter((s) => own.bundle.steps.find((b) => b.id === s.id)?.hash !== s.hash).map((s) => s.id) : [];
  }

  const [sender] = await db.select({ userId: member.userId }).from(member).where(and(eq(member.userId, body.sentBy), eq(member.organizationId, box.organizationId))).limit(1);
  const id = cuid();
  const values = {
    template: body.template,
    templateName: base.name,
    baseHash: base.hash,
    vmId: agent.id,
    agentName: agent.metadata?.displayName ?? agent.name,
    step: body.step,
    files: changed.map((f) => ({ path: f.path, executable: f.executable, content: f.content })),
    fileSteps,
    // The comparison is with this server's copy of the template, never with what the agent said it had.
    before: changed.flatMap((f) => (byPath.has(f.path) ? [byPath.get(f.path)!] : [])),
    sentByUserId: sender?.userId ?? null,
    createdAt: now,
    expiresAt: new Date(now.getTime() + PROPOSAL_DAYS * 24 * 3600_000),
  };
  const stored = await db.transaction(async (tx) => {
    // One at a time for an organization: two sends of one session at once are an insert and then an
    // update, not two inserts, and the count below cannot be passed by two at once.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`template_proposal:${box.organizationId}`}))`);
    await tx.delete(templateProposal).where(and(eq(templateProposal.organizationId, box.organizationId), lte(templateProposal.expiresAt, now)));
    const [existing] = await tx.select({ id: templateProposal.id }).from(templateProposal).where(eq(templateProposal.sessionId, body.sessionId)).limit(1);
    // Sent again after the repair went on: the same proposal, with what it holds now.
    if (existing) {
      await tx.update(templateProposal).set(values).where(and(eq(templateProposal.id, existing.id), eq(templateProposal.organizationId, box.organizationId)));
      return { id: existing.id, fresh: false };
    }
    const [{ total } = { total: 0 }] = await tx.select({ total: count() }).from(templateProposal).where(eq(templateProposal.organizationId, box.organizationId));
    if (total >= PROPOSAL_LIMIT) return null;
    await tx.insert(templateProposal).values({ id, organizationId: box.organizationId, sessionId: body.sessionId, ...values });
    return { id, fresh: true };
  });
  if (!stored) throw new ProposalRefused(`ControlClaw keeps at most ${PROPOSAL_LIMIT} proposed updates. Delete one on the Templates page first.`);
  // One line on Activity for a proposal, not one for each time it is sent again.
  if (stored.fresh) await emit({ type: "template.proposal_received", organizationId: box.organizationId, actorUserId: sender?.userId ?? null, payload: { proposalId: stored.id, vmId: agent.id, name: values.agentName, template: body.template, templateLabel: base.name, step: body.step, files: changed.length } });
  return { id: stored.id };
}

/** Not a file of the step the repair was confirmed for: one of another step, or one no step names. */
const isOutside = (row: Row, path: string) => !(row.fileSteps[path] ?? []).includes(row.step);

/** Removes every proposal past its 30 days, in every organization. Run by the quarter-hourly sweep. */
export async function sweepTemplateProposals(now = new Date()): Promise<{ removed: number }> {
  const gone = await db.delete(templateProposal).where(lte(templateProposal.expiresAt, now)).returning({ id: templateProposal.id });
  return { removed: gone.length };
}

const listItem = (row: Row, sentBy: string | null, agentThere: boolean): ProposalListItem => ({
  id: row.id,
  template: row.template,
  templateName: row.templateName,
  step: row.step,
  agentName: row.agentName,
  vmId: agentThere ? row.vmId : null,
  sentBy,
  files: row.files.length,
  outside: row.files.some((f) => isOutside(row, f.path)),
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
});

const rowsOf = (organizationId: string, now: Date, id?: string) =>
  db
    .select({ row: templateProposal, sentBy: user.name, agent: vm.id })
    .from(templateProposal)
    .leftJoin(user, eq(user.id, templateProposal.sentByUserId))
    .leftJoin(vm, and(eq(vm.id, templateProposal.vmId), eq(vm.organizationId, organizationId)))
    .where(and(eq(templateProposal.organizationId, organizationId), gt(templateProposal.expiresAt, now), ...(id ? [eq(templateProposal.id, id)] : [])))
    .orderBy(desc(templateProposal.createdAt))
    .limit(id ? 1 : PROPOSAL_LIMIT);

export async function listTemplateProposals(actor: Actor, now = new Date()): Promise<ProposalListItem[]> {
  mustManage(actor);
  // Thirty days: an expired proposal is removed when the list is next read, or when another one comes in.
  await db.delete(templateProposal).where(and(eq(templateProposal.organizationId, actor.organizationId), lte(templateProposal.expiresAt, now)));
  return (await rowsOf(actor.organizationId, now)).map((r) => listItem(r.row, r.sentBy, !!r.agent));
}

/** Why a proposal cannot be copied into a new template now, or the template's files with the change in them. */
async function merged(organizationId: string, row: Row): Promise<{ ok: true; files: BundleFile[] } | { ok: false; why: string }> {
  const base = await baseOf(organizationId, row.template);
  if (!base) return { ok: false, why: "The template this change was made for was deleted, so there is nothing to copy it into. The changed files are still shown here." };
  if (base.hash !== row.baseHash) return { ok: false, why: "The template has changed since this repair, so the change may no longer fit. The changed files are still shown here." };
  return { ok: true, files: overlay(base.files, row.files) };
}

export async function getTemplateProposal(actor: Actor, id: string, now = new Date()): Promise<ProposalDetail> {
  mustManage(actor);
  const [found] = await rowsOf(actor.organizationId, now, id);
  if (!found) throw new ORPCError("NOT_FOUND");
  const copy = await merged(actor.organizationId, found.row);
  return {
    ...listItem(found.row, found.sentBy, !!found.agent),
    baseHash: found.row.baseHash,
    changes: found.row.files.map((f) => ({ path: f.path, executable: f.executable, after: f.content, before: found.row.before.find((b) => b.path === f.path)?.content ?? null, steps: found.row.fileSteps[f.path] ?? [], outside: isOutside(found.row, f.path) })),
    copyBlocked: copy.ok ? null : copy.why,
  };
}

/** For the editor: the template's files with the change in them, as the start of a new template. Nothing is saved here. */
export async function proposalDraft(actor: Actor, id: string, now = new Date()): Promise<ProposalDraft | null> {
  mustManage(actor);
  const [found] = await rowsOf(actor.organizationId, now, id);
  if (!found) return null;
  const copy = await merged(actor.organizationId, found.row);
  if (!copy.ok) return null;
  return { name: `${found.row.templateName} (repaired)`.slice(0, 60), files: copy.files, templateName: found.row.templateName, step: found.row.step, agentName: found.row.agentName };
}

export async function deleteTemplateProposal(actor: Actor, id: string): Promise<void> {
  mustManage(actor);
  const [gone] = await db.delete(templateProposal).where(and(eq(templateProposal.id, id), eq(templateProposal.organizationId, actor.organizationId))).returning({ templateName: templateProposal.templateName, step: templateProposal.step });
  if (!gone) throw new ORPCError("NOT_FOUND");
  await emit({ type: "template.proposal_deleted", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { proposalId: id, templateLabel: gone.templateName, step: gone.step } });
}
