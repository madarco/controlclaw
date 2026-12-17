import "server-only";
import { and, eq, isNull, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { SKILL_NAME } from "@controlclaw/templates/skill-names";
import { cuid, db } from "@/lib/db";
import { orgSkill, orgSkillVersion } from "@/lib/db/schema/skills";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import type { MemberRole } from "@/lib/permissions";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { pokeAgent } from "@/app/(templates)/lib/template-apply.server";
import { textProblem } from "@/app/(templates)/lib/template-capture.server";
import type { SkillFileData, SkillSaved } from "./org-skills.schema";
import { checkSkill, storeSkillFiles } from "./org-skills.server";
import { SKILL_CAPTURE_GAP_SECONDS, SKILL_CAPTURE_KEEP_MINUTES, SKILL_CAPTURE_SAVE_GRACE_MINUTES, SKILL_CAPTURE_WAIT_MINUTES, type SkillCaptureBody, type SkillCaptureDraft, type SkillCaptureForEditor, type SkillCaptureView } from "./skill-capture.schema";

/**
 * Saving a skill an agent wrote into the organization's skills (docs/features/skills.md).
 *
 * It goes the way Save as template goes, for one skill: an owner or admin confirms what is read,
 * the request is kept on the agent's row, the agent reads that one skill of its own workspace with
 * the runner's capture (`cc-runbook capture --skill`) on its next ask and sends the files here.
 * Each file is held to the checks a captured template's files are held to (text, size, no hidden
 * characters, nothing that looks like a secret): one that fails is not kept at all, and is named.
 * What is left is a draft, kept for an hour on the agent's row. Nothing is in the organization's
 * skills until the person reads it in the editor and presses Save.
 *
 * What an agent sends is its own word about its own files. It is shown as text, marked as coming
 * from the agent, and saved through the same check every skill is saved by.
 */
export const SKILL_CAPTURE_FEATURE = "skills_capture";

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type Capture = NonNullable<VmConfigMetadata["skillCapture"]>;

const minutesSince = (at: string, now: Date) => (now.getTime() - new Date(at).getTime()) / 60_000;
const merged = (fields: Partial<VmConfigMetadata>, remove: Array<keyof VmConfigMetadata> = []) =>
  remove.reduce((value, key) => sql`(${value}) - ${key}::text`, sql`coalesce(${vmConfig.metadata}, '{}'::jsonb) || ${JSON.stringify(fields)}::jsonb`);

/** The request as it stands now: one asked too long ago has failed, a draft kept too long is gone. */
function current(metadata: VmConfigMetadata | null | undefined, now = new Date()): Capture | null {
  const capture = metadata?.skillCapture;
  if (!capture) return null;
  if (capture.state === "asked" && minutesSince(capture.at, now) >= SKILL_CAPTURE_WAIT_MINUTES) return { id: capture.id, name: capture.name, at: capture.at, byUserId: capture.byUserId, state: "failed" };
  if (minutesSince(capture.at, now) >= SKILL_CAPTURE_KEEP_MINUTES) return null;
  return capture;
}

/** What the agent is asked on its next poll: the one skill, by name. */
export function skillCaptureToHandOut(metadata: VmConfigMetadata | null | undefined, now = new Date()): { id: string; name: string } | null {
  const capture = current(metadata, now);
  return capture?.state === "asked" ? { id: capture.id, name: capture.name } : null;
}

/** The same, read for one agent: what the poll's answer carries. */
export async function skillCaptureFor(vmId: string, now = new Date()): Promise<{ id: string; name: string } | null> {
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, vmId)).limit(1);
  // A draft nobody saved, past its hour and the time an open editor is given: its files are removed here, on the agent's own ask.
  const kept = config?.metadata?.skillCapture;
  if (kept && minutesSince(kept.at, now) >= SKILL_CAPTURE_KEEP_MINUTES + SKILL_CAPTURE_SAVE_GRACE_MINUTES) {
    await db.update(vmConfig).set({ metadata: merged({}, ["skillCapture"]) }).where(and(eq(vmConfig.vmId, vmId), sql`${vmConfig.metadata}->'skillCapture'->>'id' = ${kept.id}`));
    return null;
  }
  return skillCaptureToHandOut(config?.metadata, now);
}

