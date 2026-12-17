import { z } from "zod";
import type { DoctorCli, DoctorState } from "@/lib/db/schema/doctor";
import { DOCTOR_KINDS, type DoctorKind } from "@/lib/db/schema/doctor-kinds";
export const doctorVmSchema = z.object({ vmId: z.string().min(1).max(100) });
export const doctorSessionSchema = z.object({
  sessionId: z.string().min(1).max(100),
});
/**
 * Problems a Firewall Doctor start may name instead of free text (docs/plans/doctor-rescue.md): the
 * firewall's own pages may be what is broken, so nothing can be typed there. The firewall maps each
 * id to fixed prompt text (mitm-agent doctor.ts FIREWALL_PRESETS).
 */
export const FIREWALL_DOCTOR_PRESETS = {
  pages: "Firewall pages don’t load",
  egress: "Agents have no internet",
  dns: "Names don’t resolve",
  update: "The last update failed",
  disk: "The disk is full",
  unlock: "Disks don’t unlock",
} as const;
export type FirewallDoctorPreset = keyof typeof FIREWALL_DOCTOR_PRESETS;
/**
 * Doctor's coding agent, credential and model. Each may be left out (the MCP tools): the console then
 * picks as the forms do (`doctorDefaultChoice`: a subscription, then an API key, then the AI Gateway,
 * then the included tokens, with the coding agent made for it, and that credential's first model).
 */
export const doctorChoiceSchema = z.object({
  cli: z.enum(["claude", "codex", "pi"]).optional(),
  credentialId: z.string().min(1).max(100).optional(),
  model: z.string().trim().min(1).max(150).optional(),
});
/** The notes' fingerprint as the firewall's code message names it: the first 8 hex of their SHA-256. */
export const DOCTOR_NOTES_FINGERPRINT = z.string().regex(/^[0-9a-f]{8}$/);
/** At most this many characters of a person's question to Doctor about a finding; the firewall cuts to the same. */
export const DOCTOR_QUESTION_MAX = 1000;
export const doctorStartSchema = doctorVmSchema.extend({
  ...doctorChoiceSchema.shape,
  /** Firewall Doctor only: the first message, from the fixed list. */
  preset: z.enum(Object.keys(FIREWALL_DOCTOR_PRESETS) as [FirewallDoctorPreset, ...FirewallDoctorPreset[]]).optional(),
  /**
   * A repair of one failed step of the agent's template: the step a person pressed the button on.
   * The firewall asks the agent which step failed and refuses any other; nothing else about the
   * repair comes from here.
   */
  step: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})?$/).optional(),
  /**
   * A capture session: the coding agent reads the agent and writes a template of it. Nothing about
   * what it writes comes from here; the firewall writes the first message.
   */
  capture: z.literal(true).optional(),
  /**
   * A session about an AI Log Review finding (an `agent_activity` id): the coding agent finds which
   * process on the agent makes the finding's requests. The firewall writes the first message from
   * the finding's facts; the investigation goes along as notes (docs/plans/finding-investigation-chat.md).
   */
  finding: z.string().min(1).max(64).optional(),
  /**
   * With `finding`: what the person wants Doctor to find out. It goes in the command's encrypted part;
   * the firewall puts it after its own instructions, as the person's question, and names it in the code message.
   */
  question: z.string().trim().max(DOCTOR_QUESTION_MAX).optional(),
  /**
   * With `finding`: the notes' fingerprint the person was shown before sending. When the notes have
   * changed since (a follow-up finished), the start is refused, so the code message never names other
   * notes than the dialog did.
   */
  notesFingerprint: DOCTOR_NOTES_FINGERPRINT.optional(),
}).strict()
  .refine((input) => !input.question || input.finding, "a question goes with a session about a finding")
  .refine((input) => !input.notesFingerprint || input.finding, "a notes fingerprint goes with a session about a finding")
  .refine((input) => !(input.step && input.capture), "a session is a repair of a step or a capture, not both")
  .refine((input) => !(input.finding && (input.step || input.capture || input.preset)), "a session about a finding is nothing else");
export const doctorConfirmSchema = doctorSessionSchema.extend({
  code: z.string().regex(/^(?:\d{6}|[0-9a-hjkmnp-tv-z]{16})$/),
});
// Reject legacy transcript uploads instead of silently accepting content at this endpoint.
export const doctorUploadSchema = doctorSessionSchema.extend({
  // What the session is for. A firewall older than the field sends none: the target then says which repair.
  kind: z.enum(DOCTOR_KINDS).optional(),
  state: z.enum(["running", "ended", "failed"]),
  endReason: z.enum([
    "The firewall couldn’t save the Doctor transcript.",
    "The selected credential is unavailable or expired.", "Doctor session window expired.",
    "The doctor turn failed.", "Stopped by the owner.", "The firewall is retrying stopping the doctor unit.",
    "Doctor session idle timeout.", "Doctor session stopped after a runner error.", "Firewall is shutting down.",
  ]).optional(),
  // A repair started on the firewall's own page (docs/plans/doctor-rescue.md): the row the console
  // needs, sent once when the code is confirmed. Metadata only; the problem stays on the firewall.
  created: z.object({
    vmId: z.string().min(1).max(100),
    cli: z.enum(["claude", "codex", "pi"]),
    credentialId: z.string().min(1).max(100),
    model: z.string().min(1).max(150),
    summary: z.string().min(1).max(500),
    sentVia: z.string().max(200),
    startedBy: z.string().min(1).max(100),
    endsAt: z.string().datetime(),
  }).strict().optional(),
}).strict();
export type DoctorSessionView = {
  id: string;
  vmId: string;
  kind: DoctorKind;
  cli: DoctorCli;
  model: string;
  state: DoctorState;
  summary: string;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  endsAt: string | null;
  endReason: string | null;
};
export type DoctorCredentialView = {
  id: string;
  label: string;
  provider: string;
  clis: DoctorCli[];
  models: { id: string; name: string }[];
};
export type DoctorView = {
  vmId: string;
  /** `firewall`: this view repairs the organization's firewall itself, not an agent. */
  target?: "agent" | "firewall";
  name: string;
  supported: boolean;
  reason: string | null;
  firewallOnline: boolean;
  /** The firewall serves its own start page, where the problem is written without passing through the console. */
  startOnFirewall?: boolean;
  canManage: boolean;
  /**
   * Repairing a failed step of this agent's template: the step that failed now, and why Doctor
   * cannot be asked to repair it, or null when it can. Absent for the firewall.
   */
  templateRepair?: { step: string | null; title: string | null; template: string | null; blocked: string | null };
  /** A capture session on this agent: why it cannot be started, or null when it can. Absent for the firewall. */
  templateCapture?: { blocked: string | null };
  credentials: DoctorCredentialView[];
  /** The organization has an AI Gateway key the firewall cannot run Doctor with yet (no `doctor_gateway_key`): left out of `credentials`. */
  gatewayNeedsUpdate?: boolean;
  session: DoctorSessionView | null;
};

