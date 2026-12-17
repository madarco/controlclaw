/**
 * The models the console offers for OpenAI, ChatGPT and Anthropic credentials, in one place for the
 * agent Model tab, a new agent's default and Doctor (docs/features/llm-providers.md#which-models-are-offered).
 *
 * The list comes from an agent's own OpenClaw catalog (`GET /llm/models`, OpenClaw `models.list`)
 * when one answers, filtered to what the credential can run. When no agent answers, the console uses
 * the hand-kept list below. Client-safe: no server imports, and nothing from llm.schema.ts, which
 * takes its defaults from here.
 */

export type ModelChoice = { id: string; name: string };
/** The providers whose models come from an agent's catalog, or from the hand-kept list. */
export type CuratedProvider = "openai" | "openai_codex" | "anthropic";

export function isCuratedProvider(provider: string): provider is CuratedProvider {
  return provider === "openai" || provider === "openai_codex" || provider === "anthropic";
}

/** OpenClaw's provider id for each: the prefix of its model refs, and the `provider` of `GET /llm/models`. */
export const CURATED_OPENCLAW_PROVIDER: Record<CuratedProvider, "openai" | "anthropic"> = {
  openai: "openai",
  openai_codex: "openai",
  anthropic: "anthropic",
};

/** The model offered first, and what a new agent starts on. Bare ids, without the provider prefix. */
export const RECOMMENDED_MODEL: Record<CuratedProvider, string> = {
  openai_codex: "gpt-6.1-sol",
  openai: "gpt-6.1-sol",
  anthropic: "claude-opus-5-5",
};

/**
 * Used when no agent answers. Updated by hand: the models OpenClaw 2026.9.9 lists in its OpenAI and
 * Anthropic catalogs, less the ones the ChatGPT route has retired. Recommended model first.
 */
export const CURATED_MODELS: Record<CuratedProvider, readonly ModelChoice[]> = {
  openai_codex: [
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "gpt-6-sol", name: "GPT-6 Sol" },
    { id: "gpt-6-luna", name: "GPT-6 Luna" },
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    { id: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
    { id: "gpt-5.5", name: "GPT-5.5" },
  ],
  openai: [
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "gpt-6-sol", name: "GPT-6 Sol" },
    { id: "gpt-6-luna", name: "GPT-6 Luna" },
    { id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { id: "gpt-5.6-terra", name: "GPT-5.6 Terra" },
    { id: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
    { id: "gpt-5.5", name: "GPT-5.5" },
    { id: "gpt-5.5-pro", name: "GPT-5.5 Pro" },
    { id: "gpt-5.4", name: "GPT-5.4" },
    { id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
  ],
  anthropic: [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    { id: "claude-fable-5-1", name: "Claude Fable 5.1" },
    { id: "claude-opus-5", name: "Claude Opus 5" },
    { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "claude-opus-4-8", name: "Claude Opus 4.8" },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
  ],
};

/** The recommended model as OpenClaw names it (`openai/gpt-6.1-sol`): llm.schema.ts `defaultModel`. */
export function recommendedModelRef(provider: CuratedProvider): string {
  return `${CURATED_OPENCLAW_PROVIDER[provider]}/${RECOMMENDED_MODEL[provider]}`;
}

/** Doctor's firewall start intent takes at most 40 models per credential (mitm-agent access.ts). */
export const MAX_MODEL_CHOICES = 40;

// OpenAI ids that are not chat models: speech, images, embeddings, moving aliases.
const OPENAI_NOT_CHAT = /(tts|transcribe|image|realtime|audio|search|embedding|moderation|whisper|dall-e|chat-latest|live)/;

/**
 * Whether a bare model id is offered on this credential. OpenAI key: GPT chat models from GPT-5 on.
 * ChatGPT subscription: only what the Codex route still serves (no Pro or Nano tiers, nothing before
 * GPT-5.5). Anthropic: Claude models. These are also the models the Codex CLI and Claude Code run.
 */
export function modelOffered(provider: CuratedProvider, id: string): boolean {
  if (provider === "anthropic") return /^claude-[a-z0-9][a-z0-9.-]*$/.test(id);
  const gpt = /^gpt-(\d+)(?:\.(\d+))?(?:-[a-z0-9.-]+)?$/.exec(id);
  if (!gpt || OPENAI_NOT_CHAT.test(id)) return false;
  if (provider === "openai") return Number(gpt[1]) >= 5;
  const version = Number(gpt[1]) + Number(gpt[2] ?? 0) / 100;
  return version >= 5.05 && !/-(pro|nano)$/.test(id);
}

/** The recommended model first when the list has it; otherwise the list as it came. */
export function withRecommendedFirst(provider: CuratedProvider, models: ModelChoice[]): ModelChoice[] {
  const at = models.findIndex((m) => m.id === RECOMMENDED_MODEL[provider]);
  return at > 0 ? [models[at], ...models.slice(0, at), ...models.slice(at + 1)] : models;
}

/**
 * The offered models from an agent's catalog (`provider/model` refs) as bare ids: recommended first,
 * then the catalog's order. Null when the catalog has nothing offered, so the caller falls back.
 */
export function modelChoicesFromCatalog(provider: CuratedProvider, catalog: readonly ModelChoice[]): ModelChoice[] | null {
  const prefix = `${CURATED_OPENCLAW_PROVIDER[provider]}/`;
  const seen = new Set<string>();
  const out: ModelChoice[] = [];
  for (const m of catalog) {
    const id = m.id.startsWith(prefix) ? m.id.slice(prefix.length) : m.id;
    if (id.includes("/") || seen.has(id) || !modelOffered(provider, id)) continue;
    seen.add(id);
    const name = m.name && m.name !== m.id ? m.name : id;
    out.push({ id, name: name.length > 150 ? id : name });
  }
  return out.length ? withRecommendedFirst(provider, out).slice(0, MAX_MODEL_CHOICES) : null;
}

/** The models offered, as bare ids: the agent's catalog when there is one, else the hand-kept list. */
export function modelChoices(provider: CuratedProvider, catalog: readonly ModelChoice[] | null | undefined): ModelChoice[] {
  return (catalog && modelChoicesFromCatalog(provider, catalog)) || [...CURATED_MODELS[provider]];
}

/**
 * The Model tab's list for one slot, as OpenClaw refs (`openai/gpt-6.1-sol`). OpenAI, ChatGPT and
 * Anthropic go through `modelChoices`; other providers show the agent's catalog as it is. The model
 * the slot holds now and the provider's default are always there, so an agent keeps its own model
 * even when the list no longer offers it.
 */
export function agentModelOptions(
  entry: { id: string; openclawProvider: string; defaultModel: string },
  catalog: readonly ModelChoice[] | undefined,
  current: string,
): ModelChoice[] {
  const list: ModelChoice[] = isCuratedProvider(entry.id)
    ? modelChoices(entry.id, catalog).map((m) => ({ id: `${entry.openclawProvider}/${m.id}`, name: m.name }))
    : (catalog ?? []).map((m) => ({ id: m.id, name: m.name }));
  for (const ref of [entry.defaultModel, current]) {
    if (!ref || !ref.startsWith(`${entry.openclawProvider}/`) || list.some((o) => o.id === ref)) continue;
    const bare = ref.slice(ref.indexOf("/") + 1);
    const known = isCuratedProvider(entry.id) ? CURATED_MODELS[entry.id].find((m) => m.id === bare) : undefined;
    list.unshift({ id: ref, name: known?.name ?? bare });
  }
  return list;
}
