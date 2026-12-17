import { z } from "zod";
import type { WebSearchChangeKind, WebSearchChangeStatus, WebSearchCredentialState, WebSearchProvider } from "@/lib/db/schema/web-search";

/**
 * Web search providers: the catalog the console shows and the shapes the RPC takes. Everything
 * provider-specific the firewall and the agent boxes need (which host to swap the key on, which
 * header it rides in, the OpenClaw plugin id and the config it wants) is data here and travels with
 * the command, exactly as it does for model providers (`app/(llm)/lib/llm.schema.ts`).
 */

export const webSearchProviderSchema = z.enum(["tavily", "brave"]);

export type WebSearchCatalogEntry = {
  id: WebSearchProvider;
  name: string;
  blurb: string;
  /**
   * OpenClaw's plugin id — the key under `plugins.entries` AND the value of
   * `tools.web.search.provider`. The two are the same string for both providers we offer.
   */
  pluginId: string;
  /** The npm package the Ansible role installs, pinned there. Only used in the box's error message. */
  pluginPackage: string;
  /** `plugins.entries.<pluginId>.config.webSearch.baseUrl`, pinned so the swap host is deterministic. */
  baseUrl: string;
  /** Extra provider-specific `webSearch` config the box writes next to the key. */
  extraConfig?: Record<string, string>;
  /** Where the proxy swaps the placeholder for the real key. */
  swap: { matchDomain: string; locations: string[] };
  keyUrl: string;
  keyHelp: string;
  keyPattern: RegExp;
  /** What a real key looks like, for the input's placeholder text. */
  keyExample: string;
  /** Placeholder shape, close enough to the real thing that a provider's own validation accepts it. */
  placeholderPrefix: string;
};

/**
 * Both plugins are separate npm packages (`openclaw plugins install @openclaw/<id>-plugin`), not
 * bundled with OpenClaw, so a box only takes one of these once the Ansible role has installed it.
 * The box says so rather than guessing (see rust/bins/vm-agent/src/platform/search.rs).
 *
 * `locations` was read off the plugins themselves, not assumed: Tavily POSTs to
 * `api.tavily.com/search` with `Authorization: Bearer <key>`, Brave GETs
 * `api.search.brave.com/res/v1/web/search` with `X-Subscription-Token: <key>`.
 */
export const WEB_SEARCH_CATALOG: ReadonlyArray<WebSearchCatalogEntry> = [
  {
    id: "tavily",
    name: "Tavily",
    blurb: "Search built for agents: short, ranked extracts instead of a page of links. Billed per search to your Tavily account.",
    pluginId: "tavily",
    pluginPackage: "@openclaw/tavily-plugin",
    baseUrl: "https://api.tavily.com",
    swap: { matchDomain: "api.tavily.com", locations: ["header:authorization"] },
    keyUrl: "https://app.tavily.com/home",
    keyHelp: "Create a key at app.tavily.com → API keys. It starts with tvly-.",
    keyPattern: /^tvly-[A-Za-z0-9_-]{8,}$/,
    keyExample: "tvly-…",
    placeholderPrefix: "tvly-cc-",
  },
  {
    id: "brave",
    name: "Brave Search",
    blurb: "Brave’s own web index: titles, links and snippets, with a free tier. Billed per query to your Brave Search API account.",
    pluginId: "brave",
    pluginPackage: "@openclaw/brave-plugin",
    baseUrl: "https://api.search.brave.com",
    extraConfig: { mode: "web" },
    swap: { matchDomain: "api.search.brave.com", locations: ["header:x-subscription-token"] },
    keyUrl: "https://brave.com/search/api/",
    keyHelp: "Create a Search plan key at brave.com/search/api. It starts with BSA.",
    keyPattern: /^BSA[A-Za-z0-9_-]{8,}$/,
    keyExample: "BSA…",
    placeholderPrefix: "BSAcc",
  },
];

export function webSearchEntry(provider: WebSearchProvider): WebSearchCatalogEntry {
  const e = WEB_SEARCH_CATALOG.find((c) => c.id === provider);
  if (!e) throw new Error(`unknown web search provider ${provider}`);
  return e;
}

/**
 * What an agent box goes back to when the organization's key is removed: the key-free provider the
 * Ansible role sets on every box (T-21). A box whose `parallel` plugin is missing refuses that
 * value, and the box then unsets `tools.web.search.provider` altogether rather than failing — see
 * rust/bins/vm-agent/src/platform/search.rs.
 */
export const DEFAULT_SEARCH_PROVIDER = "parallel-free";

/** A queued change the firewall never picked up within this window is shown as stuck. */
export const WEB_SEARCH_CHANGE_STUCK_MS = 2 * 60_000;

// ---- inputs ----

export const addWebSearchKeySchema = z.object({
  provider: webSearchProviderSchema,
  secret: z.string().trim().min(8).max(4096),
  /** Replace the key that is already set up instead of adding one. */
  replace: z.boolean().default(false),
});
export type AddWebSearchKeyInput = z.infer<typeof addWebSearchKeySchema>;

export const confirmWebSearchChangeSchema = z.object({
  changeId: z.string().min(1),
  code: z
    .string()
    .trim()
    .transform((s) => s.replace(/\s+/g, ""))
    .pipe(z.string().regex(/^\d{6}$/, "The code is 6 digits")),
});

export const webSearchChangeIdSchema = z.object({ changeId: z.string().min(1) });

// ---- views ----

/** One provider as the card offers it. */
export type WebSearchProviderOption = { provider: WebSearchProvider; name: string; blurb: string; keyUrl: string; keyHelp: string; keyExample: string };

export type WebSearchCredentialView = {
  id: string;
  provider: WebSearchProvider;
  hint: string | null;
  state: WebSearchCredentialState;
  lastError: string | null;
  updatedAt: string;
};

export type WebSearchChangeView = {
  id: string;
  credentialId: string | null;
  provider: WebSearchProvider;
  kind: WebSearchChangeKind;
  summary: string;
  status: WebSearchChangeStatus;
  tofu: boolean;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  createdAt: string;
  stuck: boolean;
};

export type WebSearchView = {
  canManage: boolean;
  firewall: { state: "none" | "starting" | "active" | "inactive"; reachable: boolean };
  providers: WebSearchProviderOption[];
  /** The org's one key, or null when it is on the default provider. */
  credential: WebSearchCredentialView | null;
  /** What the default provider is called, for the card's "otherwise" line. */
  defaultProvider: string;
  /** Every agent of the org and what it last reported for web search. */
  agents: Array<{ vmId: string; name: string; displayName: string | null; status: string; provider: string | null; state: "active" | "failed" | null; lastError: string | null }>;
  pending: WebSearchChangeView | null;
  recent: WebSearchChangeView[];
};

/** Provisional summary until the firewall's own arrives (rust/bins/mitm-agent/src/core/search.rs `summarize`). */
export function summarizeWebSearchChange(kind: WebSearchChangeKind, provider: WebSearchProvider, hint: string | null): string {
  const name = webSearchEntry(provider).name;
  switch (kind) {
    case "add":
      return `Add ${name} web search key (${hint ?? "key"})`;
    case "replace":
      return `Replace the ${name} web search key (${hint ?? "new key"})`;
    case "remove":
      return `Stop using ${name} for web search`;
  }
}
