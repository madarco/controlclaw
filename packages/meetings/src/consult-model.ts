/**
 * The model the meeting voice's lookups run on (docs/plans/meeting-model.md). The console offers these
 * and the agent resolves the default from them, from the same list, so both show the same model.
 *
 * Measured on a real Meet (2026-10-15, six lookups each): the main model Kimi K2.6 at thinking high
 * answered 4 of 6, p50 16.3 s; GPT-5.4 mini at thinking low answered 6 of 6, p50 5.8 s, and its
 * prompt caches. Thinking off was faster but stopped it from using its tools. The Luna and Haiku 5.5
 * models were not measured.
 */
export type ConsultModelChoice = { ref: string; name: string };

/** "Same as the agent's main model". */
export const CONSULT_MODEL_MAIN = "main";

/**
 * Fast models by OpenClaw provider id, best first. The owner's own subscription or keys come before
 * the included tokens. A model is offered only when the agent has the provider and OpenClaw lists
 * the model for it (`models.list`), so a ref here that a build does not know is never used.
 */
export const CONSULT_FAST_MODELS: ReadonlyArray<{ provider: string } & ConsultModelChoice> = [
  { provider: "openai", ref: "openai/gpt-6-luna", name: "GPT-6 Luna" },
  { provider: "openai", ref: "openai/gpt-5.6-luna", name: "GPT-5.6 Luna" },
  { provider: "openai", ref: "openai/gpt-5.4-mini", name: "GPT-5.4 mini" },
  { provider: "anthropic", ref: "anthropic/claude-haiku-5-5", name: "Claude Haiku 5.5" },
  { provider: "anthropic", ref: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5" },
  { provider: "controlclaw", ref: "controlclaw/openai/gpt-5.4-mini", name: "GPT-5.4 mini" },
  { provider: "controlclaw", ref: "controlclaw/anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5" },
];

/** The OpenClaw providers whose model lists decide the choices. */
export const CONSULT_PROVIDERS: readonly string[] = [...new Set(CONSULT_FAST_MODELS.map((m) => m.provider))];

/**
 * The fast models this agent can use, best first: its provider is set up on the agent (`providers`,
 * from `/llm/status`) and OpenClaw lists the model (`listed`, model ids per provider from `/llm/models`).
 */
export function consultModelChoices(providers: readonly string[], listed: Readonly<Record<string, readonly string[]>>): ConsultModelChoice[] {
  return CONSULT_FAST_MODELS.filter((m) => providers.includes(m.provider) && (listed[m.provider] ?? []).includes(m.ref)).map(({ ref, name }) => ({ ref, name }));
}

/**
 * The model the consult really runs on, or null for the main model. Unset follows the default (the
 * first choice), so a new default arrives with an update and follows the agent's providers. A saved
 * model the agent can no longer use (its credential removed) falls back to the default too.
 */
export function effectiveConsultModel(saved: string | undefined, choices: readonly ConsultModelChoice[]): string | null {
  if (saved === CONSULT_MODEL_MAIN) return null;
  if (saved && choices.some((c) => c.ref === saved)) return saved;
  return choices[0]?.ref ?? null;
}
