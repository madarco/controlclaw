import { batchCheckView, cancelTemplateCheck, confirmTemplateCheckCode, openCheckReport, startBatchCheck, startTemplateCheck, templateCheckView } from "./template-check.server";
import { checkAgentInputSchema, checkBatchInputSchema, checkCodeInputSchema, checkStartBatchInputSchema, checkStartInputSchema } from "./template-check.schema";
import { authedProcedure } from "@/lib/orpc";
import { issueApplyGrantInputSchema, revokeApplyGrantInputSchema } from "./apply-grant.schema";
import { issueApplyGrant, revokeApplyGrant } from "./apply-grant.server";
import { agentTemplateInputSchema, applyTemplateInputSchema, confirmTemplateCodeInputSchema, markTodoInputSchema, previewTemplateInputSchema, rerunTemplateInputSchema } from "./template-run.schema";
import { cancelTemplateRequest, previewTemplateForAgent, recheckTemplatePreview } from "./template-apply.server";
import { cancelTemplateCode, confirmTemplateCode, startTemplateApply } from "./template-code.server";
import { markTemplateTodo, rerunTemplateForAgent, runGetAgentTemplate } from "./template-run.server";
import { checkOrgTemplateInputSchema, orgTemplateInputSchema, renameOrgTemplateInputSchema, saveOrgTemplateInputSchema } from "./org-templates.schema";
import { captureInputSchema, captureStartInputSchema } from "./template-capture.schema";
import { captureAgents, clearCaptureDraft, discardCapture, startCapture } from "./template-capture.server";
import { catalogTemplateInputSchema } from "./template-run.schema";
import { getTemplateCatalog, listTemplateCatalog } from "./template-catalog.server";
import { proposalInputSchema } from "./template-proposal.schema";
import { deleteTemplateProposal, getTemplateProposal, listTemplateProposals } from "./template-proposal.server";
import { checkOrgTemplate, deleteOrgTemplate, getOrgTemplate, listOrgTemplates, orgTemplateChoices, renameOrgTemplate, saveOrgTemplate, orgTemplateSecrets } from "./org-templates.server";

/**
 * Confirming an apply for several agents at once (owners and admins). No page calls this yet; the
 * card's Apply a template uses `applyToAgent` below.
 */
const confirmApply = authedProcedure.input(issueApplyGrantInputSchema).handler(async ({ input, context }) => issueApplyGrant(context.session, input));
const revokeApply = authedProcedure.input(revokeApplyGrantInputSchema).handler(async ({ input, context }) => revokeApplyGrant(context.session, input.grantId));

/** What the console shows about an agent's template: its steps, how applying went, what is left to do. Every role. */
const forAgent = authedProcedure.input(agentTemplateInputSchema).handler(async ({ input, context }) => runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole));
/** Owners and admins: confirm the template's settings steps that were left waiting on this agent. */
const confirmForAgent = authedProcedure.input(agentTemplateInputSchema).handler(async ({ input, context }) => rerunTemplateForAgent(context.session, input.vmId, "confirm"));
/** Owners and admins: have the agent run steps again (confirm, set a changed setting again, try a failed step again). */
const rerunForAgent = authedProcedure.input(rerunTemplateInputSchema).handler(async ({ input, context }) => rerunTemplateForAgent(context.session, input.vmId, input.what));

/** Owners and admins: tick off a to-do item the console cannot check itself. */
const markTodo = authedProcedure.input(markTodoInputSchema).handler(async ({ input, context }) => markTemplateTodo(context.session, input));

/**
 * Applying a template to an agent that already runs (owners and admins). A preview first, which
 * changes nothing; then one Confirm for the preview that was shown.
 */
const previewForAgent = authedProcedure.input(previewTemplateInputSchema).handler(async ({ input, context }) => {
  await previewTemplateForAgent(context.session, input.vmId, input.template, input.timeZone);
  return runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole);
});
/** Drops what is waiting: a preview, or an apply that was confirmed and that the agent has not reported. */
const cancelRequest = authedProcedure.input(agentTemplateInputSchema).handler(async ({ input, context }) => {
  await cancelTemplateRequest(context.session, input.vmId);
  return runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole);
});
/** Has the agent say again when each file the preview keeps was last written (after the person edited one on the agent). */
const recheckPreview = authedProcedure.input(agentTemplateInputSchema).handler(async ({ input, context }) => {
  await recheckTemplatePreview(context.session, input.vmId);
  return runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole);
});
/**
 * Apply for the preview that is shown. On an agent that asks for one, this sends a confirmation
 * code over the organization's chat channel and the apply follows the code (`confirmCode`).
 */
const applyToAgent = authedProcedure.input(applyTemplateInputSchema).handler(async ({ input, context }) => {
  await startTemplateApply(context.session, input);
  return runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole);
});
/** The code the person typed, for the firewall to check. */
const confirmCode = authedProcedure.input(confirmTemplateCodeInputSchema).handler(async ({ input, context }) => {
  await confirmTemplateCode(context.session, input);
  return runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole);
});
/** Drops the code that is waiting, or the reason the last one did not go through. The preview stays. */
const cancelCode = authedProcedure.input(agentTemplateInputSchema).handler(async ({ input, context }) => {
  await cancelTemplateCode(context.session, input.vmId);
  return runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole);
});

