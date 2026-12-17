/**
 * What `/oauth/callback` does after it has handed the code to the firewall.
 *
 * The page used to stop there, on a spinner that never ended: the firewall finishes the exchange a
 * few seconds later and nothing told the page. It now follows the change it started and moves on
 * when the change does. Client-safe: no server import.
 */

/** Which of the two OAuth flows the `state` belonged to. */
export type OauthCallbackKind = "google" | "connector" | "mcp";

export type OauthCallbackPhase = "waiting" | "done" | "code" | "failed" | "timeout";

/** How long to follow the change before saying it is still going and pointing at Integrations. */
export const OAUTH_CALLBACK_TIMEOUT_MS = 90_000;
export const OAUTH_CALLBACK_POLL_MS = 2_000;

/** The BroadcastChannel the callback tab announces on, so a console tab can re-read at once. */
export const OAUTH_CALLBACK_CHANNEL = "controlclaw-oauth-callback";

/**
 * Where a change status leaves the person. `awaiting_authorization` and `queued` are the firewall
 * still working on the code; `awaiting_code` means it is done and wants a confirmation code, which is
 * typed on the console page, not here.
 */
export function oauthCallbackPhase(status: string, elapsedMs: number): OauthCallbackPhase {
  if (status === "applied") return "done";
  if (status === "awaiting_code") return "code";
  if (status === "failed" || status === "expired" || status === "cancelled") return "failed";
  return elapsedMs >= OAUTH_CALLBACK_TIMEOUT_MS ? "timeout" : "waiting";
}

/** The console page that owns this flow: the Google page, or Integrations for an app. */
export function oauthCallbackDestination(kind: OauthCallbackKind): string {
  return kind === "google" ? "/dashboard/integrations/google" : kind === "mcp" ? "/dashboard/integrations?source=mcp" : "/dashboard/integrations";
}
