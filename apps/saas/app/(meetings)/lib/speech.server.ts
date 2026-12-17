import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { LEGACY_SPEECH_MODELS, speechFamily, type SpeechPolicy, type SpeechProvider } from "@controlclaw/meetings";
import { db } from "@/lib/db";
import { llmCredential } from "@/lib/db/schema/llm";
import { speechModels } from "@/app/(llm)/lib/ai-gateway-keys.server";
import { agentSpeechFamilies, speechChoices, type SpeechChoice } from "./speech";

/** Speech for Meetings and Phone: which credentials can carry it and which models an agent can run. */

export type SpeechProviderOption = { provider: SpeechProvider; credentialId: string; label: string };

/** The organization's credentials that can carry speech, included credit first. */
export async function orgSpeechProviders(orgId: string): Promise<SpeechProviderOption[]> {
  const credentials = await db
    .select({ id: llmCredential.id, provider: llmCredential.provider, kind: llmCredential.kind })
    .from(llmCredential)
    .where(and(eq(llmCredential.organizationId, orgId), eq(llmCredential.state, "active")));
  const options = credentials.flatMap<SpeechProviderOption>((c) => {
    if (c.provider === "controlclaw_included") return [{ provider: "gateway", credentialId: "included", label: "AI Gateway · included credit" }];
    if (c.provider === "vercel_gateway" && c.kind === "api_key") return [{ provider: "gateway", credentialId: c.id, label: "AI Gateway · your key" }];
    if (c.provider === "openai" && c.kind === "api_key") return [{ provider: "openai", credentialId: c.id, label: "OpenAI · your key" }];
    if ((c.provider === "openai_codex" || c.provider === "openai") && c.kind === "oauth")
      return [{ provider: "codex", credentialId: c.id, label: "ChatGPT/Codex · subscription" }];
    return [];
  });
  return options.sort((a, b) => Number(b.credentialId === "included") - Number(a.credentialId === "included"));
}

/**
 * Every provider's models for one agent, from the Gateway catalog, the agent's voice adapter and
 * the firewall: an older firewall only lets gpt-realtime-1.5 through, so until it reports
 * `speech_families` the agent is offered what it was offered before.
 */
export async function agentSpeechChoices(
  features: readonly string[] | null | undefined,
  firewallFamilies: boolean,
): Promise<Record<SpeechProvider, SpeechChoice[]>> {
  const catalog = await speechModels();
  const families = firewallFamilies ? agentSpeechFamilies(features) : [];
  return {
    gateway: speechChoices(catalog, "gateway", families),
    openai: speechChoices(catalog, "openai", families),
    codex: speechChoices(catalog, "codex", families),
  };
}

/** Wake words need an agent whose voice adapter takes them and a firewall that passes them on (D4). */
export function wakeSupported(features: readonly string[] | null | undefined, firewallAccess: { speechWake?: boolean } | null | undefined): boolean {
  return firewallAccess?.speechWake === true && !!features?.includes("speech_wake");
}
/**
 * Meetings in wake mode on gpt-live listen on the agent and connect only when called (D6/D7): the
 * agent must have its local listener and the firewall must allow a session per request.
 */
export function localWakeSupported(features: readonly string[] | null | undefined, firewallAccess: { speechWakeSessions?: boolean } | null | undefined): boolean {
  return firewallAccess?.speechWakeSessions === true && !!features?.includes("speech_wake_local");
}
/** Acting on a meeting after it ends needs an agent that does it and a firewall that passes the switch on. */
export function followUpSupported(features: readonly string[] | null | undefined, firewallAccess: { meetingFollowUp?: boolean } | null | undefined): boolean {
  return firewallAccess?.meetingFollowUp === true && !!features?.includes("meeting_followup");
}

/** Meeting instructions written from the console: an agent that takes them from its firewall, and a firewall that asks for the code. */
export function instructionsSupported(features: readonly string[] | null | undefined, firewallAccess: { meetingInstructions?: boolean } | null | undefined): boolean {
  return firewallAccess?.meetingInstructions === true && !!features?.includes("meeting_instructions");
}

/** Always listening and the reminders switch need an agent whose adapter has them and a firewall that passes them on. */
export function alwaysSupported(features: readonly string[] | null | undefined, firewallAccess: { speechAlways?: boolean } | null | undefined): boolean {
  return firewallAccess?.speechAlways === true && !!features?.includes("speech_always");
}
/** Presenting in meetings (docs/plans/meeting-present.md): the agent's voice adapter presents and the firewall confirms the setting. */
export function presentSupported(features: readonly string[] | null | undefined, firewallAccess: { meetingPresent?: boolean } | null | undefined): boolean {
  return firewallAccess?.meetingPresent === true && !!features?.includes("meeting_present");
}

/** The meeting model (docs/plans/meeting-model.md): the agent's patched consult takes a model, and the firewall takes the setting. */
export function consultModelSupported(features: readonly string[] | null | undefined, firewallAccess: { meetingConsultModel?: boolean } | null | undefined): boolean {
  return firewallAccess?.meetingConsultModel === true && !!features?.includes("meeting_consult_model");
}
/** Full agent in meetings (docs/plans/meeting-full-agent.md): the agent's voice adapter runs tasks and the firewall confirms the setting. */
export function fullAgentSupported(features: readonly string[] | null | undefined, firewallAccess: { meetingFullAgent?: boolean } | null | undefined): boolean {
  return firewallAccess?.meetingFullAgent === true && !!features?.includes("meeting_full_agent");
}
export function assertWakeSupported(features: readonly string[] | null | undefined, firewallAccess: { speechWake?: boolean } | null | undefined): void {
  if (!wakeSupported(features, firewallAccess))
    throw new ORPCError("BAD_REQUEST", { message: "Update this agent and its firewall to set wake words." });
}

/**
 * A saved speech setting must name a model this agent can be offered. The model it already has
 * stays acceptable while the agent and firewall can still run it, even after the catalog stops
 * listing it, so an unrelated change (mode, enable) is never refused for it.
 */
export async function assertSpeechModel(
  speech: SpeechPolicy,
  features: readonly string[] | null | undefined,
  firewallFamilies: boolean,
  current?: SpeechPolicy | null,
): Promise<void> {
  const choices = await agentSpeechChoices(features, firewallFamilies);
  const families = firewallFamilies ? agentSpeechFamilies(features) : [];
  const family = speechFamily(speech.provider, speech.model);
  const kept =
    current?.provider === speech.provider &&
    current.model === speech.model &&
    (families.length ? !!family && families.includes(family) : LEGACY_SPEECH_MODELS[speech.provider].includes(speech.model));
  if (!kept && !choices[speech.provider].some((c) => c.model === speech.model))
    throw new ORPCError("BAD_REQUEST", {
      message: "This agent can’t use that speech model. Update the agent, or choose another model.",
    });
}