/**
 * The organization's own templates (owners and admins; a member gets FORBIDDEN from each, and an
 * empty list of choices). `check` validates files without storing anything.
 */
const orgList = authedProcedure.handler(async ({ context }) => listOrgTemplates(context.session));
const orgChoices = authedProcedure.handler(async ({ context }) => orgTemplateChoices(context.session.organizationId, context.session.memberRole));
const orgGet = authedProcedure.input(orgTemplateInputSchema).handler(async ({ input, context }) => getOrgTemplate(context.session, input.id));
const orgSecrets = authedProcedure.input(orgTemplateInputSchema).handler(async ({ input, context }) => orgTemplateSecrets(context.session, input.id));
const orgCheck = authedProcedure.input(checkOrgTemplateInputSchema).handler(async ({ input, context }) => checkOrgTemplate(context.session, input.files, input.kind, input.versionOf));
const orgSave = authedProcedure.input(saveOrgTemplateInputSchema).handler(async ({ input, context }) => {
  const saved = await saveOrgTemplate(context.session, input);
  // A draft captured from an agent is not kept once it is a template.
  if (saved.ok && input.fromCapture) await clearCaptureDraft(context.session.organizationId, input.fromCapture.vmId, input.fromCapture.id);
  return saved;
});

/**
 * Save as template (owners and admins): ask the agent to read its setup, and drop the draft or stop
 * waiting. The draft itself is opened in the editor (`/dashboard/templates/new?capture=<agent>`).
 */
const captureStart = authedProcedure.input(captureStartInputSchema).handler(async ({ input, context }) => {
  await startCapture(context.session, input.vmId, { replace: input.replace });
  return runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole);
});
const captureDiscard = authedProcedure.input(captureInputSchema).handler(async ({ input, context }) => {
  await discardCapture(context.session, input.vmId);
  return runGetAgentTemplate(context.session.organizationId, input.vmId, context.session.memberRole);
});
const orgRename = authedProcedure.input(renameOrgTemplateInputSchema).handler(async ({ input, context }) => renameOrgTemplate(context.session, input));
const orgDelete = authedProcedure.input(orgTemplateInputSchema).handler(async ({ input, context }) => deleteOrgTemplate(context.session, input.id));

/**
 * The templates an agent can be created from or have applied, for a tool: ControlClaw's for
 * everyone, the organization's own for owners and admins. `catalogGet` adds one template's steps
 * and to-do list, and for one of the organization's own a sentence on what it runs.
 */
const templateCatalog = authedProcedure.handler(async ({ context }) => listTemplateCatalog(context.session.organizationId, context.session.memberRole));
const templateCatalogGet = authedProcedure.input(catalogTemplateInputSchema).handler(async ({ input, context }) => getTemplateCatalog(context.session.organizationId, context.session.memberRole, input.template));

export const templatesRouter = {
  catalog: templateCatalog,
  catalogGet: templateCatalogGet,
  capture: {
    start: captureStart,
    discard: captureDiscard,
    /** Owners and admins: the organization's agents, each with where Save as template stands for it ("New template, from an agent"). */
    agents: authedProcedure.handler(async ({ context }) => captureAgents(context.session)),
  },
  check: {
    forAgent: authedProcedure.input(checkAgentInputSchema).handler(async ({ input, context }) => templateCheckView(context.session.organizationId, input.vmId, context.session.memberRole)),
    forBatch: authedProcedure.input(checkBatchInputSchema).handler(async ({ input, context }) => batchCheckView(context.session, input.batchId)),
    start: authedProcedure.input(checkStartInputSchema).handler(async ({ input, context }) => {
      await startTemplateCheck(context.session, input);
      return templateCheckView(context.session.organizationId, input.vmId, context.session.memberRole);
    }),
    startBatch: authedProcedure.input(checkStartBatchInputSchema).handler(async ({ input, context }) => {
      await startBatchCheck(context.session, input);
      return batchCheckView(context.session, input.batchId);
    }),
    confirmCode: authedProcedure.input(checkCodeInputSchema).handler(async ({ input, context }) => {
      await confirmTemplateCheckCode(context.session, input);
      return { ok: true as const };
    }),
    cancel: authedProcedure.input(checkAgentInputSchema).handler(async ({ input, context }) => {
      await cancelTemplateCheck(context.session, input.vmId);
      return { ok: true as const };
    }),
    openReport: authedProcedure.input(checkAgentInputSchema).handler(async ({ input, context }) => openCheckReport({ ...context.session, email: context.user.email ?? null }, input.vmId)),
  },
  /** Proposed updates from Doctor repairs (owners and admins). Reading and deleting only: nothing applies one. */
  proposals: {
    list: authedProcedure.handler(async ({ context }) => listTemplateProposals(context.session)),
    get: authedProcedure.input(proposalInputSchema).handler(async ({ input, context }) => getTemplateProposal(context.session, input.id)),
    delete: authedProcedure.input(proposalInputSchema).handler(async ({ input, context }) => {
      await deleteTemplateProposal(context.session, input.id);
      return { ok: true as const };
    }),
  },
  org: { list: orgList, choices: orgChoices, get: orgGet, secrets: orgSecrets, check: orgCheck, save: orgSave, rename: orgRename, delete: orgDelete }, confirmApply, revokeApply, forAgent, confirmForAgent, rerunForAgent, markTodo, previewForAgent, cancelRequest, recheckPreview, applyToAgent, confirmCode, cancelCode };