export function skillCaptureView(metadata: VmConfigMetadata | null | undefined, agent: { features: string[] | null | undefined; status: string }, memberRole: MemberRole | null | undefined, now = new Date()): SkillCaptureView | null {
  if (!memberRole || !mayApply(memberRole)) return null;
  const blocked = agent.status !== "running" ? ("not-running" as const) : !agent.features?.includes(SKILL_CAPTURE_FEATURE) ? ("old-software" as const) : null;
  const capture = current(metadata, now);
  return { can: !blocked && capture?.state !== "asked", blocked, state: capture?.state ?? "none", name: capture?.name ?? null, problems: capture?.state === "failed" ? (capture.problems ?? []) : [] };
}

async function agentOf(organizationId: string, vmId: string) {
  const [row] = await db
    .select({ vm, metadata: vmConfig.metadata, configId: vmConfig.id })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")))
    .limit(1);
  if (!row) throw new ORPCError("NOT_FOUND");
  if (!row.configId) await db.insert(vmConfig).values({ id: cuid(), vmId, metadata: {} }).onConflictDoNothing();
  return { vm: row.vm, metadata: row.metadata ?? {} };
}

/**
 * An owner or admin confirmed the dialog: the agent is asked for that one skill. Changes nothing on
 * the agent. One ask a minute for an agent; a draft that waits is replaced only when the person said so.
 */
export async function startSkillCapture(actor: Actor, input: { vmId: string; name: string; replace?: boolean }, now = new Date()): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can save an agent's skill." });
  if (!SKILL_NAME.test(input.name)) throw new ORPCError("BAD_REQUEST", { message: "That is not a skill's name." });
  const agent = await agentOf(actor.organizationId, input.vmId);
  if (agent.vm.status !== "running") throw new ORPCError("BAD_REQUEST", { message: "The agent must be running." });
  if (!agent.vm.software?.features?.includes(SKILL_CAPTURE_FEATURE)) throw new ORPCError("BAD_REQUEST", { message: "Update this agent first: its software can't send a skill it wrote yet." });
  const have = current(agent.metadata, now);
  if (have?.state === "asked") throw new ORPCError("CONFLICT", { message: `The agent is already reading ${have.name}. Wait for it, or cancel it.` });
  if (have?.state === "ready" && !input.replace) throw new ORPCError("CONFLICT", { message: `A draft of ${have.name} from this agent is waiting. Open it, or discard it first.` });
  const last = agent.metadata.skillCaptureLast;
  if (last && (now.getTime() - new Date(last).getTime()) / 1000 < SKILL_CAPTURE_GAP_SECONDS) throw new ORPCError("TOO_MANY_REQUESTS", { message: "This agent was asked a moment ago. Try again in a minute." });
  // Counted and asked in one statement, and only if nobody asked in between: two presses at once are one ask.
  const asked = await db
    .update(vmConfig)
    .set({ metadata: merged({ skillCapture: { id: cuid(), name: input.name, at: now.toISOString(), byUserId: actor.userId, state: "asked" }, skillCaptureLast: now.toISOString() }) })
    .where(and(eq(vmConfig.vmId, input.vmId), sql`coalesce(${vmConfig.metadata}->>'skillCaptureLast', '') = ${last ?? ""}`))
    .returning({ id: vmConfig.id });
  if (!asked.length) throw new ORPCError("TOO_MANY_REQUESTS", { message: "This agent was asked a moment ago. Try again in a minute." });
  await pokeAgent(agent.vm);
}

