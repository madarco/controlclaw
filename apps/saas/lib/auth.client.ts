"use client";
import {
  adminClient,
  customSessionClient,
  magicLinkClient,
  organizationClient,
  twoFactorClient,
} from "better-auth/client/plugins";
import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/react";
import {
  type MemberRole,
  type Permission,
  hasPermission as checkPermission,
  isRoleHigherOrEqual,
  isRoleHigher,
  canManageMember,
  getAssignableRoles,
  canViewAllResources,
  getRoleDisplayName,
  getRoleDescription,
  toMemberRole,
} from "./permissions";
import type { auth } from "./auth";
import { resetSupportChat } from "@/app/(support)/lib/chatwoot";
import { forgetAllInviteKeys } from "@/app/(auth)/lib/invite-key-store";

// Define plugins array separately to work around TypeScript compatibility issues
const plugins = [
  adminClient(),
  magicLinkClient(),
  organizationClient(),
  /**
   * `onTwoFactorRedirect` is what turns a pending challenge into a page. Every sign-in path ends up
   * here — the plugin raises it for password sign-in, and `lib/auth.two-factor.ts` raises the same
   * flag for the rest — so the routing lives in one place instead of at each call site.
   *
   * Where the user was heading is kept across the challenge: the sign-in forms stash it, and the
   * challenge page reads it back.
   */
  twoFactorClient({
    onTwoFactorRedirect() {
      const returnUrl = typeof window !== "undefined" ? window.localStorage.getItem("returnUrl") : null;
      const query = returnUrl ? `?returnUrl=${encodeURIComponent(returnUrl)}` : "";
      window.location.href = `/login/two-factor${query}`;
    },
  }),
  passkeyClient(),
  customSessionClient<typeof auth>(),
];

export const authClient = createAuthClient({
  baseURL: process.env.NEXT_PUBLIC_APP_URL,
  plugins,
});

// Re-export permission utilities for client-side use
export {
  type MemberRole,
  type Permission,
  checkPermission as hasPermission,
  isRoleHigherOrEqual,
  isRoleHigher,
  canManageMember,
  getAssignableRoles,
  canViewAllResources,
  getRoleDisplayName,
  getRoleDescription,
  toMemberRole,
};

/**
 * Extended session type that includes custom fields from the customSession plugin.
 */
export interface ExtendedSession {
  user: {
    id: string;
    name: string;
    email: string;
    image?: string | null;
    createdAt: Date;
    updatedAt: Date;
    emailVerified: boolean;
  };
  session: {
    id: string;
    userId: string;
    expiresAt: Date;
    createdAt: Date;
    updatedAt: Date;
    activeOrganizationId?: string | null;
    userAgent?: string | null;
  };
  // Custom fields from customSession plugin. `memberRole` is the role in the ACTIVE organization
  // and is null when the user is not a member of it (removed, or the org is gone).
  memberRole: MemberRole | null;
  teamIds: string[];
}

/**
 * Typed wrapper around authClient.useSession that includes custom session fields.
 */
export function useSession() {
  const result = authClient.useSession();
  return {
    ...result,
    data: result.data as ExtendedSession | null,
  };
}

/**
 * Hook to check if the current user has a specific permission.
 */
export function usePermission(permission: Permission): boolean {
  const { data } = useSession();
  if (!data?.memberRole) return false;
  return checkPermission(data.memberRole, permission);
}

/** Sign out and land on `redirectTo` (the login page, unless a caller says otherwise). */
export const signOut = async (redirectTo = "/login") => {
  await authClient.signOut({
    fetchOptions: {
      onSuccess: () => {
        resetSupportChat();
        forgetAllInviteKeys();
        window.location.href = redirectTo;
      },
    },
  });
};

/**
 * Force refresh the current session to get updated user data.
 */
export const refreshSession = async () => {
  try {
    const response = await fetch("/api/profile/refresh-session", {
      method: "POST",
      cache: "no-store",
    });

    if (!response.ok) {
      throw new Error("Failed to refresh session");
    }

    const result = await response.json();
    window.dispatchEvent(new CustomEvent("session-refresh", { detail: result }));
    return result;
  } catch (error) {
    console.error("Error refreshing session:", error);
    throw error;
  }
};

export const { signIn, signUp } = authClient;
