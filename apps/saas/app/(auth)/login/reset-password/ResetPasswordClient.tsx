"use client";

import { useEffect, useState } from "react";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import { authClient } from "@/lib/auth.client";
import type { UnconfirmedAccountReport } from "@/lib/auth.unconfirmed-account.shared";
import { AuthHead, AuthShell } from "../../components/AuthShell";
import { WaysInList } from "../../components/WaysInList";

/** `/login/reset-password`: see `page.tsx`. `token` is null when the link no longer works. */
export function ResetPasswordClient({ token, email, report }: { token: string | null; email: string | null; report: UnconfirmedAccountReport | null }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  // The address carries the token: keep it out of the history and of anything the page loads.
  useEffect(() => {
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  async function submit() {
    if (!token) return;
    if (password.length < 8) return setError("Use at least 8 characters.");
    if (password.length > 128) return setError("Use at most 128 characters.");
    if (password !== again) return setError("The two passwords don’t match.");
    setError("");
    setBusy(true);
    try {
      const { error: failed } = await authClient.resetPassword({ newPassword: password, token });
      if (failed) {
        setError(failed.code === "INVALID_TOKEN" ? "This link has expired or was already used. Ask for a new one." : failed.message || "Couldn’t set the password. Try again.");
        return;
      }
      setDone(true);
    } catch {
      setError("Couldn’t set the password. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const signInHref = `/login${email ? `?email=${encodeURIComponent(email)}` : ""}`;

  if (!token) {
    return (
      <AuthShell testId="reset-password-page">
        <AuthHead eyebrow="Sign in" title="Open the link from your email again" sub="This page needs it. If it still doesn’t work, it has expired or was already used: ask for a new one." />
        <a className="btn btn-primary btn-block" href="/login/forgot-password">
          Email me a new link
        </a>
      </AuthShell>
    );
  }

  if (done) {
    return (
      <AuthShell testId="reset-password-page">
        <AuthHead eyebrow="Sign in" title="Your password is set" sub="Every device was signed out. Sign in with the new password." />
        <div className="ob-form">
          <a className="btn btn-primary btn-block" href={signInHref} data-testid="reset-sign-in">
            Sign in
          </a>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell testId="reset-password-page">
      <AuthHead
        eyebrow="Sign in"
        title={
          <>
            Set a new <span className="serif">password</span>
          </>
        }
        sub={
          <>
            For <strong style={{ overflowWrap: "anywhere" }}>{email}</strong>. Every device is signed out when you save it.
          </>
        }
      />
      <form
        className="ob-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {report ? (
          <>
            <p className="ob-fine">Nobody had confirmed this address for its account, so someone else may have created the account with it. This reset confirms it.</p>
            <WaysInList report={report} after="reset" />
          </>
        ) : null}
        <input type="email" name="email" autoComplete="username" value={email ?? ""} readOnly hidden />
        <div className="field">
          <label className="label" htmlFor="new-password">
            New password
          </label>
          <div className="ob-input-affix">
            <input
              id="new-password"
              name="new-password"
              className="input"
              type={show ? "text" : "password"}
              autoComplete="new-password"
              placeholder="At least 8 characters"
              data-testid="reset-new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              style={{ paddingRight: 42 }}
            />
            <button type="button" className="affix-btn" onClick={() => setShow((s) => !s)} aria-label={show ? "Hide password" : "Show password"}>
              {show ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
        </div>
        <div className="field">
          <label className="label" htmlFor="new-password-again">
            The same password again
          </label>
          <input
            id="new-password-again"
            name="new-password-again"
            className="input"
            type={show ? "text" : "password"}
            autoComplete="new-password"
            data-testid="reset-new-password-again"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
          />
        </div>
        {error ? (
          <p className="ob-error" data-testid="reset-error">
            {error}
          </p>
        ) : null}
        <button type="submit" className="btn btn-primary btn-block" disabled={busy || !password || !again} data-testid="reset-submit">
          {busy ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : null}
          {busy ? "Saving…" : "Set the new password"}
        </button>
      </form>
    </AuthShell>
  );
}
