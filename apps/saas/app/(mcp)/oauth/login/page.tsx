import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { authorizeUrlFrom, toSearchParams } from "../../lib/oauth-flow";

/**
 * Where better-auth sends an MCP sign-in that has no session. It has no UI of its own: the person
 * signs in on the console's `/login`, by whatever method they use there and with their second
 * factor, and comes back here; with a session, the authorization request starts again.
 */
export default async function OAuthLoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = toSearchParams(await searchParams);
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect(`/login?returnUrl=${encodeURIComponent(`/oauth/login?${params.toString()}`)}`);
  redirect(authorizeUrlFrom(params));
}
