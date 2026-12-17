"use client";

import { Button } from "@/components/ui/button";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Eye, EyeOff, Loader2, CheckCircle, Link2Off, ShieldAlert, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { signIn, signOut, signUp } from "@/lib/auth.client";
import { INVITATION_HEADER } from "@/lib/self-hosted/words";
import {
  LINK_IN_LOG_AGAIN_MESSAGE,
  LINK_SENT_AGAIN_MESSAGE,
  NEEDS_KEY_REASON,
  OPEN_THE_LINK_AS_IT_CAME_MESSAGE,
  SIGN_INS_REMOVED_MESSAGE,
  SIGNED_OUT_BEFORE_ACCEPT_MESSAGE,
  SIGNED_OUT_REASON,
  organizationsDeletedMessage,
} from "@/app/(auth)/lib/invite-words";
import { forgetInviteKey, readInviteKey, rememberInviteKey } from "@/app/(auth)/lib/invite-key-store";

interface InviteAcceptClientProps {
  invitationId: string;
  email: string;
  role: string;
  roleDescription: string;
  teamName: string | null;
  inviterEmail: string;
  expiresAt: string;
  /** The signed-in visitor's email, or null when nobody is signed in. */
  viewerEmail: string | null;
  /**
   * A self-hosted console, and no account has the invited address yet: the page creates it with a
   * name and a password, which also joins the organization (docs/features/self-hosted.md).
   */
  createAccountHere?: boolean;
  /** A self-hosted console: no links to our terms. */
  selfHosted?: boolean;
}

/** Why `members.accept` refused, when it says (`acceptInvitation`, the session check). */
function refusalReason(err: unknown): unknown {
  return (err as { data?: { reason?: unknown } } | null)?.data?.reason;
}

/** The key from the link (after `#`, never sent with the page) or pasted from the email. */
const readLinkKey = readInviteKey;
const forgetLinkKey = forgetInviteKey;

