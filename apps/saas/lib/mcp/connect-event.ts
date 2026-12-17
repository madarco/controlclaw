import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { oauthClient } from "@/lib/db/schema/oauth";
import { member } from "@/lib/db/schema/auth";
import { SCOPE_WRITE } from "./scopes";
import { emit } from "@/lib/events";
import { cookiesAreSecure } from "@/lib/auth.cookies";
import { ORG_PICK_COOKIE } from "./org-pick";

/**
 * Puts each MCP connection on Activity (`mcp.connected`): who, which client, which organization.
 * The consent endpoint is the one place a person says yes; connecting the same app again is a row
 * again, since it is a new yes.
 */
export function mcpConnectEvents(): BetterAuthPlugin {
  return {
    id: "mcp-connect-events",
    hooks: {
      before: [
        {
          // A member cannot grant changes. The consent page leaves the box off for them, but that is
          // the browser; here the server takes `cc:write` out of what a member's consent grants.
          matcher: (context) => context.path === "/oauth2/consent",
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.body?.accept !== true) return;
            const query = new URLSearchParams(typeof ctx.body?.oauth_query === "string" ? ctx.body.oauth_query : "");
            const requested = (typeof ctx.body?.scope === "string" ? ctx.body.scope : (query.get("scope") ?? "")).split(" ").filter(Boolean);
            if (!requested.includes(SCOPE_WRITE)) return;
            const session = await getSessionFromCtx(ctx);
            const organizationId = (session?.session as { activeOrganizationId?: string | null } | undefined)?.activeOrganizationId;
            if (!session || !organizationId) return;
            const [row] = await db
              .select({ role: member.role })
              .from(member)
              .where(and(eq(member.userId, session.user.id), eq(member.organizationId, organizationId)))
              .limit(1);
            if (row?.role === "owner" || row?.role === "admin") return;
            return { context: { body: { ...ctx.body, scope: requested.filter((s: string) => s !== SCOPE_WRITE).join(" ") } } };
          }),
        },
      ],
      after: [
        {
          matcher: (context) => context.path === "/oauth2/consent",
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.body?.accept !== true) return;
            // Only a consent that went through: better-auth answers with a redirect carrying the
            // authorization code. A refused one (bad signature, no organization) returns an error.
            const returned = ctx.context.returned as { redirect_uri?: unknown; url?: unknown } | Error | undefined;
            if (!returned || isAPIError(returned) || returned instanceof Error) return;
            const target = returned.redirect_uri ?? returned.url;
            const redirect = typeof target === "string" ? target : "";
            if (!/[?&]code=/.test(redirect)) return;
            // The organization pick was for this flow only; the next connection asks again.
            ctx.setCookie(ORG_PICK_COOKIE, "", { path: "/", maxAge: 0, httpOnly: true, sameSite: "lax", secure: cookiesAreSecure() });
            const session = ctx.context.session as
              | { user: { id: string }; session: { activeOrganizationId?: string | null } }
              | null
              | undefined;
            const query = new URLSearchParams(typeof ctx.body?.oauth_query === "string" ? ctx.body.oauth_query : "");
            const clientId = query.get("client_id");
            if (!session || !clientId) return;
            const [client] = await db
              .select({ name: oauthClient.name })
              .from(oauthClient)
              .where(eq(oauthClient.clientId, clientId))
              .limit(1);
            await emit({
              type: "mcp.connected",
              organizationId: session.session.activeOrganizationId ?? null,
              actorUserId: session.user.id,
              payload: { client: client?.name ?? null, scope: typeof ctx.body?.scope === "string" ? ctx.body.scope : null },
            });
          }),
        },
      ],
    },
  };
}
