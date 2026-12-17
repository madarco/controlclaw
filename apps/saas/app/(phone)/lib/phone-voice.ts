import type { SpeechPolicy, WakePolicy } from "@controlclaw/meetings";

/**
 * The Voice settings of an assigned number (T-phonevoice): what a save changes, and which of those
 * changes need the firewall's code. The firewall decides (rust/bins/mitm-agent/src/channels/phone/mod.rs, kind
 * `voice`); this mirrors its rules so the dialog can say so before Save.
 */

type Speech = Pick<SpeechPolicy, "provider" | "credentialId" | "model" | "maxMinutes">;
export type VoiceSettings = {
  speech: Speech | null;
  wake?: WakePolicy;
  maxDurationSeconds: number;
  maxConcurrentCalls: number;
};
export type VoiceCurrent = {
  speech?: Speech | null;
  wake?: WakePolicy;
  maxDurationSeconds?: number;
  maxConcurrentCalls?: number;
};

export function sameSpeech(a: Speech | null | undefined, b: Speech | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.provider === b.provider && a.credentialId === b.credentialId && a.model === b.model && a.maxMinutes === b.maxMinutes;
}

const sameWake = (a: WakePolicy, b: WakePolicy) => a.enabled === b.enabled && a.words.join("\n") === b.words.join("\n");

/**
 * Each change a save makes, in plain words, and the ones that need a code: a different speech
 * provider or model (a new speech credential binding), and a higher limit. Classic speech, wake
 * words and lower limits apply without one.
 */
export function voiceChanges(
  current: VoiceCurrent,
  next: VoiceSettings,
  modelName: (speech: Speech) => string = (s) => s.model,
): { changes: string[]; coded: string[] } {
  const changes: string[] = [];
  const coded: string[] = [];
  if (!sameSpeech(current.speech, next.speech)) {
    if (!next.speech) changes.push("Classic speech");
    else {
      const line = `Realtime voice with ${modelName(next.speech)}`;
      changes.push(line);
      coded.push(line);
    }
  }
  // Settings saved before wake words have none: the agent answers every turn, whatever the names.
  if (next.wake && !sameWake(current.wake ?? { enabled: false, words: next.wake.words }, next.wake))
    changes.push(
      next.wake.enabled
        ? `Answer only when called ${next.wake.words.join(" or ")}`
        : current.wake?.enabled
          ? "Answer every turn"
          : `Names saved for later: ${next.wake.words.join(", ")}`,
    );
  const minutes = (current.maxDurationSeconds ?? 300) / 60,
    calls = current.maxConcurrentCalls ?? 1;
  const nextMinutes = next.maxDurationSeconds / 60;
  if (nextMinutes !== minutes) {
    const line = `${nextMinutes} ${nextMinutes === 1 ? "minute" : "minutes"} per call (was ${minutes})`;
    changes.push(line);
    if (nextMinutes > minutes) coded.push(line);
  }
  if (next.maxConcurrentCalls !== calls) {
    const line = `${next.maxConcurrentCalls} ${next.maxConcurrentCalls === 1 ? "call" : "calls"} at once (was ${calls})`;
    changes.push(line);
    if (next.maxConcurrentCalls > calls) coded.push(line);
  }
  return { changes, coded };
}