/** Drops the draft, or stops waiting for one. */
export async function discardSkillCapture(actor: Actor, vmId: string): Promise<void> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  await agentOf(actor.organizationId, vmId);
  await db.update(vmConfig).set({ metadata: merged({}, ["skillCapture"]) }).where(eq(vmConfig.vmId, vmId));
}

/**
 * What the agent sent, taken only for the request that waits and only for the skill it names.
 * Every path must be under that skill's folder; every file is held to the capture's own checks.
 */
export async function recordSkillCapture(vmRow: { id: string; name: string; organizationId: string; role: string }, body: SkillCaptureBody, now = new Date()): Promise<"ok" | "ignored"> {
  if (vmRow.role !== "openclaw") return "ignored";
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, vmRow.id)).limit(1);
  const waiting = skillCaptureToHandOut(config?.metadata, now);
  if (!waiting || waiting.id !== body.id || waiting.name !== body.skill) return "ignored";
  const asked = config!.metadata!.skillCapture!;
  const mine = and(eq(vmConfig.vmId, vmRow.id), sql`${vmConfig.metadata}->'skillCapture'->>'id' = ${asked.id}`, sql`${vmConfig.metadata}->'skillCapture'->>'state' = 'asked'`);
  const base = { id: asked.id, name: asked.name, byUserId: asked.byUserId };
  const fail = (problems: string[]) => db.update(vmConfig).set({ metadata: merged({ skillCapture: { ...base, at: asked.at, state: "failed", ...(problems.length ? { problems } : {}) } }) }).where(mine);
  if (body.failed || !body.observed) {
    await fail(body.notFound ? (body.leftOut.length ? body.leftOut : [`The agent has no folder skills/${asked.name} in its workspace. A skill kept somewhere else, or in a folder with another name, is not read.`]) : []);
    return "ok";
  }
  const prefix = `skills/${asked.name}/`;
  const leftOut = [...body.observed.leftOut];
  const files: SkillCaptureDraft["files"] = [];
  const seen = new Set<string>();
  for (const file of body.observed.files) {
    // Only this skill's own files, by a path inside its folder. Anything else the agent sent is named and dropped.
    const path = file.path.startsWith(prefix) ? file.path.slice(prefix.length) : null;
    // A file or folder whose name starts with a dot (`.env`, `.git`) is not part of a skill, as in a captured template.
    if (path && path.split("/").some((part) => part.startsWith(".") && part !== "." && part !== "..")) {
      leftOut.push("Files and folders whose name starts with a dot were left out.");
      continue;
    }
    if (!path || path.startsWith("/") || path.split("/").some((part) => part === "" || part === "." || part === "..") || seen.has(path)) {
      leftOut.push("A file the agent sent was not used: it is not a file of this skill.");
      continue;
    }
    seen.add(path);
    const problem = textProblem({ path, executable: file.executable === true, content: file.content });
    if (problem) {
      leftOut.push(`${path} was left out: ${problem.replace("capture again", "ask again")}.`.slice(0, 400));
      continue;
    }
    files.push({ path, executable: file.executable === true, content: file.content });
  }
  if (!files.length) {
    await fail(leftOut.length ? leftOut.slice(0, 12) : ["The agent sent no file of that skill."]);
    return "ok";
  }
  const stored = await db
    .update(vmConfig)
    .set({ metadata: merged({ skillCapture: { ...base, state: "ready", at: now.toISOString(), draft: { files, leftOut: [...new Set(leftOut)].slice(0, 40) } } }) })
    .where(mine)
    .returning({ id: vmConfig.id });
  // Cancelled while the files were on their way: there is no draft.
  if (!stored.length) return "ignored";
  await emit({ type: "skill.captured", organizationId: vmRow.organizationId, actorUserId: asked.byUserId, payload: { vmId: vmRow.id, name: vmRow.name, skill: asked.name, files: files.length } });
  return "ok";
}

