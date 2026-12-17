import "server-only";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { bundleFolder, bundleOfPath, loadBundle, usedBundleNames, type BundleFile, type LoadedBundle } from "@controlclaw/templates/bundle";
import { templateSummary, type TemplateSummary } from "@controlclaw/templates/summary";
import { mcpReferences } from "@controlclaw/templates/schema";
import { readSecrets } from "@/app/(user)/lib/secrets.server";
import { findOrgMitmBox } from "@/app/(mitm)/lib/firewall-commands.server";
import { cuid, db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { orgTemplate, templateApplyGrant } from "@/lib/db/schema/templates";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { mayApply } from "./apply-grant.server";
import { ORG_TEMPLATE_LIMIT, type BundleVersion, type OrgTemplateCheck, type OrgTemplateChoice, type OrgTemplateDetail, type OrgTemplateListItem, type OrgTemplateSaved } from "./org-templates.schema";
import { SettingStepError, prepareSetting } from "./setting-tools.server";
import { isOrgTemplateId, TEMPLATE_NAMES, type SystemTemplate, type TemplateSnapshot } from "./system-templates";
import type { VmConfigMetadata } from "@/lib/db/schema/vm";

/**
 * An organization's own templates (docs/features/agent-templates.md).
 *
 * A template is stored as its files, in ControlClaw's database, and ControlClaw hands those files
 * to the organization's agents (owner decision, docs/plans/agent-templates.md "Decisions"): there is
 * no list of trusted versions on the firewall. So the rules here are the whole gate on what is stored:
 * - only an owner or admin saves, lists, reads or removes one;
 * - the files are checked by the runner's own loader, with a secret check on every line of every
 *   file, before they are stored, and again each time they are handed out;
 * - a saved template's files never change. An edit is a new template with a new hash, so the hash
 *   an owner is shown when applying always names the same files.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
/** What a stored summary carries; raised when the summary gains something the confirm notice shows. 2: setting values and plugin settings. */
const SUMMARY_VERSION = 2;
/** `bundles`: the bundles a template uses, pinned when it was saved: which row each came from and its hash then. */
type StoredSummary = TemplateSummary & { v?: number; bundles?: Array<{ name: string; id: string; hash: string; label: string }> };
type Kind = "template" | "bundle";
type Pinned = NonNullable<StoredSummary["bundles"]>;

/**
 * The files of a template as they are stored: its own, and under `bundles/<name>/` the files of
 * each bundle it names in `uses`, taken from the organization's newest bundle of that name at this
 * moment. That is the pin: the stored template never changes when a bundle later does. Whatever
 * was sent under `bundles/` is dropped first, so only the console ever puts a bundle there.
 */
async function withBundles(organizationId: string, sent: BundleFile[], kind: Kind, pins?: Record<string, string>): Promise<{ files: BundleFile[]; pinned: Pinned; versions: BundleVersion[]; problems: string[] }> {
  const own = sent.filter((file) => bundleOfPath(file.path) === null && !file.path.startsWith("bundles/")).map((f) => ({ path: f.path, executable: f.executable, content: f.content }));
  const names = usedBundleNames(own);
  if (!names.length) return { files: own, pinned: [], versions: [], problems: [] };
  if (kind === "bundle") return { files: own, pinned: [], versions: [], problems: ['“uses”: a bundle can’t use bundles. Put the steps in this bundle, or use both bundles in a template'] };
  const rows = await db
    .select({ row: orgTemplate, savedBy: user.name })
    .from(orgTemplate)
    .leftJoin(user, eq(user.id, orgTemplate.createdByUserId))
    .where(and(eq(orgTemplate.organizationId, organizationId), eq(orgTemplate.kind, "bundle"), inArray(sql<string>`${orgTemplate.summary}->>'name'`, names)))
    .orderBy(desc(orgTemplate.createdAt));
  const files = [...own];
  const pinned: Pinned = [];
  const versions: BundleVersion[] = [];
  const problems: string[] = [];
  for (const name of names) {
    const of = rows.filter((r) => r.row.summary.name === name);
    // The version Check showed when there is one (`pins`), so what is saved is what the person
    // read; otherwise the newest. A version that is gone since is said, never swapped for another.
    const want = pins?.[name];
    const found = want ? of.find((r) => r.row.hash === want) : of[0];
    if (!of.length) {
      problems.push(`"uses": you have no bundle called ${name}. Save it under Bundles first; a bundle is used by the name in its template.yaml`);
      continue;
    }
    if (!found) {
      problems.push(`"uses": the version of the bundle ${name} that Check showed is no longer there. Press Check again to see which version this template would be saved with`);
      continue;
    }
    files.push(...found.row.files.map((f) => ({ path: `${bundleFolder(name)}/${f.path}`, executable: f.executable, content: f.content })));
    pinned.push({ name, id: found.row.id, hash: found.row.hash, label: found.row.name });
    versions.push(versionOfRow(name, found.row, found.savedBy));
  }
  return { files, pinned, versions, problems };
}
type Row = typeof orgTemplate.$inferSelect;
const versionOfRow = (name: string, row: Pick<Row, "id" | "hash" | "name" | "createdAt">, savedBy: string | null): BundleVersion => ({ name, id: row.id, hash: row.hash, label: row.name, savedBy, savedAt: row.createdAt.toISOString() });

const isTemplateError = (error: unknown): error is Error & { problems: string[] } => error instanceof Error && Array.isArray((error as { problems?: unknown }).problems);

function mustManage(actor: Pick<Actor, "memberRole">): void {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can use the organization’s templates." });
}

/**
 * The one check: the runner's loader, then the console's own rules for a `controlclaw.setting` step
 * (a tool a template may name, with values it may give), so a step that could never be confirmed is
 * refused when it is saved and not found on an agent.
 */
export function checkBundle(organizationId: string, files: BundleFile[], options: { draft?: boolean } = {}): { ok: true; bundle: LoadedBundle; summary: TemplateSummary } | { ok: false; problems: string[] } {
  let bundle: LoadedBundle;
  try {
    bundle = loadBundle(files.map((f) => ({ path: f.path, executable: f.executable, content: f.content })), options);
  } catch (error) {
    if (isTemplateError(error)) return { ok: false, problems: error.problems };
    throw error;
  }
  const summary = templateSummary("", bundle);
  const problems: string[] = [];
  for (const step of summary.steps) {
    if (!step.setting) continue;
    try {
      prepareSetting({ id: "agent", name: "agent", organizationId }, step.setting.tool, step.setting.values, step.id);
    } catch (error) {
      if (!(error instanceof SettingStepError)) throw error;
      problems.push(`template: step "${step.id}": ${error.message}`);
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, bundle, summary };
}

/**
 * A bundle is known by the `name:` in its file: a template uses it by that name, and an agent keeps
 * one record under it. So two bundles share a name only when one was saved as a copy of the other
 * (`versionOf`), which makes it that bundle's newer version. Anything else is refused: two
 * unrelated bundles under one name would replace each other.
 */
async function bundleNameCheck(organizationId: string, slug: string | undefined, versionOf: string | undefined, reader: Pick<typeof db, "select"> = db): Promise<{ problem: string } | { versionOf: BundleVersion | null }> {
  if (!slug) return { versionOf: null };
  const same = await reader
    .select({ id: orgTemplate.id, name: orgTemplate.name, hash: orgTemplate.hash, createdAt: orgTemplate.createdAt, savedBy: user.name })
    .from(orgTemplate)
    .leftJoin(user, eq(user.id, orgTemplate.createdByUserId))
    .where(and(eq(orgTemplate.organizationId, organizationId), eq(orgTemplate.kind, "bundle"), sql`${orgTemplate.summary}->>'name' = ${slug}`))
    .orderBy(desc(orgTemplate.createdAt))
    .limit(ORG_TEMPLATE_LIMIT);
  if (!same.length) return { versionOf: null };
  const newest = same[0]!;
  const who = `"${newest.name}"${newest.savedBy ? `, saved by ${newest.savedBy}` : ""} on ${newest.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  if (!versionOf || !same.some((row) => row.id === versionOf)) return { problem: `template.yaml: you already have a bundle named ${slug} (${who}). Give this one another name in "name:". To save a newer version of that bundle, open it and choose Copy to a new bundle.` };
  // A copy of an older version would become the newest and take the place of one saved since,
  // perhaps by someone else, without either person seeing it. The copy is made from the newest.
  if (newest.id !== versionOf) return { problem: `template.yaml: the bundle you copied is no longer the newest version of ${slug}: ${who} is. Open that one and choose Copy to a new bundle, so its changes are not lost.` };
  return { versionOf: versionOfRow(slug, newest, newest.savedBy) };
}

export async function checkOrgTemplate(actor: Actor, sent: BundleFile[], kind: Kind = "template", versionOf?: string): Promise<OrgTemplateCheck> {
  mustManage(actor);
  const { files, problems, versions } = await withBundles(actor.organizationId, sent, kind);
  if (problems.length) return { ok: false, problems };
  const checked = checkBundle(actor.organizationId, files);
  if (!checked.ok) return checked;
  const named = kind === "bundle" ? await bundleNameCheck(actor.organizationId, checked.summary.name, versionOf) : { versionOf: null };
  if ("problem" in named) return { ok: false, problems: [named.problem] };
  return { ok: true, hash: checked.bundle.bundleHash, summary: checked.summary, ...(named.versionOf ? { versionOf: named.versionOf } : {}), ...(versions.length ? { pins: versions } : {}) };
}

/** Agents that have each template now. */
async function usage(organizationId: string, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const template = sql<string>`${vmConfig.metadata}->>'template'`;
  const rows = await db
    .select({ template, agents: count() })
    .from(vm)
    .innerJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), sql`${vmConfig.metadata}->>'templateApply' = 'true'`, inArray(template, ids)))
    .groupBy(template);
  const used = new Map(rows.map((r) => [r.template, r.agents]));
  // A bundle is not an agent's template: it is counted on the agents it was applied to beside theirs.
  const beside = await db
    .select({ bundles: sql<string[]>`(select coalesce(jsonb_agg(k), '[]'::jsonb) from jsonb_object_keys(${vmConfig.metadata}->'templateBundles') as k)` })
    .from(vm)
    .innerJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), sql`jsonb_typeof(${vmConfig.metadata}->'templateBundles') = 'object'`));
  for (const row of beside) for (const id of row.bundles) if (ids.includes(id)) used.set(id, (used.get(id) ?? 0) + 1);
  return used;
}

/** The newest bundle of each name, among the organization's rows as listed (newest first). */
const newestBundles = (rows: Row[]) => {
  const newest = new Map<string, Row>();
  for (const row of rows) if (row.kind === "bundle" && row.summary.name && !newest.has(row.summary.name)) newest.set(row.summary.name, row);
  return newest;
};
const item = (row: Row, createdBy: string | null, usedBy: number, all: Row[] = [row]): OrgTemplateListItem => ({
  id: row.id,
  kind: row.kind,
  slug: row.kind === "bundle" ? (row.summary.name ?? null) : null,
  // Pinned when it was saved. Said beside it: a newer bundle of that name exists, or the one it came from is gone.
  uses: ((row.summary as StoredSummary).bundles ?? []).map((use) => {
    const newest = newestBundles(all).get(use.name);
    return { ...use, ...(newest && newest.hash !== use.hash ? { newer: true } : {}), ...(!all.some((r) => r.id === use.id) && all.length > 1 ? { gone: true } : {}) };
  }),
  usedIn: row.kind === "bundle" ? all.filter((r) => ((r.summary as StoredSummary).bundles ?? []).some((use) => use.id === row.id)).map((r) => r.name) : [],
  name: row.name,
  description: row.summary.description,
  hash: row.hash,
  steps: row.summary.steps.length,
  runSteps: row.summary.steps.filter((s) => s.kind === "run").length,
  todo: row.summary.todo?.length ?? 0,
  usedBy,
  createdAt: row.createdAt.toISOString(),
  createdBy,
});

const rowsOf = (organizationId: string, id?: string) =>
  db
    .select({ row: orgTemplate, createdBy: user.name })
    .from(orgTemplate)
    .leftJoin(user, eq(user.id, orgTemplate.createdByUserId))
    .where(and(eq(orgTemplate.organizationId, organizationId), ...(id ? [eq(orgTemplate.id, id)] : [])))
    .orderBy(desc(orgTemplate.createdAt))
    .limit(id ? 1 : ORG_TEMPLATE_LIMIT);

export async function listOrgTemplates(actor: Actor): Promise<OrgTemplateListItem[]> {
  mustManage(actor);
  const rows = await rowsOf(actor.organizationId);
  const used = await usage(actor.organizationId, rows.map((r) => r.row.id));
  const all = rows.map((r) => r.row);
  return rows.map((r) => item(r.row, r.createdBy, used.get(r.row.id) ?? 0, all));
}

export async function getOrgTemplate(actor: Actor, id: string): Promise<OrgTemplateDetail> {
  mustManage(actor);
  const rows = await rowsOf(actor.organizationId);
  const found = rows.find((r) => r.row.id === id);
  if (!found) throw new ORPCError("NOT_FOUND");
  const used = await usage(actor.organizationId, [id]);
  return { ...item(found.row, found.createdBy, used.get(id) ?? 0, rows.map((r) => r.row)), files: found.row.files, summary: { ...found.row.summary, id } };
}

/**
 * For the dialogs that create an agent from one of the organization's templates: which of the
 * secrets it refers to the organization does not have now. Creating is not refused for it (the
 * agent is built all the same, and its to-do list names the secret); the person is told before.
 */
export async function orgTemplateSecrets(actor: Actor, id: string, names?: (actor: Actor) => Promise<string[] | null>): Promise<{ missing: string[] } | { unchecked: true } | { noFirewall: true } | null> {
  mustManage(actor);
  const [found] = await rowsOf(actor.organizationId, id);
  if (!found) throw new ORPCError("NOT_FOUND");
  // An organization's first agent: there is no firewall yet, so nothing was asked and nothing was silent.
  if (!names && referencedSecrets(found.row.summary).length && !(await findOrgMitmBox(actor.organizationId))) return { noFirewall: true };
  return templateSecretState(actor, found.row.summary, names);
}

/** Why a name cannot be used: a system template has it, or another of this organization's templates does. */
async function nameProblem(organizationId: string, name: string, except?: string): Promise<string | null> {
  const wanted = name.trim().toLowerCase();
  if (Object.values(TEMPLATE_NAMES).some((t) => t.name.toLowerCase() === wanted)) return `"${name}" is the name of one of ControlClaw's templates. Give yours another name.`;
  const [same] = await db
    .select({ id: orgTemplate.id })
    .from(orgTemplate)
    .where(and(eq(orgTemplate.organizationId, organizationId), sql`lower(${orgTemplate.name}) = ${wanted}`, ...(except ? [sql`${orgTemplate.id} <> ${except}`] : [])))
    .limit(1);
  return same ? `You already have a template named "${name}". Give this one another name.` : null;
}
const SAME_NAME = (name: string) => `You already have a template named "${name}". Give this one another name.`;
/** Two saves at once: the database's unique index is what decides. */
const isUniqueViolation = (error: unknown) => (error as { code?: string; cause?: { code?: string } })?.code === "23505" || (error as { cause?: { code?: string } })?.cause?.code === "23505";

/** The names of the secrets the organization keeps on its firewall, or null when the firewall did not say. */
/**
 * How long a save, a preview or an apply waits for the firewall to say which secrets there are.
 * The firewall collects a question on its next beat, every five seconds, and answers on the one
 * after: twelve seconds is two beats and a little, so a healthy firewall is not missed.
 */
export const SECRET_NAMES_WAIT_SECONDS = 12;
async function orgSecretNames(actor: Actor): Promise<string[] | null> {
  try {
    return (await readSecrets(actor, SECRET_NAMES_WAIT_SECONDS)).secrets.map((secret) => secret.name);
  } catch {
    return null;
  }
}

/**
 * Every `${NAME}` an MCP step refers to has to be a secret the organization has: that list, on the
 * firewall, is what a name is allowed against. A name that is nobody's secret would be filled from
 * whatever the agent's environment happens to hold under it. Asked when a template is saved, not on
 * every Check: the firewall takes a moment to answer.
 */
export async function secretReferenceProblems(actor: Actor, summary: TemplateSummary, names: (actor: Actor) => Promise<string[] | null> = orgSecretNames): Promise<string[]> {
  const referenced = summary.steps.flatMap((step) => (step.mcp ? mcpReferences(step.mcp).map((name) => ({ step: step.id, name })) : []));
  if (!referenced.length) return [];
  const have = await names(actor);
  if (!have) return ["Your firewall didn’t report your secrets, so ControlClaw couldn’t check the ones this template uses. Start or update the firewall, then save again."];
  return referenced.filter((r) => !have.includes(r.name)).map((r) => `template: step "${r.step}": you have no secret called ${r.name}. Add it under Secrets first, or refer to one you have`);
}

/** The secrets a template's MCP steps refer to, each once. */
export const referencedSecrets = (template: { steps: Array<{ mcp?: { headers?: Record<string, string>; env?: Record<string, string> } }> }): string[] => [...new Set(template.steps.flatMap((step) => (step.mcp ? mcpReferences(step.mcp) : [])))];

/**
 * Which of the secrets a template refers to the organization does not have now. A secret can be
 * deleted after the template was saved, so this is asked again for a preview and for an apply.
 * Null when the template refers to none; `unchecked` when the firewall did not say.
 */
export async function templateSecretState(actor: Actor, template: Parameters<typeof referencedSecrets>[0], names: (actor: Actor) => Promise<string[] | null> = orgSecretNames): Promise<{ missing: string[] } | { unchecked: true } | null> {
  const referenced = referencedSecrets(template);
  if (!referenced.length) return null;
  const have = await names(actor);
  return have ? { missing: referenced.filter((name) => !have.includes(name)) } : { unchecked: true };
}

export async function saveOrgTemplate(actor: Actor, input: { name: string; files: BundleFile[]; kind?: Kind; versionOf?: string; pins?: Record<string, string> }, options: { secretNames?: (actor: Actor) => Promise<string[] | null> } = {}): Promise<OrgTemplateSaved> {
  mustManage(actor);
  const kind = input.kind ?? "template";
  const assembled = await withBundles(actor.organizationId, input.files, kind, input.pins);
  if (assembled.problems.length) return { ok: false, problems: assembled.problems };
  const checked = checkBundle(actor.organizationId, assembled.files);
  if (!checked.ok) return checked;
  const named = kind === "bundle" ? await bundleNameCheck(actor.organizationId, checked.summary.name, input.versionOf) : { versionOf: null };
  if ("problem" in named) return { ok: false, problems: [named.problem] };
  const unknown = await secretReferenceProblems(actor, checked.summary, options.secretNames);
  if (unknown.length) return { ok: false, problems: unknown };
  const taken = await nameProblem(actor.organizationId, input.name);
  if (taken) return { ok: false, problems: [taken] };
  const id = `org-${cuid()}`;
  // Exactly the fields a file has, in a fixed order: what is stored is what the hash was made from.
  const files = assembled.files.map((f) => ({ path: f.path, executable: f.executable, content: f.content }));
  try {
    const stored = await db.transaction(async (tx) => {
      // Counted and inserted under one lock per organization, so two saves at once cannot both be the fiftieth.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`org_template:${actor.organizationId}`}))`);
      const [{ total } = { total: 0 }] = await tx.select({ total: count() }).from(orgTemplate).where(eq(orgTemplate.organizationId, actor.organizationId));
      if (total >= ORG_TEMPLATE_LIMIT) return false;
      // Under the same lock: two people saving a bundle of one name at once cannot both pass, and a
      // copy of a version that stopped being the newest a moment ago is refused.
      const again = kind === "bundle" ? await bundleNameCheck(actor.organizationId, checked.summary.name, input.versionOf, tx) : { versionOf: null };
      if ("problem" in again) return again.problem;
      await tx.insert(orgTemplate).values({ id, organizationId: actor.organizationId, name: input.name, kind, hash: checked.bundle.bundleHash, files, summary: { ...checked.summary, id, v: SUMMARY_VERSION, ...(assembled.pinned.length ? { bundles: assembled.pinned } : {}) } as StoredSummary, createdByUserId: actor.userId });
      return true;
    });
    if (typeof stored === "string") return { ok: false, problems: [stored] };
    if (!stored) return { ok: false, problems: [`An organization keeps at most ${ORG_TEMPLATE_LIMIT} templates. Delete one you no longer use.`] };
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, problems: [SAME_NAME(input.name)] };
    throw error;
  }
  await emit({ type: "org_template.saved", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { template: id, templateLabel: input.name, hash: checked.bundle.bundleHash, steps: checked.summary.steps.length, ...(kind === "bundle" ? { kind } : {}) } });
  return { ok: true, id };
}

export async function renameOrgTemplate(actor: Actor, input: { id: string; name: string }): Promise<void> {
  mustManage(actor);
  const taken = await nameProblem(actor.organizationId, input.name, input.id);
  if (taken) throw new ORPCError("BAD_REQUEST", { message: taken });
  const [row] = await db
    .update(orgTemplate)
    .set({ name: input.name, updatedAt: new Date() })
    .where(and(eq(orgTemplate.id, input.id), eq(orgTemplate.organizationId, actor.organizationId)))
    .returning({ id: orgTemplate.id })
    .catch((error: unknown) => {
      if (isUniqueViolation(error)) throw new ORPCError("BAD_REQUEST", { message: SAME_NAME(input.name) });
      throw error;
    });
  if (!row) throw new ORPCError("NOT_FOUND");
  await emit({ type: "org_template.renamed", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { template: input.id, templateLabel: input.name } });
}

/**
 * Removes the template and its files. Agents that have it keep what it set up and keep checking it
 * from their own copy; it can no longer be applied or chosen for a new agent.
 */
export async function deleteOrgTemplate(actor: Actor, id: string): Promise<void> {
  mustManage(actor);
  // The row and whatever was waiting for it go together: a preview or an apply of this template
  // that someone confirmed a moment ago is ended in the same transaction that removes the files.
  // A bundle a template was saved with is that template's source: it stays while the template does.
  // (The template carries its own copy of the files, so nothing breaks; the page can still say where they came from.)
  const users = await db
    .select({ name: orgTemplate.name })
    .from(orgTemplate)
    .where(and(eq(orgTemplate.organizationId, actor.organizationId), sql`${orgTemplate.summary}->'bundles' @> ${JSON.stringify([{ id }])}::jsonb`))
    .limit(5);
  if (users.length) throw new ORPCError("BAD_REQUEST", { message: `This bundle is used by ${users.map((u) => `"${u.name}"`).join(", ")}. Delete ${users.length === 1 ? "that template" : "those templates"} first, or keep the bundle and save a copy of it with what you want changed.` });
  const row = await db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(orgTemplate)
      .where(and(eq(orgTemplate.id, id), eq(orgTemplate.organizationId, actor.organizationId)))
      .returning({ name: orgTemplate.name });
    if (gone) await endPendingFor(tx, actor.organizationId, id);
    return gone;
  });
  if (!row) throw new ORPCError("NOT_FOUND");
  await emit({ type: "org_template.deleted", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { template: id, templateLabel: row.name } });
}

