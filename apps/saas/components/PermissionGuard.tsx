"use client";

import { type ReactNode } from "react";
import { useSession, hasPermission, type Permission } from "@/lib/auth.client";
import { Loader2 } from "lucide-react";

interface PermissionGuardProps {
  permission: Permission;
  children: ReactNode;
  fallback?: ReactNode;
  showLoading?: boolean;
  loadingComponent?: ReactNode;
}

/**
 * Conditionally renders children based on user's permissions.
 */
export function PermissionGuard({
  permission,
  children,
  fallback = null,
  showLoading = false,
  loadingComponent,
}: PermissionGuardProps) {
  const { data: session, isPending } = useSession();

  if (isPending && showLoading) {
    return loadingComponent ?? (
      <div className="flex items-center justify-center p-4">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!session?.memberRole) {
    return <>{fallback}</>;
  }

  if (hasPermission(session.memberRole, permission)) {
    return <>{children}</>;
  }

  return <>{fallback}</>;
}

interface RoleGuardProps {
  allowedRoles: string[];
  children: ReactNode;
  fallback?: ReactNode;
}

/**
 * Conditionally renders children based on user's role directly.
 */
export function RoleGuard({ allowedRoles, children, fallback = null }: RoleGuardProps) {
  const { data: session, isPending } = useSession();

  if (isPending || !session?.memberRole) {
    return <>{fallback}</>;
  }

  if (allowedRoles.includes(session.memberRole)) {
    return <>{children}</>;
  }

  return <>{fallback}</>;
}
