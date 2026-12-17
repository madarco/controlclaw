"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { AuthHead, AuthShell } from "../../components/AuthShell";
import { WaysInList } from "../../components/WaysInList";
import { proveAddress } from "../../lib/unconfirmed-account.actions";
import type { UnconfirmedAccountReport } from "@/lib/auth.unconfirmed-account.shared";

/** `/login/confirm-address`: see `page.tsx`. `next` and `report` are null when the link no longer works. */
export function ConfirmAddressClient({ next, report }: { next: string | null; report: UnconfirmedAccountReport | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The address carries the link's token: keep it out of the history and of anything the page loads.
  useEffect(() => {
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  async function proceed() {
    if (!next) return;
    setBusy(true);
    setError(null);
    const result = await proveAddress(next).catch(() => ({ ok: false as const, error: "Couldn’t finish. Try the link again in a minute." }));
    if (!result.ok) {
      setError(result.error);
      setBusy(false);
      return;
    }
    window.location.href = result.next;
  }

  if (!next || !report) {
    return (
      <AuthShell testId="confirm-address-page">
        <AuthHead eyebrow="Sign in" title="Open the link from your email again" sub="This page needs it. If it still doesn’t work, it has expired or was already used: ask for a new sign-in link." />
        <a className="btn btn-primary btn-block" href="/login">
          Back to sign in
        </a>
      </AuthShell>
    );
  }

  return (
    <AuthShell testId="confirm-address-page">
      <AuthHead
        eyebrow="Sign in"
        title={
          <>
            Confirm it’s <span className="serif">your</span> address
          </>
        }
        sub={
          <>
            This link proves that <strong style={{ overflowWrap: "anywhere" }}>{report.email}</strong> is yours. Nobody had confirmed
            this address for its account, so someone else may have created the account with it.
          </>
        }
      />
      <div className="ob-form">
        <WaysInList report={report} after="link" />
        {error ? (
          <p className="ob-error" data-testid="confirm-address-error">
            {error}
          </p>
        ) : null}
        <button type="button" className="btn btn-primary btn-block" disabled={busy} onClick={() => void proceed()} data-testid="confirm-address-continue">
          {busy ? <Loader2 size={16} style={{ animation: "ob-spin 0.7s linear infinite" }} /> : null}
          {busy ? "Signing in…" : "Continue and sign in"}
        </button>
        {report.password ? (
          <p className="ob-fine">
            Made this account yourself and know its password?{" "}
            <a className="ob-textlink" href={`/login?email=${encodeURIComponent(report.email)}`}>
              Sign in with the password
            </a>{" "}
            instead, and nothing is removed.
          </p>
        ) : (
          <a className="btn btn-quiet btn-block" href="/login">
            Cancel
          </a>
        )}
      </div>
    </AuthShell>
  );
}