/**
 * A preview or an apply of a template that was just deleted, on any agent: ended here, with the
 * apply's grant, so nothing is left waiting for files that are gone. An agent that already had the
 * template is not touched.
 */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function endPendingFor(tx: Tx, organizationId: string, id: string): Promise<void> {
  const pending = await tx
    .select({ vmId: vm.id, metadata: vmConfig.metadata })
    .from(vm)
    .innerJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), sql`(${vmConfig.metadata}->'templateApplying'->>'template' = ${id} or ${vmConfig.metadata}->'templateRequest'->>'template' = ${id} or ${vmConfig.metadata}->'templatePreview'->>'template' = ${id})`));
  const now = new Date();
  for (const agent of pending) {
    const metadata: VmConfigMetadata = agent.metadata ?? {};
    const applying = metadata.templateApplying?.template === id && !metadata.templateApplying.cancelledAt ? metadata.templateApplying : null;
    if (applying) {
      await tx
        .update(vmConfig)
        .set({ metadata: sql`jsonb_set(${vmConfig.metadata}, '{templateApplying,cancelledAt}', to_jsonb(${now.toISOString()}::text))` })
        .where(and(eq(vmConfig.vmId, agent.vmId), sql`${vmConfig.metadata}->'templateApplying'->>'id' = ${applying.id}`));
      if (applying.grantId) await tx.update(templateApplyGrant).set({ revokedAt: now }).where(and(eq(templateApplyGrant.id, applying.grantId), eq(templateApplyGrant.organizationId, organizationId)));
    }
    const drop = [metadata.templateRequest?.template === id ? "templateRequest" : null, metadata.templatePreview?.template === id ? "templatePreview" : null].filter((key): key is string => !!key);
    if (drop.length) await tx.update(vmConfig).set({ metadata: drop.reduce((value, key) => sql`(${value}) - ${key}::text`, sql`${vmConfig.metadata}`) }).where(eq(vmConfig.vmId, agent.vmId));
  }
}