/** The draft for the editor, for an owner or admin; null when there is none (any more). */
export async function skillCaptureDraft(actor: Actor, vmId: string, now = new Date()): Promise<SkillCaptureForEditor | null> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN");
  const agent = await agentOf(actor.organizationId, vmId);
  const capture = current(agent.metadata, now);
  if (capture?.state !== "ready" || !capture.draft) return null;
  const files: SkillFileData[] = capture.draft.files.map((f) => ({ path: f.path, executable: f.executable, content: f.content, encoding: "utf8" }));
  const [existing] = await db
    .select({ id: orgSkill.id, name: orgSkill.name, title: orgSkill.title, version: orgSkillVersion.version })
    .from(orgSkill)
    .innerJoin(orgSkillVersion, eq(orgSkillVersion.id, orgSkill.currentVersionId))
    .where(and(eq(orgSkill.organizationId, actor.organizationId), eq(orgSkill.kind, "skill"), eq(orgSkill.name, capture.name), isNull(orgSkill.deletedAt)))
    .limit(1);
  return { vmId, draft: capture.id, agent: agent.vm.name, name: capture.name, files, leftOut: capture.draft.leftOut, check: await checkSkill(actor, files), existing: existing ?? null };
}

/**
 * Save, from the editor that showed the draft. The files are the ones the person saw and may have
 * edited, checked again in full; the version says it came from that agent. The draft is dropped
 * once it is saved. Without a draft waiting for that agent, nothing is saved this way.
 */
export async function saveCapturedSkill(actor: Actor, input: { vmId: string; draft: string; id?: string; files: SkillFileData[]; note?: string }, now = new Date()): Promise<SkillSaved> {
  if (!mayApply(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can save a skill." });
  const agent = await agentOf(actor.organizationId, input.vmId);
  // The draft the editor showed, by its id. Read as it is kept, not as `current` shows it: a draft
  // whose hour ended while it was open in the editor is still saved, so the person's edits are not lost.
  const capture = agent.metadata.skillCapture;
  const saved = agent.metadata.skillCaptureSaved;
  if (capture?.id !== input.draft && saved?.id === input.draft) throw new ORPCError("CONFLICT", { message: `This draft was already saved as the skill ${saved.name}. Find it on the Skills page.` });
  if (capture?.state !== "ready") throw new ORPCError("CONFLICT", { message: "There is no draft from this agent to save. Ask the agent for the skill again." });
  if (minutesSince(capture.at, now) >= SKILL_CAPTURE_KEEP_MINUTES + SKILL_CAPTURE_SAVE_GRACE_MINUTES) throw new ORPCError("CONFLICT", { message: "The draft from this agent has expired: drafts are kept for 1 hour. Ask the agent for the skill again." });
  if (capture.id !== input.draft) throw new ORPCError("CONFLICT", { message: "This draft was replaced: someone asked the agent again after you opened it. Open the current draft." });
  const bytes: Array<{ path: string; content: Buffer; executable: boolean }> = [];
  for (const file of input.files) {
    const content = Buffer.from(file.content, file.encoding);
    // The capture's checks again, on what is saved: an edit must not bring in what the draft kept out.
    const problem = file.encoding === "utf8" ? textProblem({ path: file.path, executable: file.executable, content: file.content }) : "it is not a text file";
    if (problem) return { ok: false, problems: [`${file.path}: ${problem.replace(". Take it out on the agent and capture again, or write the file here without it", "")}`] };
    bytes.push({ path: file.path, content, executable: file.executable });
  }
  // The version says where it came from, also when it is the next version of a skill written here.
  const stored = await storeSkillFiles(actor, { id: input.id, files: bytes, note: input.note || `From the agent ${agent.vm.name}`, origin: "agent", originDetail: { from: agent.vm.name } });
  if (stored.ok) await db.update(vmConfig).set({ metadata: merged({ skillCaptureSaved: { id: capture.id, name: capture.name } }, ["skillCapture"]) }).where(and(eq(vmConfig.vmId, input.vmId), sql`${vmConfig.metadata}->'skillCapture'->>'id' = ${capture.id}`));
  return stored;
}
