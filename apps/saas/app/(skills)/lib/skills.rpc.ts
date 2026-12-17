import { authedProcedure } from "@/lib/orpc";
import { agentNotesInputSchema, setSkillEnabledSchema, skillsVmSchema } from "./skills.schema";
import { runAgentSkills, runSetSkillEnabled } from "./skills.server";
import { builtinSkillInputSchema, checkSkillInputSchema, saveSkillInputSchema, skillInputSchema, uploadSkillInputSchema } from "./org-skills.schema";
import { removeSkillInputSchema, setSkillDefaultInputSchema } from "./skill-installs.schema";
import { removeNotesFromAgent, removeSkillFromAgent, restoreNotesOnAgent, restoreSkillOnAgent, setSkillDefault, startSkillsView } from "./skill-installs.server";
import type { MemberRole } from "@/lib/permissions";
import { lookupImportInputSchema, saveImportInputSchema } from "./skill-import.schema";
import { lookupSkillImport, saveSkillImport } from "./skill-import.server";
import { saveCapturedSkillInputSchema, skillCaptureInputSchema, startSkillCaptureInputSchema } from "./skill-capture.schema";
import { discardSkillCapture, saveCapturedSkill, skillCaptureDraft, startSkillCapture } from "./skill-capture.server";
import { cancelSkillInstall, confirmSkillInstall, removeSkillFromAgents, skillAgentsView, startSkillInstall } from "./skill-apply.server";
import { cancelSkillInstallInputSchema, confirmSkillInstallInputSchema, installSkillInputSchema, removeSkillFromAgentsInputSchema, skillAgentsInputSchema } from "./skill-apply.schema";
import { checkSkill, deleteOrgSkill, getBuiltinSkill, getOrgSkill, listBuiltinSkills, listOrgSkills, readSkillUpload, saveOrgSkill } from "./org-skills.server";

const actor = (s: { userId: string; memberRole?: string | null }) => ({ userId: s.userId, memberRole: s.memberRole ?? "" });

const full = (s: { userId: string; organizationId: string; memberRole: MemberRole }) => ({ userId: s.userId, organizationId: s.organizationId, memberRole: s.memberRole });

