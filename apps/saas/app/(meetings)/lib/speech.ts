import {
  LEGACY_SPEECH_MODELS,
  providerModelId,
  type SpeechFamily,
  type SpeechModel,
  type SpeechProvider,
} from "@controlclaw/meetings";

/**
 * Which speech models an agent can be offered (docs/plans/gpt-live-and-wake-word.md, D13/D14).
 * Pure, so the settings panels and the server that checks a save agree.
 */

/** A model as one provider is asked for it, with what the settings show next to it. */
export type SpeechChoice = {
  model: string;
  name: string;
  family: SpeechFamily;
  /** For Meetings: per connected hour, or an estimate for an hour of meeting. */
  price: string | null;
  /** For Phone: per minute of call. */
  callPrice: string | null;
};

/** The families an agent's voice adapter drives, from what the agent reports (`speech_*` features). */
export function agentSpeechFamilies(features: readonly string[] | null | undefined): SpeechFamily[] {
  return (["realtime", "live"] as const).filter((f) => features?.includes(`speech_${f}`));
}

/**
 * The models to offer for one provider on one agent. An agent whose adapter predates the families
 * (no `speech_*` feature) can only run the model it always ran. ChatGPT/Codex is billed by the
 * subscription and has exactly one model.
 */
export function speechChoices(
  catalog: readonly SpeechModel[],
  provider: SpeechProvider,
  families: readonly SpeechFamily[],
): SpeechChoice[] {
  if (provider === "codex")
    return [{ model: "gpt-realtime", name: "GPT-Realtime", family: "realtime", price: "included in the subscription", callPrice: "included in the subscription" }];
  if (!families.length) {
    const legacy = LEGACY_SPEECH_MODELS[provider][0];
    const known = catalog.find((m) => providerModelId(provider, m.id) === legacy);
    return [{ model: legacy, name: known?.name ?? "GPT-Realtime 1.5", family: "realtime", price: known ? speechPrice(known) : null, callPrice: known ? callPrice(known) : null }];
  }
  return catalog
    .filter((m) => families.includes(m.family))
    .map((m) => ({ model: providerModelId(provider, m.id), name: m.name, family: m.family, price: speechPrice(m), callPrice: callPrice(m) }));
}

// A meeting hour on a gpt-realtime model at gpt-realtime-1.5's audio prices ($32/M in): all the
// meeting audio is input (about $1.15 an hour on its own), plus re-reads and answers. The plan's
// cost table puts that at $1.5–3; other models scale with their audio input price.
const REFERENCE_AUDIO_IN = 0.000032;
const money = (n: number) => (n >= 10 ? `$${Math.round(n)}` : n < 0.1 ? `$${n.toFixed(3).replace(/0$/, "")}` : `$${n.toFixed(2).replace(/\.00$/, "")}`);

/** One short line: per connected hour for live models, an estimated range for token-billed ones. */
export function speechPrice(m: SpeechModel): string | null {
  if (m.family === "live" && m.perSecond) return `${money(m.perSecond * 3600)} an hour while connected`;
  if (m.family === "realtime" && m.audioIn) {
    const ratio = m.audioIn / REFERENCE_AUDIO_IN;
    return `billed by use, about ${money(1.5 * ratio)}–${money(3 * ratio)} an hour in a meeting`;
  }
  return null;
}

/** Per minute of call: exact for live models; for token-billed ones the plan's $0.04–0.08 at 1.5's prices, scaled. */
export function callPrice(m: SpeechModel): string | null {
  if (m.family === "live" && m.perSecond) return `${money(m.perSecond * 60)} a minute while connected`;
  if (m.family === "realtime" && m.audioIn) {
    const ratio = m.audioIn / REFERENCE_AUDIO_IN;
    return `billed by use, about ${money(0.04 * ratio)}–${money(0.08 * ratio)} a minute`;
  }
  return null;
}

/** The model a new speech setting starts on: the first choice (live models sort first). */
export function defaultSpeechModel(choices: readonly SpeechChoice[]): string | undefined {
  return choices[0]?.model;
}
