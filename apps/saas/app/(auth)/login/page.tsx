"use client";

import { useAuthWebMcp } from "@/app/(auth)/lib/use-auth-webmcp";

import { signIn } from "@/lib/auth.client";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, Fingerprint, Loader2, MailCheck } from "lucide-react";
import { safeRelativePath } from "@/lib/auth.two-factor.shared";
import { AuthHead, AuthShell } from "../components/AuthShell";
import { SocialSignInButtons, SocialSignInError, useSocialProviders } from "../components/SocialSignIn";
import { HumanCheckPanel } from "../components/HumanCheck";
import { TURNSTILE_TOKEN_HEADER, humanCheckChallenge, type HumanCheckChallenge } from "../lib/human-check.shared";
import { useLinksInLog, useSelfHosted } from "@/lib/self-hosted-context";
import { LINK_IN_LOG_MESSAGE } from "@/lib/self-hosted/words";

type Mode = "link" | "password";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The sign-in page for people who already have an account. New accounts start at /onboarding (the
 * "Create an account" link); a Google or GitHub sign-in for a new email also lands there.
 *
 * `returnUrl` (or a `returnUrl` left in localStorage by an earlier page) is where to go afterwards:
 * an invitation, the MCP sign-in (`/oauth/login?…`), or the console. `email` prefills the address and
 * `from=invitation` changes the heading. `error` and `provider` come back from a failed Google or
 * GitHub sign-in.
 */
