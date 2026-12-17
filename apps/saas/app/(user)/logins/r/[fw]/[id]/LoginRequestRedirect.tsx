import { redirect } from "next/navigation";
import { getSessionIfExists } from "@/lib/auth";
import { openLoginRequest } from "@/app/(user)/lib/logins.server";

/**
 * The link an agent sends in chat to ask for a website login (docs/features/website-logins.md).
 * Signed in: straight on to the firewall's page (or the agent's Screen). Not signed in: the login
 * page first, then back here.
 */
export async function LoginRequestRedirect({ fw, id, screenVm, back }: { fw: string; id: string; screenVm?: string; back: string }) {
  const session = await getSessionIfExists().catch(() => null);
  if (!session) redirect(`/login?returnUrl=${encodeURIComponent(back)}`);
  let target: string;
  try {
    ({ url: target } = await openLoginRequest({ userId: session.userId, email: session.user?.email ?? null }, fw, id, screenVm === undefined ? undefined : { vmId: screenVm }));
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "This link couldn’t be opened.";
    return (
      <main className="mx-auto max-w-lg px-4 py-24">
        <h1 className="text-xl font-semibold">This login request couldn’t be opened</h1>
        <p className="mt-3 text-muted-foreground">{message}</p>
      </main>
    );
  }
  redirect(target);
}
