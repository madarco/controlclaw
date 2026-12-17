/**
 * The Chatwoot support chat: what the server hands the widget, and the rules both sides share.
 *
 * Nothing here is secret. The website token ships in every page by design (it is how the widget
 * finds the inbox); the HMAC token that proves who a visitor is stays in `chatwoot.server.ts` and
 * only its output, one hash per user, reaches the browser. See `docs/features/support-chat.md`.
 */
import { TOKEN_PAGES } from "@/lib/token-pages";

/** Who the widget says the visitor is, and what support sees next to the conversation. */
export type ChatwootUser = {
  identifier: string;
  name: string;
  email: string;
  /** HMAC-SHA256 of `identifier`. Absent when `CHATWOOT_HMAC_TOKEN` is not set. */
  identifierHash?: string;
  attributes: {
    org_id: string;
    org_name: string;
    plan: string;
    agents: number;
    role: string;
  };
};

export type ChatwootConfig = {
  baseUrl: string;
  websiteToken: string;
};

/**
 * Pages that never show the bubble: the MCP sign-in and consent pages (`/oauth/*`, which also
 * covers an integration's `/oauth/callback`), the redirect to a website login an agent asked for
 * (`/logins/r/*`), and the component demos. Each is a short step in someone else's flow, or not a
 * page a customer sees. Also the two pages whose address carries a sign-in token (confirming an
 * address, setting a new password): the chat would send that address to Chatwoot.
 */
const HIDDEN_PREFIXES = ["/oauth/", "/logins/r/", "/demo/", ...TOKEN_PAGES.map((page) => `${page}/`)];

export function chatHiddenOn(pathname: string | null): boolean {
  if (!pathname) return false;
  return HIDDEN_PREFIXES.some((prefix) => pathname.startsWith(prefix) || pathname === prefix.slice(0, -1));
}

/** The cookies the SDK keeps: `cw_conversation` and `cw_user_<website token>`. */
export const CHATWOOT_COOKIE = /^cw_/;

/** Where the widget remembers whose conversation the cookies belong to. */
export const CHATWOOT_USER_KEY = "cc.chatwoot.user";

/** The part of the SDK's global we call. The SDK defines more. */
export type ChatwootApi = {
  hasLoaded?: boolean;
  setUser: (identifier: string, user: { name?: string; email?: string; identifier_hash?: string }) => void;
  setCustomAttributes: (attributes: Record<string, string | number>) => void;
  /** On the conversation, not the person: what they opened the chat about. Older widgets lack it. */
  setConversationCustomAttributes?: (attributes: Record<string, string | number>) => void;
  setColorScheme: (scheme: "light" | "dark") => void;
  toggleBubbleVisibility: (visibility: "show" | "hide") => void;
  toggle: (state?: "open" | "close") => void;
  reset: () => void;
};

declare global {
  interface Window {
    $chatwoot?: ChatwootApi;
    chatwootSettings?: Record<string, unknown>;
    chatwootSDK?: { run: (options: { websiteToken: string; baseUrl: string }) => void };
  }
}

/**
 * Called when someone signs out: ends the chat's conversation in this page, so the next person on
 * this browser does not see it. No-op when the chat is not loaded.
 */
export function resetSupportChat(): void {
  try {
    window.$chatwoot?.reset();
  } catch {
    // The SDK throwing must not stop the sign-out.
  }
}