export const skillsRouter = {
  /** A skill on agents that already run: who has it, installing it with one code, removing it. */
  onAgents: {
    get: authedProcedure.input(skillAgentsInputSchema).handler(async ({ input, context }) => skillAgentsView(context.session.organizationId, context.session.memberRole, input.skillId)),
    install: authedProcedure.input(installSkillInputSchema).handler(async ({ input, context }) => startSkillInstall(full(context.session), input)),
    confirm: authedProcedure.input(confirmSkillInstallInputSchema).handler(async ({ input, context }) => confirmSkillInstall(full(context.session), input)),
    cancel: authedProcedure.input(cancelSkillInstallInputSchema).handler(async ({ input, context }) => cancelSkillInstall(full(context.session), input)),
    remove: authedProcedure.input(removeSkillFromAgentsInputSchema).handler(async ({ input, context }) => removeSkillFromAgents(full(context.session), input)),
  },
  /** An agent's Skills tab. */
  agent: authedProcedure.input(skillsVmSchema).handler(async ({ input, context }) => runAgentSkills(context.session.organizationId, actor(context.session), input.vmId)),
  /** Switch one skill on or off on one agent. */
  setEnabled: authedProcedure.input(setSkillEnabledSchema).handler(async ({ input, context }) => runSetSkillEnabled(context.session.organizationId, actor(context.session), input)),
  /** Owners and admins: remove a set of shared notes from one agent. */
  removeNotes: authedProcedure.input(agentNotesInputSchema).handler(async ({ input, context }) => removeNotesFromAgent({ userId: context.session.userId, organizationId: context.session.organizationId, memberRole: context.session.memberRole ?? "" }, input)),
  /**
   * Owners and admins: save a skill an agent wrote into the organization's skills. `start` asks the
   * agent for that one skill after the person confirmed what is read; `draft` is what it sent, for
   * the editor; `save` saves what the person read there; `discard` drops the request or the draft.
   */
  capture: {
    start: authedProcedure.input(startSkillCaptureInputSchema).handler(async ({ input, context }) => startSkillCapture(full(context.session), input)),
    discard: authedProcedure.input(skillCaptureInputSchema).handler(async ({ input, context }) => discardSkillCapture(full(context.session), input.vmId)),
    draft: authedProcedure.input(skillCaptureInputSchema).handler(async ({ input, context }) => skillCaptureDraft(full(context.session), input.vmId)),
    save: authedProcedure.input(saveCapturedSkillInputSchema).handler(async ({ input, context }) => saveCapturedSkill(full(context.session), input)),
  },
  /** Owners and admins: put a skill back on one agent as the organization installed it, after it was changed there. No code: the agent takes only the version its own record names. */
  restore: authedProcedure.input(agentNotesInputSchema).handler(async ({ input, context }) => restoreSkillOnAgent({ userId: context.session.userId, organizationId: context.session.organizationId, memberRole: context.session.memberRole ?? "" }, input)),
  /** Owners and admins: put a set of shared notes back on one agent as it was sent, after it was changed there. */
  restoreNotes: authedProcedure.input(agentNotesInputSchema).handler(async ({ input, context }) => restoreNotesOnAgent({ userId: context.session.userId, organizationId: context.session.organizationId, memberRole: context.session.memberRole ?? "" }, input)),
  /** Owners and admins: remove from one agent a skill the directory installed on it. `changed`: the agent changed its copy; ask again with `evenIfChanged`. */
  remove: authedProcedure.input(removeSkillInputSchema).handler(async ({ input, context }) => removeSkillFromAgent({ userId: context.session.userId, organizationId: context.session.organizationId, memberRole: context.session.memberRole ?? "" }, input)),
  /**
   * The skills directory. Every member reads it; `check`, `upload`, `save` and `delete` are for
   * owners and admins, and answer FORBIDDEN to anyone else. `check` and `upload` store nothing.
   */
  directory: {
    list: authedProcedure.handler(async ({ context }) => ({ controlclaw: listBuiltinSkills(), organization: await listOrgSkills(context.session.organizationId) })),
    get: authedProcedure.input(skillInputSchema).handler(async ({ input, context }) => getOrgSkill(context.session.organizationId, input.id)),
    builtin: authedProcedure.input(builtinSkillInputSchema).handler(async ({ input }) => getBuiltinSkill(input.name)),
    check: authedProcedure.input(checkSkillInputSchema).handler(async ({ input, context }) => checkSkill(context.session, input.files)),
    upload: authedProcedure.input(uploadSkillInputSchema).handler(async ({ input, context }) => readSkillUpload(context.session, input)),
    save: authedProcedure.input(saveSkillInputSchema).handler(async ({ input, context }) => saveOrgSkill(context.session, input)),
    delete: authedProcedure.input(skillInputSchema).handler(async ({ input, context }) => deleteOrgSkill(context.session, input.id)),
    /**
     * Owners and admins: import a skill from ClawHub or GitHub. `lookup` fetches one exact version
     * or commit and answers with every file; it stores nothing in the directory. `save` stores what
     * that preview showed, and fetches nothing.
     */
    import: {
      lookup: authedProcedure.input(lookupImportInputSchema).handler(async ({ input, context }) => lookupSkillImport(full(context.session), input)),
      save: authedProcedure.input(saveImportInputSchema).handler(async ({ input, context }) => saveSkillImport(full(context.session), input)),
    },
    /** The skills a new agent would start with now. Every member reads it. */
    forNewAgents: authedProcedure.handler(async ({ context }) => startSkillsView(context.session.organizationId)),
    /** Owners and admins: put one of the organization's skills on that list, or take it off. Running agents are not touched. */
    setDefault: authedProcedure.input(setSkillDefaultInputSchema).handler(async ({ input, context }) => setSkillDefault(context.session, input)),
  },
};
