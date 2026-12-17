/**
 * Words and numbers for the agent's Calls page (`PhoneCallHistory`), worked out from the call history
 * the agent already sends. Pure functions, no classes: the box's stylesheet build does not scan this file.
 */
import type { PhoneCallSummary, PhoneFallbackReason } from "@controlclaw/phone/history";

/** The voice-call plugin's end reasons, in words. Unknown ones are shown as they come. */
const END_TEXT: Record<string, string> = {
  completed: "Ended normally",
  "hangup-user": "Caller hung up",
  "hangup-bot": "Agent hung up",
  "no-answer": "No answer",
  busy: "Line busy",
  voicemail: "Went to voicemail",
  timeout: "Hit the call limit",
  canceled: "Cancelled",
  cancelled: "Cancelled",
  error: "Failed",
  failed: "Failed",
};

/** How a call ended, in words. */
export function endText(call: Pick<PhoneCallSummary, "endReason" | "active" | "state">): string {
  if (call.active) return "In progress";
  const code = call.endReason ?? call.state;
  return END_TEXT[code] ?? code;
}

/** Why the agent refused a realtime stream (`agent_refused` details from the vm-agent). */
const REFUSAL_TEXT: Record<string, string> = {
  clock_skew: "its clock is off",
  signature: "the firewall's signature did not match",
  envelope: "the stream's details did not match",
  envelope_digest: "the stream's details did not match",
  envelope_fields: "the stream's details did not match",
  generation: "the phone settings had changed",
  deadline: "the call was past its time limit",
  concurrency: "too many calls were running at once",
  not_assigned: "phone is not assigned to it",
  route: "the call's route did not match",
  ticket_used: "the stream's ticket was already used",
  token: "the stream's ticket was not valid",
  token_lifetime: "the stream's ticket had expired",
  error: "of an error on the agent",
};

const FALLBACK_TEXT: Record<PhoneFallbackReason, string> = {
  never_connected: "The realtime stream never reached the agent",
  agent_refused: "The agent refused the realtime stream",
  plugin_refused: "The voice plugin refused the realtime stream",
  provider_error: "The realtime voice service failed before it spoke",
  timeout: "The voice plugin did not answer in time",
  dropped: "The realtime connection dropped during the call",
};

/** Why a call fell back to classic speech, in one sentence with no codes (they go under Technical details). */
export function fallbackWords(f: { reason: PhoneFallbackReason; detail?: string }): string {
  const base = FALLBACK_TEXT[f.reason] ?? "Realtime voice was not used";
  if (!f.detail) return base;
  if (f.reason === "agent_refused") {
    const why = REFUSAL_TEXT[f.detail];
    return why ? `${base}: ${why}` : base;
  }
  if (f.reason === "plugin_refused") {
    if (f.detail === "not listening") return "The voice plugin was not listening for the realtime stream";
    if (f.detail === "connection error") return "The agent could not connect to the voice plugin";
  }
  return base;
}

/** The call's error codes (`errors`) in words, one line each. Stream codes are left out: the fallback says it. */
export function errorWords(errors: string[]): string[] {
  const out: string[] = [];
  for (const e of errors) {
    const failed = /^reply failed(?: ×(\d+))?$/.exec(e);
    if (failed) {
      const n = Number(failed[1] ?? 1);
      out.push(n === 1 ? "One reply could not be given in time." : `${n} replies could not be given in time.`);
    } else if (e === "call error" || e === "call failed") {
      out.push("The call failed.");
    } else if (!e.startsWith("stream ")) {
      out.push(e);
    }
  }
  return out;
}

/** "1.9 s", "850 ms", "—". */
export function latencyText(ms: number | null): string {
  if (ms === null) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** A first answer slower than this is shown in the warning colour. */
export const SLOW_FIRST_ANSWER_MS = 5_000;

/** `openai/gpt-realtime-1.5` → "GPT-Realtime 1.5", `gpt-live-1` → "GPT-Live 1"; other models as they are, without the provider. */
export function voiceModelName(model: string | null): string | null {
  if (!model) return null;
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const m = /^gpt-(realtime|live)(?:-(mini))?(?:-([\d.]+))?$/i.exec(bare);
  if (!m) return bare;
  const kind = m[1].toLowerCase() === "live" ? "GPT-Live" : "GPT-Realtime";
  return [kind, m[2] ? "mini" : null, m[3] ?? null].filter(Boolean).join(" ");
}

/** The model part of `provider/model`. */
export function bareModel(model: string | null): string | null {
  if (!model) return null;
  return model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
}

export type CallStats = {
  /** Calls started in the window. */
  calls: number;
  /** Seconds of the window's finished calls. */
  talkSeconds: number;
  /** Median first answer, or null with none measured. */
  typicalFirstMs: number | null;
  /** Calls where realtime was used or tried. */
  realtimeTried: number;
  realtimeOk: number;
  fellBack: number;
};

export const STATS_WINDOW_MS = 7 * 86_400_000;

/** The numbers at the top of the page, over the last seven days. */
export function callStats(calls: PhoneCallSummary[], now: number): CallStats {
  const recent = calls.filter((c) => c.startedAt >= now - STATS_WINDOW_MS);
  const firsts = recent
    .map((c) => c.firstResponseMs)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  const mid = firsts.length >> 1;
  const typicalFirstMs = firsts.length === 0 ? null : firsts.length % 2 ? firsts[mid] : (firsts[mid - 1] + firsts[mid]) / 2;
  return {
    calls: recent.length,
    talkSeconds: recent.reduce((s, c) => s + (c.durationSeconds ?? 0), 0),
    typicalFirstMs,
    realtimeTried: recent.filter((c) => c.mode !== "classic").length,
    realtimeOk: recent.filter((c) => c.mode === "realtime").length,
    fellBack: recent.filter((c) => c.mode === "fallback").length,
  };
}
