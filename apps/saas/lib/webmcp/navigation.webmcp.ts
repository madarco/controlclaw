import { z } from "zod";
import { authClient } from "@/lib/auth.client";
import { orpc } from "@/lib/orpc.client";
import { hasPermission, type Permission } from "@/lib/permissions";
import { billingFlags } from "@/lib/billing/flags";
import { emptyInput, rpcTool } from "./tool-helpers";
import type { ToolContext } from "./types";

const routes = {
  "/dashboard": "viewConsole",
  "/dashboard/agents": "viewAgents",
  "/dashboard/requests": "viewRequests",
  "/dashboard/activity": "viewActivity",
  "/dashboard/ai-usage": "viewAgents",
  "/dashboard/inbound": "manageChannels",
  "/dashboard/integrations": "manageIntegrations",
  "/dashboard/integrations/google": "manageIntegrations",
  "/dashboard/integrations/drive-folders": "manageIntegrations",
  "/dashboard/integrations/agentmail": "manageIntegrations",
  "/dashboard/firewall": "manageFirewall",
  "/dashboard/internet": "manageEgressRules",
  "/dashboard/security": "manageSecurityRules",
  "/settings/ai-models": "manageLlm",
  "/settings/billing": "viewBillingPage",
  "/settings/members": "viewMembersPage",
  "/settings/organization": "viewOrganizationSettings",
  "/settings/secrets": "manageSecretsPage",
  "/settings/backups": "viewBackups",
} as const satisfies Record<string, Permission>;

export function tools(ctx: ToolContext) {
  // Billing is the cloud's: a build with no billing has no page for it (docs/plans/oss-fleet-seam.md).
  const paths = Object.keys(routes).filter((path) =>
    (billingFlags.enabled || !path.startsWith("/settings/billing")) &&
    hasPermission(ctx.memberRole, routes[path as keyof typeof routes]),
  ) as [keyof typeof routes, ...Array<keyof typeof routes>];
  return [
    rpcTool(ctx, {
      name: "console_navigate",
      description: "Open an allowed console page.",
      input: z.object({ path: z.enum(paths) }),
      permission: "viewConsole",
      readOnly: true,
      run: async ({ path }) => {
        ctx.router.push(path);
        return { path };
      },
      select: (response) => response,
    }),
    rpcTool(ctx, {
      name: "console_whoami",
      description:
        "Read the signed-in user, active organization, role and plan. No session tokens.",
      input: emptyInput,
      permission: "viewConsole",
      readOnly: true,
      run: async (_, options) => {
        const [session, orgs] = await Promise.all([
          authClient.getSession({ fetchOptions: { signal: options.signal } }),
          orpc.organizations.list(undefined, options),
        ]);
        const user = session.data?.user;
        const org = orgs.find((item) => item.id === ctx.activeOrganizationId);
        return {
          user: user
            ? { id: user.id, name: user.name, email: user.email }
            : null,
          organization: org
            ? { id: org.id, name: org.name, role: org.role, plan: org.plan }
            : null,
        };
      },
      select: (response) => response,
    }),
  ];
}
