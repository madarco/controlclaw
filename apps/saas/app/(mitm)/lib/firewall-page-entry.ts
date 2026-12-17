/**
 * The addresses that open one of the firewall's own pages from outside the console: the sidebar
 * on every firewall page links them (rust/bins/mitm-agent/src/core/fw_shell.rs, and
 * apps/saas/docs/features/agent-pages.md, "The firewall's pages").
 *
 *   GET /dashboard/firewall/logs/open   the firewall's Logs page
 *   GET /logins/open                    the firewall's Website logins page
 *   GET /dashboard/firewall/content-rules/open   the firewall's Content rules page (what was stopped)
 *   GET /dashboard/doctor/firewall      Doctor (`doctor-firewall-entry.ts`, which also picks an agent)
 *
 * A firewall page cannot send the browser to another one by itself: each has its own short grant,
 * bought with an open intent only the console can sign. So the link comes here, the console signs
 * the intent for the signed-in person, and the browser goes back to the firewall, which still
 * checks that this browser is enrolled. When the intent cannot be signed (a member, the firewall
 * down or too old), the browser lands on the console page that has the same button and says why.
 *
 * A GET that signs a 60-second intent is safe to follow from anywhere: the intent only opens the
 * person's own firewall page, in a browser that firewall already enrolled.
 *
 * Pure apart from `deps`, so it can be tested without a database.
 */
import { ORPCError } from "@orpc/server";

export const FIREWALL_LOGS_ENTRY = "/dashboard/firewall/logs/open";
export const LOGINS_ENTRY = "/logins/open";
export const CONTENT_RULES_ENTRY = "/dashboard/firewall/content-rules/open";

export interface FirewallPageEntryDeps<S> {
  /** This route's own path, to come back to after signing in. */
  entry: string;
  /** The console page with the same button, shown when the firewall's page cannot be opened. */
  fallback: string;
  /** The signed-in person and their active organization, or null when there is no usable session. */
  session: () => Promise<S | null>;
  /** The firewall page's URL, carrying the signed intent. Throws when it cannot be opened. */
  open: (session: S) => Promise<{ url: string }>;
  /** Where an unexpected failure is reported; `console.error` by default. */
  log?: (error: Error) => void;
}

/**
 * Where the entry sends the browser.
 *
 * An `ORPCError` from `open` is a refusal with a reason (a member, the firewall down or too old):
 * the fallback page says it, so nothing is logged. Anything else is a fault of ours. The person
 * still lands on the fallback, and the fault is reported with a generic message and its cause.
 */
export async function firewallPageEntry<S>(deps: FirewallPageEntryDeps<S>): Promise<string> {
  const log = deps.log ?? ((error: Error) => console.error(error));
  let session: S | null;
  try {
    session = await deps.session();
  } catch (error) {
    log(new Error(`Failed to read the session for ${deps.entry}`, { cause: error }));
    session = null;
  }
  if (!session) return `/login?returnUrl=${encodeURIComponent(deps.entry)}`;
  try {
    return (await deps.open(session)).url;
  } catch (error) {
    if (!(error instanceof ORPCError)) log(new Error(`Failed to open the firewall page for ${deps.entry}`, { cause: error }));
    return deps.fallback;
  }
}

/**
 * `getSession()` for an entry route: null when nobody is signed in (`AuthError`), and any other
 * failure is thrown on, so `firewallPageEntry` reports it.
 */
export async function entrySession<S>(read: () => Promise<S>, isSignedOut: (error: unknown) => boolean): Promise<S | null> {
  try {
    return await read();
  } catch (error) {
    if (isSignedOut(error)) return null;
    throw error;
  }
}

/** The redirect itself. The firewall's URL carries the intent in its fragment; no Referer is needed on the way. */
export function entryRedirect(location: string): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