export default function SignIn() {
  useAuthWebMcp();
  const searchParams = useSearchParams();
  const returnUrlParam = searchParams.get("returnUrl");
  const emailParam = searchParams.get("email");
  const isFromInvitation = searchParams.get("from") === "invitation";
  const providers = useSocialProviders();
  // A self-hosted console: sign-up is by invitation only, and with no email set up a sign-in link
  // goes to the console's log (docs/features/self-hosted.md).
  const selfHosted = useSelfHosted();
  const linksInLog = useLinksInLog();

  const [mode, setMode] = useState<Mode>("link");
  const [email, setEmail] = useState(emailParam ?? "");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [emailError, setEmailError] = useState("");
  const [lastUsedEmail, setLastUsedEmail] = useState<string | null>(null);
  // /login is the RETURNING-user entry point, so the post-auth default is the console.
  const [returnUrl, setReturnUrl] = useState("/dashboard");
  // Whether somebody asked to come back somewhere; when not, a new Google/GitHub account goes to
  // onboarding instead of the console.
  const [hasReturnUrl, setHasReturnUrl] = useState(false);

  const [linkLoading, setLinkLoading] = useState(false);
  const [linkSentTo, setLinkSentTo] = useState<string | null>(null);
  const [linkError, setLinkError] = useState("");
  const [humanCheck, setHumanCheck] = useState<HumanCheckChallenge | null>(null);
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [passkeyError, setPasskeyError] = useState("");

  // Only a same-origin relative path, from the one shared check (lib/auth.two-factor.shared.ts).
  // It also refuses control characters, which a prefix test lets through: a browser strips a tab
  // out of "/\t//evil.com" while parsing it, so the value passes as relative and then navigates
  // off-site.
  const sanitizeUrl = (url: string | null): string => safeRelativePath(url, "/dashboard") ?? "/dashboard";

  useEffect(() => {
    const storedReturnUrl = localStorage.getItem("returnUrl");
    if (storedReturnUrl || returnUrlParam) {
      localStorage.removeItem("returnUrl");
      setReturnUrl(sanitizeUrl(storedReturnUrl || returnUrlParam));
      setHasReturnUrl(true);
    }
  }, [returnUrlParam]);

  useEffect(() => {
    const storedEmail = localStorage.getItem("lastUsedEmail");
    if (storedEmail) setLastUsedEmail(storedEmail);
  }, []);

  /**
   * Whatever the browser typed before React took over: a password manager's autofill, or a fast
   * test, fills the fields before hydration, and React does not report those values as changes.
   * Without this the button stays disabled with an address plainly in the field.
   */
  const formRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const typed = (name: string) => formRef.current?.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value ?? "";
    const typedEmail = typed("email");
    if (typedEmail) setEmail((current) => current || typedEmail);
    const typedPassword = typed("password");
    if (typedPassword) setPassword((current) => current || typedPassword);
  }, [mode]);

  // useSearchParams() can resolve after mount, so the initial state alone is not enough.
  useEffect(() => {
    if (emailParam) setEmail(emailParam);
  }, [emailParam]);

  /** Back to this page with the same `returnUrl`, `email` and `from`, minus the last error. */
  const errorCallbackURL = (() => {
    const params = new URLSearchParams(searchParams.toString());
    for (const key of ["error", "error_description", "provider"]) params.delete(key);
    const query = params.toString();
    return `/login${query ? `?${query}` : ""}`;
  })();

  function checkEmail(): string | null {
    const trimmed = email.trim();
    if (!trimmed) {
      setEmailError("Enter your email address");
      return null;
    }
    if (!EMAIL_RE.test(trimmed)) {
      setEmailError("Please enter a valid email address");
      return null;
    }
    setEmailError("");
    return trimmed;
  }

  async function sendLink(turnstileToken?: string) {
    const trimmed = checkEmail();
    if (!trimmed) return;
    setLinkError("");
    setLinkLoading(true);
    try {
      const { error } = await signIn.magicLink(
        { email: trimmed, callbackURL: sanitizeUrl(returnUrl) },
        turnstileToken ? { headers: { [TURNSTILE_TOKEN_HEADER]: turnstileToken } } : undefined,
      );
      // A link for a new address creates an account, so it goes through the sign-up check
      // (docs/features/sign-up.md): a flagged browser confirms it is a person first.
      const challenge = humanCheckChallenge(error);
      if (challenge) {
        setHumanCheck(challenge);
        if (turnstileToken) setLinkError(challenge.message);
        return;
      }
      setHumanCheck(null);
      if (error) {
        setLinkError(error.message || "Couldn’t send the link. Try again.");
        return;
      }
      setLinkSentTo(trimmed);
      localStorage.setItem("lastUsedEmail", trimmed);
    } catch (error) {
      console.error("Magic link error:", error);
      setLinkError("Couldn’t send the link. Try again.");
    } finally {
      setLinkLoading(false);
    }
  }

  async function signInWithPassword() {
    const trimmed = checkEmail();
    if (!trimmed) return;
    if (password.length < 8) {
      setPasswordError("Your password has at least 8 characters.");
      return;
    }
    setPasswordError("");
    setPasswordLoading(true);
    try {
      // Where to come back to after a second factor, if one is asked for. The client plugin's
      // `onTwoFactorRedirect` reads it (lib/auth.client.ts); this page cleared it on mount.
      localStorage.setItem("returnUrl", sanitizeUrl(returnUrl));
      const { data, error } = await signIn.email({ email: trimmed, password, callbackURL: sanitizeUrl(returnUrl) });
      if (error) {
        setPasswordError(error.message || "Email or password is incorrect. Check both and try again.");
        return;
      }
      /**
       * A correct password is not a session when the account has two-factor on: better-auth
       * answers `twoFactorRedirect` instead, and the client plugin is already navigating to the
       * challenge page. Returning here is what stops the line below racing it to /dashboard —
       * which lands on a page with no session and bounces straight back to /login.
       */
      if ((data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) return;
      localStorage.removeItem("returnUrl");
      localStorage.setItem("lastUsedEmail", trimmed);
      window.location.href = sanitizeUrl(returnUrl);
    } catch (error) {
      console.error("Password auth error:", error);
      setPasswordError("Couldn’t sign you in. Try again.");
    } finally {
      setPasswordLoading(false);
    }
  }

  /**
   * Sign in with a passkey alone. The authenticator checks the person before it releases anything,
   * so this is both factors at once and lands straight on the console with no code asked for.
   */
  async function signInWithPasskey() {
    setPasskeyError("");
    setPasskeyLoading(true);
    try {
      const result = await signIn.passkey();
      if (result?.error) throw new Error(result.error.message || "That passkey didn’t work");
      localStorage.removeItem("returnUrl");
      window.location.href = sanitizeUrl(returnUrl);
    } catch (error) {
      // Dismissing the browser's own prompt is a cancel, not a failure worth shouting about.
      const message = error instanceof Error ? error.message : "That passkey didn’t work";
      if (!/abort|cancel|NotAllowed/i.test(message)) setPasskeyError(message);
    } finally {
      setPasskeyLoading(false);
    }
  }

  function switchMode(next: Mode) {
    setMode(next);
    setPasswordError("");
    setLinkError("");
  }

  const emailField = (testId: string, onEnter: () => void) => (
    <div className="field">
      <label className="label" htmlFor={testId}>
        Email
      </label>
      <input
        id={testId}
        name="email"
        className="input"
        type="email"
        autoComplete="email"
        placeholder="you@company.com"
        data-testid={testId}
        value={email}
        aria-invalid={emailError ? true : undefined}
        style={emailError ? { borderColor: "var(--error-fg)" } : undefined}
        onChange={(e) => {
          setEmail(e.target.value);
          if (emailError) setEmailError("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onEnter();
          }
        }}
      />
      {emailError ? <span className="ob-error">{emailError}</span> : null}
      {lastUsedEmail && email !== lastUsedEmail ? (
        <span className="field-hint">
          Last used:{" "}
          <button
            type="button"
            className="ob-textlink"
            onClick={() => {
              setEmail(lastUsedEmail);
              setEmailError("");
            }}
          >
            {lastUsedEmail}
          </button>
        </span>
      ) : null}
    </div>
  );

  return (
    <AuthShell
      testId="login-page"
      top={
        selfHosted ? null : (
          <>
            <span className="ob-hide-sm">New to ControlClaw? </span>
            <a href="/onboarding">Create an account</a>
          </>
        )
      }
    >
      <AuthHead
        eyebrow={isFromInvitation ? "Invitation" : "Sign in"}
        title={
          isFromInvitation ? (
            <>
              Join your <span className="serif">team</span>
            </>
          ) : (
            <>
              Welcome back to <span className="serif">ControlClaw</span>
            </>
          )
        }
        sub={
          isFromInvitation
            ? selfHosted
              ? "Sign in to accept the invitation. New here? Open the invitation link again and create your account there."
              : "Sign in, or use a sign-in link to create your account. Then you can accept the invitation."
            : "Sign in to your console."
        }
      />

      <div className="ob-form" ref={formRef}>
        <SocialSignInError />

        <SocialSignInButtons
          callbackURL={sanitizeUrl(returnUrl)}
          newUserCallbackURL={hasReturnUrl ? sanitizeUrl(returnUrl) : "/onboarding"}
          errorCallbackURL={errorCallbackURL}
        />
        {providers.length > 0 ? <div className="ob-divider">or use your email</div> : null}

        <div className="ob-tabs" role="tablist" aria-label="How to sign in">
          <button type="button" role="tab" aria-selected={mode === "link"} onClick={() => switchMode("link")} data-testid="login-mode-link">
            Email me a link
          </button>
          <button type="button" role="tab" aria-selected={mode === "password"} onClick={() => switchMode("password")} data-testid="login-mode-password">
            Use a password
          </button>
        </div>

        {mode === "link" ? (
          linkSentTo ? (
            <div className="ob-notice" data-testid="magiclink-sent">
              <MailCheck size={16} />
              <span>
                {linksInLog ? (
                  <>
                    {LINK_IN_LOG_MESSAGE} Ask whoever runs this console for it, or sign in with your password.{" "}
                  </>
                ) : (
                  <>
                    <strong>Check your email.</strong> We sent a sign-in link to {linkSentTo}. Open it on this device.{" "}
                  </>
                )}
                <button type="button" className="ob-textlink" onClick={() => setLinkSentTo(null)}>
                  Use another email
                </button>
              </span>
            </div>
          ) : (
            <>
              {emailField("magiclink-email", () => {
                if (!linkLoading) void sendLink();
              })}
              {humanCheck ? (
                <HumanCheckPanel challenge={humanCheck} busy={linkLoading} onToken={(token) => void sendLink(token)} />
              ) : null}
              {linkError ? <p className="ob-error">{linkError}</p> : null}
              <button type="button" className="btn btn-primary btn-block" disabled={linkLoading || !email.trim()} onClick={() => void sendLink()}>
                {linkLoading ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : null}
                {linkLoading ? "Sending…" : "Email me a sign-in link"}
              </button>
              <p className="ob-fine">No password needed. The link works once and expires after a few minutes.</p>
            </>
          )
        ) : (
          <form
            id="password-form"
            style={{ display: "flex", flexDirection: "column", gap: 18 }}
            onSubmit={(e) => {
              e.preventDefault();
              void signInWithPassword();
            }}
          >
            {emailField("password-email", () => void signInWithPassword())}
            <div className="field">
              <label className="label" htmlFor="password-password">
                Password
              </label>
              <div className="ob-input-affix">
                <input
                  id="password-password"
                  name="password"
                  className="input"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="Your password"
                  data-testid="password-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  style={{ paddingRight: 42 }}
                />
                <button
                  type="button"
                  className="affix-btn"
                  onClick={() => setShowPassword((s) => !s)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                >
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
              <span className="field-hint">
                <a
                  className="ob-textlink"
                  href={`/login/forgot-password${email.trim() ? `?email=${encodeURIComponent(email.trim())}` : ""}`}
                  data-testid="forgot-password"
                >
                  Forgot password?
                </a>{" "}
                Or{" "}
                <button type="button" className="ob-textlink" onClick={() => switchMode("link")}>
                  get a sign-in link instead
                </button>
              </span>
            </div>
            {passwordError ? <p className="ob-error">{passwordError}</p> : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={passwordLoading} data-testid="password-submit">
              {passwordLoading ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : null}
              {passwordLoading ? "Signing in…" : "Sign in"}
            </button>
          </form>
        )}

        {/*
          A passkey replaces both steps, so it has to be reachable *before* the first one —
          otherwise somebody who set one up would still have to produce a password or wait for an
          email to get to the screen that offers it. No email needed: the browser knows which
          passkeys it holds for this site.
        */}
        <button
          type="button"
          className="btn btn-quiet btn-block"
          onClick={() => void signInWithPasskey()}
          disabled={passkeyLoading}
          data-testid="passkey-signin"
        >
          <Fingerprint size={16} />
          {passkeyLoading ? "Waiting for your device…" : "Sign in with a passkey"}
        </button>
        {passkeyError ? (
          <p className="ob-error" data-testid="passkey-error">
            {passkeyError}
          </p>
        ) : null}
      </div>
    </AuthShell>
  );
}
