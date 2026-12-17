"use client";

import { createContext, useContext, useState } from "react";
import { useSearchParams } from "next/navigation";
import { AlertCircle, Loader2 } from "lucide-react";
import { SOCIAL_PROVIDER_LABELS, socialSignInErrorMessage, type SocialProviderId } from "@/lib/social-providers.shared";
import { startSocialSignIn } from "../lib/social-sign-in";

/**
 * The Google and GitHub buttons. Which providers are on is decided on the server from the env vars
 * (`lib/social-providers.ts`) and handed down by `app/(auth)/layout.tsx`, so a button never shows
 * for a provider better-auth does not know.
 */

const SocialProvidersContext = createContext<{ providers: SocialProviderId[]; support: string | null }>({ providers: [], support: null });

/** `support`: the address a refused person is told to write to (`lib/support-address.ts`), or null to leave it out. */
export function SocialProvidersProvider({ providers, support = null, children }: { providers: SocialProviderId[]; support?: string | null; children: React.ReactNode }) {
  return <SocialProvidersContext.Provider value={{ providers, support }}>{children}</SocialProvidersContext.Provider>;
}

export function useSocialProviders(): SocialProviderId[] {
  return useContext(SocialProvidersContext).providers;
}

const ICONS: Record<SocialProviderId, React.ReactNode> = {
  google: (
    <svg width="17" height="17" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#4285F4" d="M45 24c0-1.6-.1-2.7-.4-3.9H24v7.1h12c-.2 1.8-1.5 4.6-4.4 6.4l-.04.3 6.4 5 .4.04C42.7 41.4 45 36 45 24z" />
      <path fill="#34A853" d="M24 46c5.8 0 10.7-1.9 14.2-5.2l-6.8-5.3c-1.8 1.3-4.3 2.2-7.4 2.2-5.6 0-10.4-3.8-12.1-9l-.3.02-6.6 5.1-.1.3C8.1 41.1 15.5 46 24 46z" />
      <path fill="#FBBC05" d="M11.9 28.7c-.4-1.3-.7-2.6-.7-4s.3-2.8.7-4l-.01-.3-6.7-5.2-.2.1C3.6 18.6 3 21.2 3 24s.6 5.4 1.7 7.7l7.2-3z" />
      <path fill="#EA4335" d="M24 10.7c4 0 6.6 1.7 8.1 3.1l5.9-5.8C34.6 4.7 29.8 3 24 3 15.5 3 8.1 7.9 4.7 16.3l7.2 5.6c1.7-5.2 6.5-11.2 12.1-11.2z" />
    </svg>
  ),
  github: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .5C5.7.5.5 5.7.5 12c0 5.1 3.3 9.4 7.9 10.9.6.1.8-.2.8-.5v-2c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.7 1.3 3.4 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.8 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.6 1.6.2 2.8.1 3.1.8.8 1.2 1.8 1.2 3.1 0 4.5-2.7 5.5-5.3 5.8.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.5A11.5 11.5 0 0 0 23.5 12C23.5 5.7 18.3.5 12 .5z" />
    </svg>
  ),
};

/**
 * One button per provider that is on, and nothing at all when none is (the caller hides its divider
 * with `useSocialProviders().length`).
 *
 * - `callbackURL`: where an existing account lands.
 * - `newUserCallbackURL`: where a brand-new account lands (onboarding, like an email sign-up).
 * - `errorCallbackURL`: the page that explains a failure; `provider=<id>` is added so it can name
 *   the provider, and better-auth adds `error=<code>`. `SocialSignInError` shows it.
 */
export function SocialSignInButtons({
  callbackURL,
  newUserCallbackURL,
  errorCallbackURL,
}: {
  callbackURL: string;
  newUserCallbackURL?: string;
  errorCallbackURL: string;
}) {
  const providers = useSocialProviders();
  const [pending, setPending] = useState<SocialProviderId | null>(null);
  const [error, setError] = useState("");

  if (providers.length === 0) return null;

  async function go(provider: SocialProviderId) {
    setError("");
    setPending(provider);
    const failed = await startSocialSignIn(provider, { callbackURL, newUserCallbackURL, errorCallbackURL });
    // On success the browser is already on its way to the provider; stay in the pending state.
    if (failed) {
      setError(`Couldn’t reach ${SOCIAL_PROVIDER_LABELS[provider]}. Try again.`);
      setPending(null);
    }
  }

  return (
    <>
      <div className="ob-sso-grid" style={providers.length === 1 ? { gridTemplateColumns: "1fr" } : undefined}>
        {providers.map((provider) => (
          <button
            key={provider}
            type="button"
            className="ob-sso"
            disabled={pending !== null}
            onClick={() => void go(provider)}
            data-testid={`social-signin-${provider}`}
          >
            {pending === provider ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : ICONS[provider]}
            Continue with {SOCIAL_PROVIDER_LABELS[provider]}
          </button>
        ))}
      </div>
      {error ? (
        <p className="ob-error" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

/** The sentence for a failed Google or GitHub sign-in that came back with `?error=` on this page. */
export function SocialSignInError() {
  const searchParams = useSearchParams();
  const { support } = useContext(SocialProvidersContext);
  const message = socialSignInErrorMessage(searchParams.get("error"), searchParams.get("provider"), support);
  if (!message) return null;
  return (
    <div className="ob-notice error" role="alert" data-testid="social-signin-error">
      <AlertCircle size={16} />
      <span>{message}</span>
    </div>
  );
}
