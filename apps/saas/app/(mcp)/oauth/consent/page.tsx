import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { auth, getSessionIfExists } from "@/lib/auth";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { oauthClient } from "@/lib/db/schema/oauth";
import { SCOPE_WRITE } from "@/lib/mcp/config";
import { hostOf, toSearchParams, verifiedHostOf } from "../../lib/oauth-flow";
import { ConsentFlow } from "./ConsentFlow";

/** Asks the person to connect an MCP client to their active organization. */
export default async function OAuthConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = toSearchParams(await searchParams);
  const raw = await auth.api.getSession({ headers: await headers() });
  const session = raw ? await getSessionIfExists() : null;
  if (!session) redirect(`/login?returnUrl=${encodeURIComponent(`/oauth/consent?${params.toString()}`)}`);

  const clientId = params.get("client_id") ?? "";
  const [client] = await db
    .select({ name: oauthClient.name })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  const [org] = await db
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, session.organizationId))
    .limit(1);

  const requested = (params.get("scope") ?? "").split(" ").filter(Boolean);
  const write = !requested.includes(SCOPE_WRITE)
    ? "not_requested"
    : session.memberRole === "member"
        ? "not_allowed"
        : "available";

  return (
    <ConsentFlow
      clientName={client?.name ?? null}
      verifiedHost={verifiedHostOf(clientId)}
      redirectHost={hostOf(params.get("redirect_uri"))}
      organizationName={org?.name ?? "your organization"}
      role={session.memberRole}
      write={write}
      requestedScopes={requested}
    />
  );
}
