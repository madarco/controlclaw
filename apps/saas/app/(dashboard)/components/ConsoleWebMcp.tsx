"use client";

import { Fragment, type ReactNode } from "react";
import { useWebMcpRouter } from "@/lib/webmcp/use-webmcp-router";
import type { MemberRole } from "@/lib/permissions";
import { consoleTools } from "@/lib/webmcp/catalog";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";

export function ConsoleWebMcp({
  memberRole,
  activeOrganizationId,
  children,
}: {
  memberRole: MemberRole;
  activeOrganizationId: string;
  children: ReactNode;
}) {
  const { router, revision } = useWebMcpRouter();
  useWebMcpTools(
    () => consoleTools({ memberRole, activeOrganizationId, router }),
    [memberRole, activeOrganizationId, router],
  );
  return <Fragment key={revision}>{children}</Fragment>;
}
