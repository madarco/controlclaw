"use client";

import { RESET_PASSWORD_PAGE } from "@/lib/token-pages";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Loader2, MailCheck } from "lucide-react";
import { authClient } from "@/lib/auth.client";
import { useLinksInLog } from "@/lib/self-hosted-context";
import { LINK_IN_LOG_MESSAGE } from "@/lib/self-hosted/words";
import { AuthHead, AuthShell } from "../../components/AuthShell";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * "Forgot password?" (docs/features/sign-in.md, "Passwords"). The answer never says whether the
 * address has an account. On a self-hosted console with no email set up, the link goes to its log.
 */
export default function ForgotPasswordPage() {
  const searchParams = useSearchParams();
  const linksInLog = useLinksInLog();
  const [email, setEmail] = useState(searchParams.get("email") ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);

  useEffect(() => {
    const fromQuery = searchParams.get("email");
    if (fromQuery) setEmail(fromQuery);
  }, [searchParams]);

  async function send() {
    const trimmed = email.trim();
    if (!EMAIL_RE.test(trimmed)) {
      setError("Enter a valid email address");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const { error: failed } = await authClient.requestPasswordReset({ email: trimmed, redirectTo: RESET_PASSWORD_PAGE });
      if (failed) {
        setError(failed.status === 429 ? "Too many requests. Try again in a few minutes." : "Couldn’t send the email. Try again.");
        return;
      }
      setSentTo(trimmed);
    } catch {
      setError("Couldn’t send the email. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell testId="forgot-password-page">
      <AuthHead
        eyebrow="Sign in"
        title={
          <>
            Reset your <span className="serif">password</span>
          </>
        }
        sub="We email you a link to set a new one. Setting it signs out every device."
      />
      <div className="ob-form">
        {sentTo ? (
          <div className="ob-notice" data-testid="reset-sent">
            <MailCheck size={16} />
            <span>
              {linksInLog ? (
                <>{LINK_IN_LOG_MESSAGE} Ask whoever runs this console for it. </>
              ) : (
                <>
                  <strong>Check your email.</strong> If {sentTo} has an account, a link to set a new password is on its way. It works
                  for an hour.{" "}
                </>
              )}
              <button type="button" className="ob-textlink" onClick={() => setSentTo(null)}>
                Use another email
              </button>
            </span>
          </div>
        ) : (
          <form
            style={{ display: "flex", flexDirection: "column", gap: 18 }}
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <div className="field">
              <label className="label" htmlFor="reset-email">
                Email
              </label>
              <input
                id="reset-email"
                name="email"
                className="input"
                type="email"
                autoComplete="email"
                placeholder="you@company.com"
                data-testid="reset-email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (error) setError("");
                }}
              />
              {error ? <span className="ob-error">{error}</span> : null}
            </div>
            <button type="submit" className="btn btn-primary btn-block" disabled={busy || !email.trim()} data-testid="reset-send">
              {busy ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : null}
              {busy ? "Sending…" : "Email me a reset link"}
            </button>
            {linksInLog ? <p className="ob-fine">This console has no email set up. The link goes to the console’s log.</p> : null}
          </form>
        )}
        <p className="ob-fine">
          <a className="ob-textlink" href={`/login${email.trim() ? `?email=${encodeURIComponent(email.trim())}` : ""}`}>
            Back to sign in
          </a>
        </p>
      </div>
    </AuthShell>
  );
}