/** Whether this organization still has this template. */
export async function orgTemplateExists(organizationId: string, id: string): Promise<boolean> {
  const [row] = await db.select({ id: orgTemplate.id }).from(orgTemplate).where(and(eq(orgTemplate.id, id), eq(orgTemplate.organizationId, organizationId))).limit(1);
  return !!row;
}

const subOf = (description: string | null) => (description ?? "").split("\n")[0]?.trim().slice(0, 80) || "Your organization’s template";

/** The organization's templates for a picker. Empty for someone who may not apply one. */
/** `bundles`: also the organization's bundles, for applying one to a running agent. A new agent is created from a template. */
export async function orgTemplateChoices(organizationId: string, memberRole: MemberRole | null | undefined, options: { bundles?: boolean } = {}): Promise<OrgTemplateChoice[]> {
  if (!memberRole || !mayApply(memberRole)) return [];
  const rows = await db
    .select({ id: orgTemplate.id, name: orgTemplate.name, kind: orgTemplate.kind, hash: orgTemplate.hash, summary: orgTemplate.summary, paths: sql<string[]>`jsonb_path_query_array(${orgTemplate.files}, '$[*].path')` })
    .from(orgTemplate)
    .where(and(eq(orgTemplate.organizationId, organizationId), ...(options.bundles ? [] : [eq(orgTemplate.kind, "template")])))
    .orderBy(desc(orgTemplate.createdAt))
    .limit(ORG_TEMPLATE_LIMIT);
  // A summary made before the notice showed setting values is made again from the files, once, so
  // the notice of an older template is as complete as a new one's.
  const fresh = new Map<string, TemplateSummary>();
  for (const row of rows.filter((r) => (r.summary as StoredSummary).v !== SUMMARY_VERSION)) {
    const [full] = await db.select({ files: orgTemplate.files }).from(orgTemplate).where(eq(orgTemplate.id, row.id)).limit(1);
    const checked = full ? checkBundle(organizationId, full.files) : null;
    if (!checked?.ok) continue;
    fresh.set(row.id, checked.summary);
    await db.update(orgTemplate).set({ summary: { ...checked.summary, id: row.id, v: SUMMARY_VERSION, ...((row.summary as StoredSummary).bundles ? { bundles: (row.summary as StoredSummary).bundles } : {}) } as StoredSummary }).where(eq(orgTemplate.id, row.id));
  }
  return rows.map((r) => {
    const summary = fresh.get(r.id) ?? r.summary;
    return { id: r.id, name: r.name, sub: r.kind === "bundle" && !summary.description?.trim() ? "Your organization’s bundle" : subOf(summary.description), hash: r.hash, template: { ...summary, id: r.id }, scriptFiles: scriptFilesOf(r.paths ?? []), ...(r.kind === "bundle" ? { kind: "bundle" as const } : {}) };
  });
}

