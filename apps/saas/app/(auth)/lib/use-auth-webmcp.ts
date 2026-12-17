"use client";

import { useWebMcpRouter } from "@/lib/webmcp/use-webmcp-router";
import { useSession } from "@/lib/auth.client";
import { hasPermission } from "@/lib/permissions";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import { tools as authTools } from "./auth.webmcp";
import { tools as onboardingTools } from "./onboarding.webmcp";
import { tools as backupTools } from "@/app/(backups)/lib/backups.webmcp";
import { tools as changeTools } from "@/lib/webmcp/confirm.webmcp";

export function useAuthWebMcp(onboarding = false) {
  const { router, revision } = useWebMcpRouter();
  const { data: session } = useSession();
  const role = onboarding ? session?.memberRole : undefined;
  const org = onboarding ? session?.session.activeOrganizationId : undefined;
  useWebMcpTools(() => {
    if (!onboarding || !role || !org) return authTools();
    const ctx = { memberRole: role, activeOrganizationId: org, router };
    return [
      authTools().find((tool) => tool.name === "auth_sign_out")!,
      ...[
        ...onboardingTools(ctx),
        ...backupTools(ctx),
        ...changeTools(ctx),
      ].filter((tool) => hasPermission(role, tool.permission)),
    ];
  }, [onboarding, role, org, router]);
  return revision;
}
