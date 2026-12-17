"use client";

import { Suspense, useState } from "react";
import { Bot, Check, Eye, EyeOff, Loader2 } from "lucide-react";
import { signIn, signUp } from "@/lib/auth.client";
import { AuthHead, AuthShell } from "./AuthShell";
import { HumanCheckPanel } from "./HumanCheck";
import { SocialSignInButtons, SocialSignInError, useSocialProviders } from "./SocialSignIn";
import {
  SIGNUP_REQUEST_HEADER,
  TURNSTILE_TOKEN_HEADER,
  humanCheckChallenge,
  type HumanCheckChallenge,
} from "../lib/human-check.shared";

/** What `/onboarding/request/<id>` shows. Built on the server (`onboarding/request/[id]/page.tsx`). */
export type SignupRequestView =
  | { kind: "missing" }
  | { kind: "expired" | "completed" | "done"; email: string }
  | {
      kind: "pending";
      id: string;
      /** The inbox secret, when the visitor came from the email (it stands in for Turnstile without keys). */
      secret: string | null;
      email: string;
      name: string;
      source: "agent" | "self";
      /** As the agent described itself: untrusted, shown in quotes. */
      requestedBy: string | null;
      createdAt: string;
      /** Somebody else is signed in in this browser. */
      signedInAs: string | null;
    };

function ago(iso: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes === 1) return "a minute ago";
  if (minutes < 60) return `${minutes} minutes ago`;
  return "over an hour ago";
}

export function SignupRequestPage({ view }: { view: SignupRequestView }) {
  return (
    <AuthShell testId="signup-request-page" top={<a href="/login">Sign in</a>}>
      {view.kind === "pending" ? <PendingRequest view={view} /> : <Finished view={view} />}
    </AuthShell>
  );
}

function Finished({ view }: { view: Exclude<SignupRequestView, { kind: "pending" }> }) {
  if (view.kind === "done")
    return (
      <>
        <AuthHead eyebrow="Account ready" title={<>Your account is <span className="serif">ready</span></>} />
        <div className="ob-form" data-testid="signup-request-done">
          <div className="ob-notice">
            <Check size={16} />
            <span>
              <strong>{view.email}</strong> can now use ControlClaw. If an agent asked for this account, go back to it: when it opens a
              ControlClaw page to connect, check the app’s name and press Allow.
            </span>
          </div>
          <a className="btn btn-primary btn-block" href="/onboarding">
            Set up your first agent
          </a>
        </div>
      </>
    );
  const copy =
    view.kind === "missing"
      ? { title: "This link doesn’t work", sub: "Check that you copied all of it, or ask for a new one." }
      : view.kind === "expired"
        ? { title: "This link has expired", sub: "Links work for one hour. Ask the agent for a new one, or create your account yourself." }
        : { title: "This link was already used", sub: "The account was created. Sign in to it." };
  return (
    <>
      <AuthHead eyebrow="Create account" title={copy.title} sub={copy.sub} />
      <div className="ob-form">
        <a className="btn btn-primary btn-block" href={view.kind === "completed" ? `/login?email=${encodeURIComponent(view.email)}` : "/onboarding"}>
          {view.kind === "completed" ? "Sign in" : "Create an account"}
        </a>
      </div>
    </>
  );
}

function PendingRequest({ view }: { view: Extract<SignupRequestView, { kind: "pending" }> }) {
  const providers = useSocialProviders();
  const [name, setName] = useState(view.name);
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [challenge, setChallenge] = useState<HumanCheckChallenge | null>(null);
  const here = `/onboarding/request/${view.id}${view.secret ? `?k=${view.secret}` : ""}`;
  const valid = name.trim().length > 0 && password.length >= 8;

  async function create(turnstileToken?: string) {
    if (!valid) return;
    setError("");
    setLoading(true);
    try {
      const requestHeader = view.secret ? `${view.id}.${view.secret}` : view.id;
      const { error: signUpError } = await signUp.email(
        { email: view.email, password, name: name.trim() },
        { headers: { [SIGNUP_REQUEST_HEADER]: requestHeader, ...(turnstileToken ? { [TURNSTILE_TOKEN_HEADER]: turnstileToken } : {}) } },
      );
      const needsCheck = humanCheckChallenge(signUpError);
      if (needsCheck) {
        setChallenge(needsCheck);
        if (turnstileToken) setError(needsCheck.message);
        return;
      }
      if (signUpError) return setError(signUpError.message || "Couldn’t create the account.");
      const { error: signInError } = await signIn.email({ email: view.email, password });
      if (signInError) return setError("Your account was created. Sign in to continue.");
      window.location.assign(here);
    } catch {
      setError("Couldn’t create the account. Try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <AuthHead
        eyebrow="Create account"
        title={view.source === "agent" ? <>An agent asked to create a <span className="serif">ControlClaw</span> account for you</> : <>Finish creating your <span className="serif">account</span></>}
        sub={view.source === "agent" ? "Check the details. Nothing is created until you press Create my account." : "Choose a password to finish."}
      />
      <div className="ob-form">
        {view.source === "agent" ? (
          <div className="ob-notice" data-testid="signup-request-who">
            <Bot size={16} />
            <span>
              {view.requestedBy ? (
                <>
                  It called itself <strong>“{view.requestedBy}”</strong>, which it chose itself.{" "}
                </>
              ) : null}
              Asked {ago(view.createdAt)}. If you didn’t ask an agent for this, close this page.
            </span>
          </div>
        ) : null}
        {view.signedInAs ? (
          <p className="ob-fine">
            You’re signed in as {view.signedInAs}. This creates a separate account for {view.email}.
          </p>
        ) : null}

        {/* It reads `?error=` from the URL: on a page Next prerenders (the demo), that needs a boundary. */}
        <Suspense fallback={null}>
          <SocialSignInError />
        </Suspense>
        <SocialSignInButtons callbackURL={here} newUserCallbackURL={here} errorCallbackURL={here} />
        {providers.length > 0 ? <div className="ob-divider">or choose a password</div> : null}

        <form
          id="signup-request-form"
          style={{ display: "flex", flexDirection: "column", gap: 18 }}
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <div className="field">
            <label className="label" htmlFor="signup-request-email">
              Email
            </label>
            <input id="signup-request-email" className="input" type="email" value={view.email} readOnly disabled />
          </div>
          <div className="field">
            <label className="label" htmlFor="signup-request-name">
              Full name
            </label>
            <input id="signup-request-name" name="name" className="input" value={name} autoComplete="name" onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label className="label" htmlFor="signup-request-password">
              Password
            </label>
            <div className="ob-input-affix">
              <input
                id="signup-request-password"
                name="password"
                className="input"
                type={showPw ? "text" : "password"}
                autoComplete="new-password"
                placeholder="At least 8 characters"
                data-testid="signup-request-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={{ paddingRight: 42 }}
              />
              <button type="button" className="affix-btn" onClick={() => setShowPw((s) => !s)} aria-label={showPw ? "Hide password" : "Show password"}>
                {showPw ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>
          {challenge ? (
            <HumanCheckPanel challenge={challenge} busy={loading} onToken={(token) => void create(token)} />
          ) : null}
          {error ? <p className="ob-error">{error}</p> : null}
          {challenge ? null : (
            <button type="submit" className="btn btn-primary btn-block" disabled={!valid || loading} data-testid="signup-request-submit">
              {loading ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : null}
              {loading ? "Creating…" : "Create my account"}
            </button>
          )}
        </form>
      </div>
    </>
  );
}