/** Every script the template carries, its own and those of the bundles it uses. */
const scriptFilesOf = (paths: string[]) => paths.filter((path) => /^(bundles\/[^/]+\/)?scripts\//.test(path)).sort();

/** The stored files of one of this organization's templates, checked again, or null. */
export async function readOrgBundle(organizationId: string, id: string): Promise<{ name: string; hash: string; kind: Kind; files: BundleFile[]; summary: SystemTemplate } | null> {
  if (!isOrgTemplateId(id)) return null;
  const [row] = await db.select().from(orgTemplate).where(and(eq(orgTemplate.id, id), eq(orgTemplate.organizationId, organizationId))).limit(1);
  if (!row) return null;
  // Checked again before it goes anywhere: the rules may be stricter now than when it was saved,
  // and a row that is not what its hash says is never handed out.
  const checked = checkBundle(organizationId, row.files);
  if (!checked.ok || checked.bundle.bundleHash !== row.hash) {
    console.error("[templates] a stored template no longer passes the check", { id, problems: checked.ok ? ["hash"] : checked.problems.length });
    return null;
  }
  return { name: row.name, hash: row.hash, kind: row.kind, files: row.files, summary: { ...checked.summary, id } };
}

/** One of this organization's templates as it is now, to keep with an agent it is chosen for. */
export async function orgTemplateSnapshot(organizationId: string, id: string): Promise<TemplateSnapshot | null> {
  const bundle = await readOrgBundle(organizationId, id);
  return bundle ? { name: bundle.name, hash: bundle.hash, template: bundle.summary, scriptFiles: scriptFilesOf(bundle.files.map((f) => f.path)), ...(bundle.kind === "bundle" ? { kind: "bundle" as const } : {}) } : null;
}
