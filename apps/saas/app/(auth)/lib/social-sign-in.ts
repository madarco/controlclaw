"use client";

import { authClient } from "@/lib/auth.client";
import { safeRelativePath } from "@/lib/auth.two-factor.shared";
import type { SocialProviderId } from "@/lib/social-providers.shared";

/**
 * Starting a Google or GitHub sign-in, shared by the buttons (`SocialSignInButtons`) and the WebMCP
 * tool, so both send people to the same places.
 *
 * Where to return after a second factor is kept in sessionStorage under its own key. better-auth's
 * callback brings the browser back without a `callbackURL` in the query, so the challenge page has
 * nothing else to read. It is per tab, it expires with the challenge, and the challenge page clears
 * it, so a later sign-in never picks up an old value. The `returnUrl` key in localStorage, which the
 * password form uses, is left alone for the same reason.
 */

const KEY = "socialSignInReturnUrl";
// The same lifetime as a pending challenge (`TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS`).
const MAX_AGE_MS = 10 * 60 * 1000;

function rememberReturnUrl(url: string) {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify({ url, at: Date.now() }));
  } catch {
    // Storage blocked: the challenge page then falls back to the console.
  }
}

function forgetReturnUrl() {
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}

/** Read and clear the URL a Google or GitHub sign-in started from, if it is recent. */
export function takeSocialReturnUrl(): string | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    window.sessionStorage.removeItem(KEY);
    if (!raw) return null;
    const { url, at } = JSON.parse(raw) as { url?: unknown; at?: unknown };
    if (typeof at !== "number" || Date.now() - at > MAX_AGE_MS) return null;
    return typeof url === "string" ? safeRelativePath(url) : null;
  } catch {
    return null;
  }
}

/**
 * Where a sign-in started on the current page should go: the page's own `returnUrl` when it has one
 * (an invitation, the MCP sign-in), otherwise the console for an existing account and onboarding for
 * a new one. Errors come back to the current page, with its query kept.
 */
export function socialTargetsForCurrentPage(): { callbackURL: string; newUserCallbackURL: string; errorCallbackURL: string } {
  const params = new URLSearchParams(window.location.search);
  const back = safeRelativePath(params.get("returnUrl"));
  for (const key of ["error", "error_description", "provider"]) params.delete(key);
  const query = params.toString();
  return {
    callbackURL: back ?? "/dashboard",
    newUserCallbackURL: back ?? "/onboarding",
    errorCallbackURL: `${window.location.pathname}${query ? `?${query}` : ""}`,
  };
}

/**
 * Send the browser to Google or GitHub. Resolves with an error message when the sign-in could not
 * start; on success the browser is already leaving.
 */
export async function startSocialSignIn(
  provider: SocialProviderId,
  targets: { callbackURL: string; newUserCallbackURL?: string; errorCallbackURL: string },
  signal?: AbortSignal,
): Promise<string | null> {
  const errorURL = new URL(targets.errorCallbackURL, window.location.origin);
  errorURL.searchParams.set("provider", provider);
  rememberReturnUrl(targets.callbackURL);
  try {
    const { error } = await authClient.signIn.social(
      {
        provider,
        callbackURL: targets.callbackURL,
        newUserCallbackURL: targets.newUserCallbackURL,
        errorCallbackURL: errorURL.pathname + errorURL.search,
      },
      { signal },
    );
    if (!error) return null;
    forgetReturnUrl();
    return error.message || "Couldn’t start that sign-in.";
  } catch {
    forgetReturnUrl();
    return "Couldn’t start that sign-in.";
  }
}
