/**
 * Phone call history as the agent box shows it (`/__cc/phone`). Built on the box from the voice-call
 * plugin's own call records and what the vm-agent saw of each call; nothing here goes to the
 * control plane. Numbers are masked to their last four digits before they leave the vm-agent.
 */

/** How a call actually ran. */
export type PhoneCallMode = "realtime" | "classic" | "fallback";

/**
 * Why a realtime call ended up on classic speech. Each one says where it broke:
 *
 *   never_connected   realtime was expected but no stream reached this agent (Twilio or firewall side)
 *   agent_refused     the vm-agent refused the firewall's stream (`detail` names the check)
 *   plugin_refused    the voice-call plugin refused the stream the vm-agent handed it
 *   provider_error    the stream opened, then the realtime voice session ended before speaking
 *   timeout           the voice-call plugin did not answer the stream in time
 *   dropped           realtime spoke, then the stream ended and the call carried on in classic
 */
export type PhoneFallbackReason =
  | "never_connected"
  | "agent_refused"
  | "plugin_refused"
  | "provider_error"
  | "timeout"
  | "dropped";

export type PhoneCallSummary = {
  /** The plugin's call id (a UUID): what detail and delete take. */
  id: string;
  direction: "inbound" | "outbound";
  /** Last four digits, e.g. `…0142`. */
  from: string;
  to: string;
  startedAt: number;
  endedAt: number | null;
  /** Seconds from answer (or start) to end; null while the call is live. */
  durationSeconds: number | null;
  /** The plugin's call state; one of its end reasons once the call is over. */
  state: string;
  endReason: string | null;
  active: boolean;
  mode: PhoneCallMode;
  fallback: { reason: PhoneFallbackReason; detail?: string } | null;
  /** Realtime speech provider and model when realtime was used or tried, else the classic reply model. */
  provider: string | null;
  model: string | null;
  /** The model classic replies use (`provider/model`), when realtime was used or tried. */
  replyModel: string | null;
  /** From the caller's first words to the agent's first answer, or to realtime's first audio. */
  firstResponseMs: number | null;
  /** Short, safe codes: stream refusals and close codes, failed replies, error end reasons. */
  errors: string[];
  turns: number;
  /** Voice minutes (gpt-live plan, D11): seconds billed (gpt-live) or connected (gpt-realtime). Absent from older agents. */
  voiceSeconds?: number | null;
};

export type PhoneTranscriptEntry = { at: number; speaker: "caller" | "agent"; text: string };

export type PhoneCallDetail = PhoneCallSummary & { transcript: PhoneTranscriptEntry[]; transcriptTruncated: boolean };

export type PhoneHistoryResponse = { calls: PhoneCallSummary[]; available: boolean };

const FALLBACK_TEXT: Record<PhoneFallbackReason, string> = {
  never_connected: "The realtime stream never reached the agent",
  agent_refused: "The agent refused the realtime stream",
  plugin_refused: "The voice plugin refused the realtime stream",
  provider_error: "The realtime voice service failed before speaking",
  timeout: "The voice plugin did not answer in time",
  dropped: "The realtime connection dropped during the call",
};

/** One plain sentence for a fallback, with its code when there is one. */
export function phoneFallbackText(f: { reason: PhoneFallbackReason; detail?: string }): string {
  return FALLBACK_TEXT[f.reason] + (f.detail ? ` (${f.detail})` : "");
}

export const PHONE_MODE_LABEL: Record<PhoneCallMode, string> = {
  realtime: "Realtime",
  classic: "Classic",
  fallback: "Realtime → classic",
};

/** `+14155550123` → `…0123`. Anything without four digits becomes `…`. */
export function maskPhoneNumber(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `…${digits.slice(-4)}` : "…";
}
