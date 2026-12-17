"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Fingerprint, Loader2 } from "lucide-react";
import { authClient } from "@/lib/auth.client";
import { AuthHead, AuthShell } from "../../components/AuthShell";
import { takeSocialReturnUrl } from "../../lib/social-sign-in";
import { twoFactorErrorMessage } from "@/app/(iam)/lib/two-factor-message";
import { safeRelativePath } from "@/lib/auth.two-factor.shared";

/**
 * The second step. Reached whenever a sign-in produced a pending challenge instead of a session —
 * from the password form, from a magic link, or from any other path that mints one (see
 * `lib/auth.two-factor.ts`).
 *
 * There is no session yet at this point. The only thing tying this page to an account is the
 * short-lived `two_factor` cookie the challenge set, which is why nothing here asks who the user
 * is: it already knows, and saying the email out loud would tell an attacker whose challenge they
 * have landed on.
 */

type Mode = "totp" | "backup";

/**
 * Only a same-origin relative path may be followed, or this page becomes an open redirect. The
 * check lives in `lib/auth.two-factor.ts` so the server-side hook and this page cannot drift —
 * notably on control characters, which browsers strip while parsing a URL.
 */
function safeReturnUrl(value: string | null): string {
  return safeRelativePath(value, "/dashboard") ?? "/dashboard";
}

export default function TwoFactorPage() {
  const searchParams = useSearchParams();
  const returnUrlParam = searchParams.get("returnUrl");
  const [storedReturnUrl, setStoredReturnUrl] = useState<string | null>(null);
  const returnUrl = returnUrlParam ? safeReturnUrl(returnUrlParam) : safeReturnUrl(storedReturnUrl);

  /**
   * A Google or GitHub sign-in reaches this page from better-auth's callback, which has no
   * `callbackURL` in its query to pass on. The sign-in button kept it for this tab instead
   * (`lib/social-sign-in.ts`); read it back, and clear it either way.
   */
  useEffect(() => {
    const stored = takeSocialReturnUrl();
    if (!returnUrlParam && stored) setStoredReturnUrl(stored);
  }, [returnUrlParam]);

  const [mode, setMode] = useState<Mode>("totp");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = code.replace(/\s+/g, "");
  const ready = mode === "totp" ? trimmed.length === 6 : trimmed.length > 0;

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const result =
        mode === "totp"
          ? await authClient.twoFactor.verifyTotp({ code: trimmed })
          : await authClient.twoFactor.verifyBackupCode({ code: trimmed });

      if (result.error) {
        setError(twoFactorErrorMessage(result.error, "challenge"));
        return;
      }
      window.localStorage.removeItem("returnUrl");
      window.location.href = returnUrl;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t check the code. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function withPasskey() {
    setBusy(true);
    setError(null);
    try {
      const result = await authClient.signIn.passkey();
      if (result?.error) throw new Error(result.error.message || "That passkey didn’t work");
      window.localStorage.removeItem("returnUrl");
      window.location.href = returnUrl;
    } catch (e) {
      const message = e instanceof Error ? e.message : "That passkey didn’t work";
      if (!/abort|cancel|NotAllowed/i.test(message)) setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      testId="two-factor-challenge"
      top={
        <>
          Not you? <a href="/login">Start again</a>
        </>
      }
    >
      <AuthHead
        eyebrow="Two-step sign-in"
        title={
          <>
            One more <span className="serif">step</span>
          </>
        }
        sub={mode === "totp" ? "Enter the six-digit code from your authenticator app." : "Enter one of the backup codes you saved."}
      />

      <form
        className="ob-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="field">
          <label className="label" htmlFor="code">
            {mode === "totp" ? "Code" : "Backup code"}
          </label>
          <input
            id="code"
            className="input mono"
            autoFocus
            inputMode={mode === "totp" ? "numeric" : "text"}
            autoComplete="one-time-code"
            placeholder={mode === "totp" ? "123456" : "xxxxx-xxxxx"}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            data-testid="two-factor-challenge-code"
            style={{ height: 44, fontSize: 16, letterSpacing: mode === "totp" ? "0.2em" : undefined }}
          />
        </div>

        {error ? (
          <p className="ob-error" data-testid="two-factor-challenge-error">
            {error}
          </p>
        ) : null}

        <button type="submit" className="btn btn-primary btn-block" disabled={busy || !ready} data-testid="two-factor-challenge-submit">
          {busy ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : null}
          Continue
        </button>

        <button type="button" className="btn btn-quiet btn-block" onClick={() => void withPasskey()} disabled={busy}>
          <Fingerprint size={16} />
          Use a passkey instead
        </button>

        <button
          type="button"
          className="ob-textlink"
          style={{ alignSelf: "center", fontSize: 13 }}
          onClick={() => {
            setMode(mode === "totp" ? "backup" : "totp");
            setCode("");
            setError(null);
          }}
          data-testid="two-factor-challenge-toggle"
        >
          {mode === "totp" ? "Use a backup code instead" : "Use my authenticator app instead"}
        </button>

        <p className="ob-fine">
          Lost your phone and your backup codes? Ask an owner of your organization, or reply to any ControlClaw email to have it
          reset.
        </p>
      </form>
    </AuthShell>
  );
}
