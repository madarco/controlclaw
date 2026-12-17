import { os, ORPCError } from "@orpc/server";
import { auth } from "@/lib/auth";
import type { MemberRole } from "@/lib/permissions";
import { isValidRole } from "@/lib/permissions";

/**
 * Who an MCP call acts for (`docs/plans/controlplane-mcp.md` §3.2). Only the MCP routes build one,
 * after checking the token and the membership; `/api/rpc` builds `{ headers }` and nothing else, so
 * an HTTP request can never carry a principal.
 */
export type McpPrincipal =
  | {
      kind: "user";
      userId: string;
      organizationId: string;
      memberRole: MemberRole;
      teamIds: string[];
      scopes: string[];
      clientId: string;
    }
  | { kind: "agent"; organizationId: string; vmId: string };

/**
 * Base procedure with request headers in context.
 * Headers are provided by the RPC handler or SSR client.
 */
const base = os.$context<{ headers: Headers; principal?: McpPrincipal }>();

/**
 * Whether a call was made by a tool for a connected app or a browser agent, not by a person's click:
 * the MCP server's calls carry a principal, and the console's WebMCP tools send `x-cc-tool`. It
 * only spares work a tool has no use for (it cannot widen anything), so the header is trusted.
 */
export const TOOL_HEADER = "x-cc-tool";
export function viaTool(context: { headers?: Headers; principal?: McpPrincipal }): boolean {
  return !!context.principal || context.headers?.get(TOOL_HEADER) === "1";
}

/**
 * Public procedure — no authentication required, but headers available.
 */
export const publicProcedure = base;

/**
 * Auth middleware — validates session via Better Auth and adds user/session to context.
 */
const authMiddleware = base.middleware(async ({ context, next }) => {
  if (context.principal) return next({ context: await principalContext(context.principal) });

  const sessionData = await auth.api.getSession({
    headers: context.headers,
  });

  if (!sessionData?.session || !sessionData?.user) {
    throw new ORPCError("UNAUTHORIZED");
  }

  const sessionAny = sessionData.session as any;
  // The role comes from the membership in the ACTIVE organization (see customSession). No role
  // means no membership there — reject instead of assuming anything.
  if (!isValidRole(sessionData.memberRole as string)) {
    throw new ORPCError("FORBIDDEN", { message: "Not a member of the active organization" });
  }
  const memberRole = sessionData.memberRole as MemberRole;
  const teamIds: string[] = (sessionData.teamIds as string[]) ?? [];

  return next({
    context: {
      session: {
        userId: sessionData.user.id,
        organizationId: sessionAny.activeOrganizationId,
        teamId: sessionAny.activeTeamId,
        memberRole,
        teamIds,
      },
      user: sessionData.user,
    },
  });
});

/**
 * The session an MCP user principal stands for. Agents never call console procedures: they have
 * their own (`docs/plans/controlplane-mcp.md` §6), so an agent principal is refused here.
 */
async function principalContext(principal: McpPrincipal) {
  if (principal.kind !== "user") throw new ORPCError("FORBIDDEN");
  const { db } = await import("@/lib/db");
  const { user: userTable } = await import("@/lib/db/schema");
  const { eq } = await import("drizzle-orm");
  const [user] = await db.select().from(userTable).where(eq(userTable.id, principal.userId)).limit(1);
  if (!user) throw new ORPCError("UNAUTHORIZED");
  return {
    session: {
      userId: principal.userId,
      organizationId: principal.organizationId,
      teamId: undefined,
      memberRole: principal.memberRole,
      teamIds: principal.teamIds,
    },
    user,
  };
}

/**
 * The organization-wide two-factor requirement, enforced on writes as well as on pages.
 *
 * `ConsoleLayout` already redirects somebody without a second factor to go and set one up, but a
 * redirect only governs what a page renders. A tab opened before the requirement was turned on, or
 * a script holding a session cookie, can still call these procedures — and the console tells people
 * they "cannot go anywhere else until they have", which has to be true of doing things, not just of
 * looking at them.
 *
 * What stays callable meanwhile. Enrolment itself is not here because it does not come through
 * oRPC at all — it is Better Auth's own endpoints.
 *
 * - `twoFactor.*` reads the security page, reports the enrolment that gets them out, and turns
 *   two-factor off (which refuses on its own while the requirement stands).
 * - `organizations.list` / `organizations.setActive`: the requirement belongs to **one**
 *   organization and a person can be in several. Blocking the switcher would trap somebody in the
 *   organization that turned it on, unable to reach one that did not — the gate reaching outside
 *   the organization that set it.
 * - `admin.*` is the operator panel, gated by a system role of its own. A customer organization's
 *   policy has no business disabling the tooling that un-sticks people, which includes the reset
 *   that exists for exactly this kind of lockout.
 */
const TWO_FACTOR_EXEMPT_PROCEDURES = new Set([
  "twoFactor.overview",
  "twoFactor.recordChange",
  "twoFactor.disable",
  "organizations.list",
  "organizations.setActive",
]);
const TWO_FACTOR_EXEMPT_PREFIXES = ["admin."];

const twoFactorRequirement = base.middleware(async ({ context, next, path }) => {
  const ctx = context as unknown as { session?: { userId: string; organizationId: string } };
  const session = ctx.session;
  if (!session) return next({ context });

  const name = path?.join(".") ?? "";

  if (TWO_FACTOR_EXEMPT_PROCEDURES.has(name)) return next({ context });
  if (TWO_FACTOR_EXEMPT_PREFIXES.some((prefix) => name.startsWith(prefix))) return next({ context });

  const { twoFactorRequirementUnmet } = await import("@/app/(iam)/lib/two-factor-gate");
  if (await twoFactorRequirementUnmet(session)) {
    throw new ORPCError("FORBIDDEN", {
      message: "Your organization requires two-step sign-in. Set it up in Settings → Security first.",
    });
  }
  return next({ context });
});

/**
 * Authenticated procedure — extracts session via Better Auth and provides it as context.
 */
export const authedProcedure = base.use(authMiddleware).use(twoFactorRequirement);