export function InviteAcceptClient({
  invitationId,
  email,
  role,
  roleDescription,
  teamName,
  inviterEmail,
  expiresAt,
  viewerEmail,
  createAccountHere = false,
  selfHosted = false,
}: InviteAcceptClientProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<null | { signInsRemoved: boolean; organizationsDeleted: string[] }>(null);
  const [pasted, setPasted] = useState("");
  const [signedOut, setSignedOut] = useState(false);
  // `undefined` until read in the browser, then the key or null.
  const [linkKey, setLinkKey] = useState<string | null | undefined>(undefined);
  const [again, setAgain] = useState<"idle" | "sending" | "email" | "log" | "failed">("idle");

  useEffect(() => {
    setLinkKey(readLinkKey(invitationId));
    // The link opened in a tab already on this page changes only the part after `#`.
    const onHash = () => setLinkKey(readLinkKey(invitationId));
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [invitationId]);

  const signedInAsInvitee = viewerEmail?.toLowerCase() === email.toLowerCase();
  // Sending the visitor to /login with the invited address prefilled: existing accounts sign in,
  // new ones sign up, and both come straight back here to accept.
  const loginHref = `/login?email=${encodeURIComponent(email)}&from=invitation&returnUrl=${encodeURIComponent(
    `/invite/${invitationId}`,
  )}`;

  const handleAccept = async () => {
    setLoading(true);
    setError(null);

    try {
      const joined = await orpc.members.accept({ invitationId, key: linkKey ?? undefined });
      forgetLinkKey(invitationId);
      if (joined.signInsRemoved) {
        // Said once, here: the person reads it before going on.
        setSuccess({ signInsRemoved: true, organizationsDeleted: joined.organizationsDeleted });
        setLoading(false);
        return;
      }
      setSuccess({ signInsRemoved: false, organizationsDeleted: [] });
      // Full reload: the session cookie now points at the organization that was just joined.
      window.location.href = "/dashboard";
    } catch (err) {
      const reason = refusalReason(err);
      // A session removed elsewhere is refused before `members.accept` runs, with no reason.
      if (reason === SIGNED_OUT_REASON || (err as { code?: unknown } | null)?.code === "UNAUTHORIZED") setSignedOut(true);
      else if (reason === NEEDS_KEY_REASON) {
        forgetLinkKey(invitationId);
        setLinkKey(null);
        setError("That code doesn’t match this invitation. Copy it again from the email, or open the email’s button.");
      } else setError(err instanceof Error ? err.message : "Couldn’t accept the invitation");
      setLoading(false);
    }
  };

  /** "Email me the link again": to the invited address only. */
  const handleLinkAgain = async () => {
    setAgain("sending");
    try {
      const { delivery } = await orpc.members.emailLinkAgain({ invitationId });
      setAgain(delivery);
    } catch {
      setAgain("failed");
    }
  };

  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  /**
   * Create the account for the invited address and sign in. The console lets the account be made
   * because the invitation is pending, and the new account joins the organization as it is made.
   */
  const handleCreateAccount = async () => {
    if (!name.trim() || password.length < 8) return;
    setLoading(true);
    setError(null);
    try {
      // The link's key is what lets the account be made (lib/invitation-key.server.ts).
      const { error: signUpError } = await signUp.email({ email, password, name: name.trim() }, { headers: { [INVITATION_HEADER]: `${invitationId}:${linkKey}` } });
      if (signUpError) throw new Error(signUpError.message || "Couldn’t create your account");
      const { error: signInError } = await signIn.email({ email, password });
      if (signInError) throw new Error(signInError.message || "Your account was created, but signing in failed. Sign in to continue.");
      forgetLinkKey(invitationId);
      setSuccess({ signInsRemoved: false, organizationsDeleted: [] });
      window.location.href = "/dashboard";
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t create your account");
      setLoading(false);
    }
  };

  const formatDate = (dateString: string) =>
    new Date(dateString).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });

  if (success?.signInsRemoved) {
    return (
      <div className="space-y-4" data-testid="invite-accepted-sign-ins-removed">
        <div className="text-center">
          <CheckCircle className="w-12 h-12 text-allow-fg mx-auto mb-4" />
          <h2 className="text-lg font-semibold text-ink">Invitation accepted</h2>
        </div>
        <div className="flex items-start gap-2 p-4 bg-ask-soft border border-ask-border rounded-lg text-ask-fg" data-testid="invite-sign-ins-removed">
          <ShieldAlert className="w-5 h-5 flex-shrink-0 mt-0.5" />
          <div className="text-sm space-y-2">
            <p>{SIGN_INS_REMOVED_MESSAGE}</p>
            {success.organizationsDeleted.length > 0 ? (
              <p data-testid="invite-organizations-deleted">{organizationsDeletedMessage(success.organizationsDeleted)}</p>
            ) : null}
          </div>
        </div>
        <Button asChild className="w-full bg-[var(--primary)] hover:bg-[var(--primary-hover)]">
          {/* A full page load: the session now points at the organization that was just joined. */}
          <a href="/dashboard" data-testid="invite-continue">
            <span className="text-white text-sm font-medium">Continue to the console</span>
          </a>
        </Button>
      </div>
    );
  }

  if (success) {
    return (
      <div className="text-center" data-testid="invite-accepted">
        <CheckCircle className="w-12 h-12 text-allow-fg mx-auto mb-4" />
        <h2 className="text-lg font-semibold text-ink mb-2">Invitation accepted</h2>
        <p className="text-ink-2">Taking you to the console…</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Invitation Details Card */}
      <div className="bg-bg-2 rounded-xl p-6 border border-line">
        <div className="space-y-4">
          <div>
            <div className="text-sm text-ink-2 mb-1">Your role</div>
            <div className="text-lg font-medium text-ink" data-testid="invite-role">
              {role}
            </div>
            <div className="text-sm text-ink-2">{roleDescription}</div>
          </div>

          {teamName && (
            <div>
              <div className="text-sm text-ink-2 mb-1">Team</div>
              <div className="text-lg font-medium text-ink">{teamName}</div>
            </div>
          )}
        </div>
      </div>

      {/* Invitation Metadata */}
      <div className="text-sm text-ink-2 space-y-1">
        <div>
          Invited by: <span className="text-ink-2">{inviterEmail}</span>
        </div>
        <div>
          Expires: <span className="text-ink-2">{formatDate(expiresAt)}</span>
        </div>
        <div>
          Sent to: <span className="text-ink-2">{email}</span>
        </div>
      </div>

      {/* Error Message */}
      {error && (
        <div className="flex items-center gap-2 p-4 bg-block-soft border border-block-border rounded-lg text-block-fg">
          <XCircle className="w-5 h-5 flex-shrink-0" />
          <span className="text-sm" data-testid="invite-error-message">
            {error}
          </span>
        </div>
      )}

      {signedOut ? (
        <div className="space-y-3" data-testid="invite-signed-out">
          <p className="text-sm text-ink-2">{SIGNED_OUT_BEFORE_ACCEPT_MESSAGE}</p>
          <Button asChild className="w-full bg-[var(--primary)] hover:bg-[var(--primary-hover)]">
            <Link href={loginHref}>
              <span className="text-white text-sm font-medium">Sign in to accept</span>
            </Link>
          </Button>
        </div>
      ) : viewerEmail && !signedInAsInvitee ? (
        <div className="space-y-3" data-testid="invite-wrong-account">
          <p className="text-sm text-ink-2">
            You are signed in as <span className="font-medium text-ink">{viewerEmail}</span>, but this invitation
            was sent to <span className="font-medium text-ink">{email}</span>.
          </p>
          <Button variant="outline" className="w-full" onClick={() => signOut()}>
            Sign out and use {email}
          </Button>
        </div>
      ) : linkKey === undefined ? (
        <div className="flex justify-center" aria-busy="true">
          <Loader2 className="w-5 h-5 animate-spin text-ink-2" />
        </div>
      ) : !linkKey ? (
        <div className="space-y-3" data-testid="invite-needs-link">
          <div className="flex items-start gap-2 p-4 bg-ask-soft border border-ask-border rounded-lg text-ask-fg">
            <Link2Off className="w-5 h-5 flex-shrink-0 mt-0.5" />
            <p className="text-sm">{OPEN_THE_LINK_AS_IT_CAME_MESSAGE}</p>
          </div>
          <form
            className="flex flex-col sm:flex-row gap-2"
            data-testid="invite-paste-code"
            onSubmit={(e) => {
              e.preventDefault();
              const code = pasted.trim();
              if (!code) return;
              rememberInviteKey(invitationId, code);
              setLinkKey(code);
              setPasted("");
            }}
          >
            <label className="sr-only" htmlFor="invite-code">
              Code from your invitation email
            </label>
            <input
              id="invite-code"
              className="input w-full min-w-0 font-mono text-sm"
              placeholder="Paste the code from your email"
              autoComplete="off"
              spellCheck={false}
              data-testid="invite-code"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
            />
            <Button type="submit" variant="outline" className="shrink-0" disabled={!pasted.trim()} data-testid="invite-code-submit">
              Use code
            </Button>
          </form>
          <Button
            variant="outline"
            className="w-full"
            data-testid="invite-link-again"
            onClick={() => void handleLinkAgain()}
            disabled={again !== "idle" && again !== "failed"}
          >
            {again === "sending" ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
            {again === "sending" ? "Sending…" : "Email me the link again"}
          </Button>
          {again === "idle" ? <p className="text-xs text-ink-2 text-center break-words">It goes to {email} only.</p> : null}
          {again === "email" ? (
            <p className="text-xs text-ink-2 text-center" data-testid="invite-link-again-sent">
              {LINK_SENT_AGAIN_MESSAGE}
            </p>
          ) : again === "log" ? (
            <p className="text-xs text-ink-2 text-center" data-testid="invite-link-again-log">
              {LINK_IN_LOG_AGAIN_MESSAGE}
            </p>
          ) : again === "failed" ? (
            <p className="text-xs text-block-fg text-center">Couldn’t send it. Try again in a minute.</p>
          ) : null}
        </div>
      ) : signedInAsInvitee ? (
        <Button
          data-testid="invite-accept-button"
          className="w-full px-4 py-2 bg-[var(--primary)] rounded-lg inline-flex justify-center items-center gap-2 hover:bg-[var(--primary-hover)]"
          onClick={handleAccept}
          disabled={loading}
        >
          {loading ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span className="text-white text-sm font-medium">Accepting…</span>
            </>
          ) : (
            <span className="text-white text-sm font-medium">Accept invitation</span>
          )}
        </Button>
      ) : createAccountHere ? (
        <form
          className="space-y-3"
          data-testid="invite-create-account"
          onSubmit={(e) => {
            e.preventDefault();
            void handleCreateAccount();
          }}
        >
          <div className="space-y-1.5">
            <label className="text-sm font-medium text-ink" htmlFor="invite-name">
              Your name
            </label>
            <input
              id="invite-name"
              className="input w-full"
              autoComplete="name"
              data-testid="invite-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-sm font-medium text-ink" htmlFor="invite-password">
              Choose a password
            </label>
            <div className="ob-input-affix">
              <input
                id="invite-password"
                className="input w-full"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                placeholder="At least 8 characters"
                data-testid="invite-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={{ paddingRight: 42 }}
              />
              <button type="button" className="affix-btn" onClick={() => setShowPassword((s) => !s)} aria-label={showPassword ? "Hide password" : "Show password"}>
                {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>
          <Button
            type="submit"
            data-testid="invite-create-account-submit"
            className="w-full bg-[var(--primary)] hover:bg-[var(--primary-hover)]"
            disabled={loading || !name.trim() || password.length < 8}
          >
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
            <span className="text-white text-sm font-medium">{loading ? "Creating your account…" : "Create account and join"}</span>
          </Button>
          <p className="text-xs text-ink-2 text-center">
            Already have an account?{" "}
            <Link href={loginHref} className="underline hover:text-ink-2">
              Sign in
            </Link>
          </p>
        </form>
      ) : (
        <div className="space-y-3" data-testid="invite-sign-in">
          <Button asChild className="w-full bg-[var(--primary)] hover:bg-[var(--primary-hover)]">
            <Link href={loginHref} data-testid="invite-sign-in-link">
              <span className="text-white text-sm font-medium">Sign in to accept</span>
            </Link>
          </Button>
          <p className="text-xs text-ink-2 text-center">
            New to ControlClaw?{" "}
            <Link href={loginHref} className="underline hover:text-ink-2" data-testid="invite-sign-up-link">
              Create your account
            </Link>{" "}
            with {email} to come straight back here.
          </p>
        </div>
      )}

      {/* Terms Notice: ours, so not on a self-hosted console. */}
      {selfHosted ? null : (
      <p className="text-xs text-ink-2 text-center">
        By accepting, you agree to ControlClaw’s{" "}
        <a href="/terms" className="underline hover:text-ink-2">
          Terms of Service
        </a>{" "}
        and{" "}
        <a href="/privacy" className="underline hover:text-ink-2">
          Privacy Policy
        </a>
        .
      </p>
      )}
    </div>
  );
}
