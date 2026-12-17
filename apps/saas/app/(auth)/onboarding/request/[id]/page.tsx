import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { SignupRequestPage, type SignupRequestView } from "../../../components/SignupRequestPage";
import { SignupViewBeacon } from "../../../components/SignupViewBeacon";
import { completeSignupRequest, findSignupRequest, hasEmailProof, signupRequestState } from "../../../lib/signup-request.server";

/**
 * The page a sign-up request links to (`docs/features/sign-up.md`): who asked, and Create my account.
 * `k` is the secret that only went to the inbox; without it the page works the same, but a browser
 * the sign-up check flags has to finish from the emailed link (or pass Turnstile).
 *
 * A visitor who comes back signed in to the address the request is for (after Google, or after the
 * form) sees "Your account is ready", and the request counts as done.
 */
export default async function SignupRequestRoute({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ k?: string | string[] }>;
}) {
  const { id } = await params;
  const k = (await searchParams).k;
  const secret = typeof k === "string" ? k : null;
  const row = await findSignupRequest(id);
  const session = await auth.api.getSession({ headers: await headers() });

  let view: SignupRequestView;
  if (!row) {
    view = { kind: "missing" };
  } else {
    const signedInEmail = session?.user.email?.toLowerCase() ?? null;
    if (signedInEmail === row.email) {
      // The same person, back from the form (the sign-up already used the request) or from Google
      // (a new account made for it: done now).
      await completeSignupRequest(row, { id: session!.user.id, createdAt: new Date(session!.user.createdAt) });
      view = { kind: "done", email: row.email };
    } else {
      const state = signupRequestState(row);
      view =
        state === "pending"
          ? {
              kind: "pending",
              id: row.id,
              secret: secret && hasEmailProof(row, secret) ? secret : null,
              email: row.email,
              name: row.name,
              source: row.source,
              requestedBy: row.requestedBy,
              createdAt: row.createdAt.toISOString(),
              signedInAs: signedInEmail,
            }
          : { kind: state, email: row.email };
    }
  }
  return (
    <>
      {/* The funnel's "email link opened" (docs/features/signup-funnel.md). */}
      {row && view.kind === "pending" ? <SignupViewBeacon view={{ page: "email_link", requestId: row.id, secret: view.secret }} /> : null}
      <SignupRequestPage view={view} />
    </>
  );
}