/** What a Doctor form says when it has no credential to run with. */
export function doctorNoCredential(view: Pick<DoctorView, "gatewayNeedsUpdate">): string {
  return view.gatewayNeedsUpdate
    ? "Your AI Gateway key needs a firewall update before Doctor can use it. Update the firewall from the Firewall page, or connect a ChatGPT subscription or another key in Model providers."
    : "Doctor needs an AI provider. Connect a ChatGPT subscription or add an API key in Model providers.";
}

/** The kind a repair has from its target alone. */
export function doctorRepairKind(onFirewall: boolean): DoctorKind {
  return onFirewall ? "repair-firewall" : "repair-agent";
}

/** The page's view with the model lists `doctor.models` read from the agents, once they arrive. */
export function withLiveModels(
  view: DoctorView,
  live: { id: string; models: { id: string; name: string }[] }[] | null,
): DoctorView {
  if (!live?.length) return view;
  return {
    ...view,
    credentials: view.credentials.map((c) => {
      const models = live.find((l) => l.id === c.id)?.models;
      return models?.length ? { ...c, models } : c;
    }),
  };
}

// Shared with the firewall's Doctor start page (packages/console-ui).
export { DOCTOR_CLI_NAMES, doctorDefaultChoice, doctorFormPick, doctorModelsForCli, doctorSelectedModel } from "@controlclaw/console-ui/lib/doctor-models";
import { DOCTOR_CLI_NAMES, doctorDefaultChoice, doctorFormPick, doctorModelsForCli, doctorSelectedModel } from "@controlclaw/console-ui/lib/doctor-models";

/**
 * The coding agent, credential and model a start runs with, from what was given: what is left out is
 * picked as the forms pick it. A credential that was named is kept as named (the start then refuses
 * it when it does not fit); null when the organization has no credential to pick.
 */
export function resolveDoctorChoice(
  credentials: readonly DoctorCredentialView[],
  given: z.infer<typeof doctorChoiceSchema>,
): { cli: DoctorCli; credentialId: string; model: string } | { error: string } {
  if (!credentials.length)
    return { error: "Doctor needs an AI provider. Connect a ChatGPT subscription, add an Anthropic, OpenAI or AI Gateway key, or activate included AI tokens in Model providers." };
  const named = given.credentialId ? credentials.find((c) => c.id === given.credentialId) : undefined;
  if (given.credentialId && !named) return { error: "No AI key with that id in this organization. See doctor_get for the keys Doctor can use." };
  const cli = given.cli ?? (named ? doctorDefaultChoice([named])?.cli : undefined) ?? doctorDefaultChoice(credentials)?.cli;
  if (!cli) return { error: "None of the organization's AI keys can run a coding agent." };
  if (named && !named.clis.includes(cli)) return { error: `${named.label} can’t run ${DOCTOR_CLI_NAMES[cli]}. Choose a compatible provider credential or included AI tokens. ChatGPT subscriptions work with Codex and Pi.` };
  const credential = named ?? doctorFormPick(credentials, cli, "").credential;
  if (!credential) return { error: "No AI key of this organization can run that coding agent. Leave the coding agent out, or pick one doctor_get lists for a key." };
  const model = given.model ?? doctorSelectedModel(doctorModelsForCli(credential, cli), "");
  if (!model) return { error: `${credential.label} offers no model for that coding agent.` };
  return { cli, credentialId: credential.id, model };
}

/**
 * A proposed or running session that is over by its clock: a proposal whose code expired (or, with
 * no code yet, three minutes after it was made), a run past its end. The Doctor tab ends such a
 * session when it reads it; every other view reports it as over the same way.
 */
export function doctorSessionExpired(row: { state: string; endsAt: Date | null; codeExpiresAt: Date | null; createdAt: Date }, now = Date.now()): boolean {
  if (row.state === "running") return !!row.endsAt && row.endsAt.getTime() <= now;
  if (row.state !== "proposed") return false;
  return row.codeExpiresAt ? row.codeExpiresAt.getTime() <= now : now - row.createdAt.getTime() > 180_000;
}
