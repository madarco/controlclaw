/**
 * The models the brain may call on the organization's included AI key (docs/plans/gbrain.md §6).
 *
 * These are the exact strings GBrain puts in a request body's `model`, which is what the proxy's
 * allow-list compares against: GBrain drops its `openai:` provider prefix and sends the bare id
 * (captured on a real install, 2026-09-29). They have to match the tiers the Ansible role pins
 * (`gbrain.yml`: utility, reasoning and subagent on Luna, deep on Terra) and the embedding model it
 * initialises the brain with; a model GBrain asks for that is not here is refused by the proxy.
 *
 * Kept apart from the agents' included list on purpose. An agent answers people on its model and
 * the organization picks it; the brain calls a model to tidy itself, and nobody reads the answer.
 * Luna is cheap enough to run every night, and Terra is used only when an agent asks the brain to
 * think something through.
 */
export const BRAIN_EMBEDDING_MODEL = "text-embedding-3-small";
export const BRAIN_CHAT_MODELS = ["gpt-5.6-luna", "gpt-5.6-terra"] as const;
export const BRAIN_ALLOWED_MODELS: readonly string[] = [BRAIN_EMBEDDING_MODEL, ...BRAIN_CHAT_MODELS];

/**
 * The placeholder shape the brain's vm-agent accepts for its model key: the included key's own
 * (`llm.schema.ts`, provider `controlclaw_included`). Anything else is refused on the box, so a push
 * can never put somebody's real key into GBrain's env file.
 */
export const BRAIN_KEY_PATTERN = /^vck-cc-included-[A-Za-z0-9]{8,64}$/;

/** One of the models the brain's own calls can run on (T-217). The first is the default. */
export type BrainModelId = (typeof BRAIN_CHAT_MODELS)[number];
export const BRAIN_DEFAULT_MODEL: BrainModelId = BRAIN_CHAT_MODELS[0];

/** How the Settings tab names them. */
export const BRAIN_MODEL_LABEL: Record<BrainModelId, string> = {
  "gpt-5.6-luna": "GPT-5.6 Luna",
  "gpt-5.6-terra": "GPT-5.6 Terra",
};

/**
 * What one nightly run costs per 1,000 pages, in dollars, measured on a real brain (T-217, brain.md
 * "What a night costs"): $0.18 for a 1,180-page brain whose agents saved 40 pages that day, on Luna.
 * Terra costs ten times Luna per token ($2 and $12 per million against $0.20 and $1.20), so ten times
 * the night. An estimate for the Settings tab, not a bill: Activity shows what each night really cost.
 */
export const BRAIN_NIGHT_USD_PER_1000_PAGES: Record<BrainModelId, number> = {
  "gpt-5.6-luna": 0.15,
  "gpt-5.6-terra": 1.5,
};
/** A brain with a few pages still runs the cycle's fixed steps. */
const NIGHT_FLOOR_PAGES = 200;

export function isBrainModel(v: unknown): v is BrainModelId {
  return typeof v === "string" && (BRAIN_CHAT_MODELS as readonly string[]).includes(v);
}

/** The expected cost of one night on `model` for a brain of `pages` pages. */
export function brainNightUsd(model: BrainModelId, pages: number | null): number {
  const n = Math.max(NIGHT_FLOOR_PAGES, pages ?? 0);
  return Math.round(BRAIN_NIGHT_USD_PER_1000_PAGES[model] * (n / 1000) * 1000) / 1000;
}
