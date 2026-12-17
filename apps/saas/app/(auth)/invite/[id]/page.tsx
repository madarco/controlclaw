import { getInvitationWithDetails } from "@/app/(auth)/lib/invite-acceptance";
import { getSessionIfExists } from "@/lib/auth";
import { getRoleDescription, getRoleDisplayName, toMemberRole } from "@/lib/permissions";
import { AuthShell } from "../../components/AuthShell";
import Link from "next/link";
import { InviteAcceptClient } from "./InviteAcceptClient";
import { ForgetInviteKey } from "./ForgetInviteKey";
import { AlertCircle, Clock, CheckCircle2, XCircle } from "lucide-react";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { isSelfHosted } from "@/lib/runtime-env";

interface InvitePageProps {
  params: Promise<{ id: string }>;
}

/**
 * The invitation landing page. An invitation link never signs anybody in. Accepting needs the
 * invited account signed in and the key after `#` in the link (`acceptInvitation`); a visitor who
 * is not signed in as the invited address is sent to /login (existing account) or the signup form
 * (new account) and comes back here, where the page still holds the key.
 */
export default async function InvitePage({ params }: InvitePageProps) {
  const { id: invitationId } = await params;

  const result = await getInvitationWithDetails(invitationId);

  // Error states
  if ("error" in result) {
    return (
      <InviteLayout>
        <ForgetInviteKey invitationId={invitationId} />
        <ErrorCard error={result.error} />
      </InviteLayout>
    );
  }

  const inv = result.invitation;
  const role = toMemberRole(inv.role);

  // A broken/stale session (removed from the active org) must not break the invite page.
  const session = await getSessionIfExists().catch(() => null);
  const viewerEmail = session?.user?.email ?? null;
  // A self-hosted console has no other way in for a new person: the invitation page creates the
  // account (docs/features/self-hosted.md). Only while no account has the invited address.
  const createAccountHere =
    isSelfHosted() && !viewerEmail && !(await db.query.user.findFirst({ where: eq(user.email, inv.email.toLowerCase()), columns: { id: true } }));

  return (
    <InviteLayout>
      <div
        data-testid="invite-page"
        className="ob-card"
      >
        {/* Header */}
        <div className="p-6 border-b border-line">
          <h1 className="text-xl font-semibold text-ink text-center">You&apos;ve been invited!</h1>
          <p className="text-ink-2 text-sm text-center mt-1">
            Join <span data-testid="invite-org-name">{inv.organizationName}</span> on ControlClaw
          </p>
        </div>

        {/* Content */}
        <div className="p-6">
          <InviteAcceptClient
            invitationId={inv.id}
            email={inv.email}
            role={getRoleDisplayName(role)}
            roleDescription={getRoleDescription(role)}
            teamName={inv.teamName}
            inviterEmail={inv.inviterEmail}
            expiresAt={inv.expiresAt.toISOString()}
            viewerEmail={viewerEmail}
            createAccountHere={createAccountHere}
            selfHosted={isSelfHosted()}
          />
        </div>
      </div>
    </InviteLayout>
  );
}

function InviteLayout({ children }: { children: React.ReactNode }) {
  return (
    <AuthShell
      top={
        <>
          Already have an account? <Link href="/login">Sign in</Link>
        </>
      }
    >
      {children}
    </AuthShell>
  );
}

function ErrorCard({ error }: { error: { type: string; message: string } }) {
  const getIcon = () => {
    switch (error.type) {
      case "expired":
        return <Clock className="w-12 h-12 text-ask-fg" />;
      case "already_accepted":
        return <CheckCircle2 className="w-12 h-12 text-allow-fg" />;
      case "cancelled":
        return <XCircle className="w-12 h-12 text-block-fg" />;
      default:
        return <AlertCircle className="w-12 h-12 text-ink-2" />;
    }
  };

  const getTitle = () => {
    switch (error.type) {
      case "expired":
        return "Invitation expired";
      case "already_accepted":
        return "Already accepted";
      case "cancelled":
        return "Invitation cancelled";
      case "not_found":
        return "Invalid invitation";
      default:
        return "Couldn’t open this invitation";
    }
  };

  return (
    <div
      data-testid="invite-error"
      data-error-type={error.type}
      className="ob-card"
    >
      <div className="p-8 text-center">
        <div className="flex justify-center mb-4">{getIcon()}</div>
        <h1 className="text-xl font-semibold text-ink mb-2">{getTitle()}</h1>
        <p className="text-ink-2 text-sm mb-6">{error.message}</p>

        {error.type === "already_accepted" ? (
          <Link
            href="/login"
            className="inline-flex items-center justify-center px-4 py-2 bg-[var(--primary)] text-white text-sm font-medium rounded-lg hover:bg-[var(--primary-hover)] transition-colors"
          >
            Sign in
          </Link>
        ) : (
          <Link
            href="/"
            className="inline-flex items-center justify-center px-4 py-2 border border-line bg-card text-ink text-sm font-medium rounded-lg hover:bg-bg-2 transition-colors"
          >
            Go to the homepage
          </Link>
        )}
      </div>
    </div>
  );
}
