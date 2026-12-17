/**
 * Role-based permissions system.
 *
 * Role hierarchy: owner > admin > member
 * - Owner: full organization control — billing, members, roles, every operation
 * - Admin: everything except organization-level settings and role changes
 * - Member: read-only. Sees the console, the agents, the activity feed and the request queue,
 *   and can open an agent's UI. Cannot change providers, channels, firewall, egress or security
 *   rules, cannot manage members or billing, and cannot create, start, stop or destroy agents.
 */

// Member roles supported by the system
export type MemberRole = "owner" | "admin" | "member";

// All available permissions
export type Permission = keyof typeof permissions;

/**
 * Permission definitions mapping permission names to allowed roles.
 */
export const permissions = {
  // Organization-level permissions
  manageOrganization: ["owner"],
  manageBilling: ["owner", "admin"],
  viewOrganizationSettings: ["owner", "admin"],
  // Renaming the organization (Settings → Organization). Admins may do it too: the name is a
  // label, it changes no access, and the slug and every URL stay the same.
  renameOrganization: ["owner", "admin"],

  // Team management permissions
  manageTeams: ["owner", "admin"],
  viewAllTeams: ["owner", "admin"],
  viewOwnTeams: ["owner", "admin", "member"],

  // Member management permissions
  inviteMembers: ["owner", "admin"],
  viewAllMembers: ["owner", "admin"],
  viewTeamMembers: ["owner", "admin"],
  editMemberRole: ["owner"],
  removeMember: ["owner", "admin"],

  // Workspace/Workbench permissions
  viewAllWorkspaces: ["owner", "admin"],
  viewTeamWorkspaces: ["owner", "admin", "member"],
  useWorkbench: ["owner", "admin", "member"],

  // Console — what a member can still see
  viewConsole: ["owner", "admin", "member"],
  viewAgents: ["owner", "admin", "member"],
  viewActivity: ["owner", "admin", "member"],
  viewRequests: ["owner", "admin", "member"],
  openAgent: ["owner", "admin", "member"],
  // What a person asked an agent: the request in Doing now and the run titles (its first line) on
  // the timeline, the Agents list and the Overview cards. Members see that an agent is busy, and
  // for how long, but not the text (owner decision, 2026-10-24).
  viewAgentRequestText: ["owner", "admin"],
  // The bug reports agents filed with ControlClaw and our replies (docs/features/bug-reports.md):
  // an agent's words, which may quote what it was doing, so not members.
  viewBugReports: ["owner", "admin"],

  // Connected apps (MCP clients): anyone sees and disconnects their own; owners and admins can see
  // and disconnect everyone's connections to the organization (docs/plans/controlplane-mcp.md §2.5).
  manageMcpConnections: ["owner", "admin"],

  // Agent lifecycle: create, destroy, start/stop the OpenClaw process, pause/resume the box.
  manageAgents: ["owner", "admin"],

  // Settings pages visibility
  viewTeamsPage: ["owner", "admin"],
  viewMembersPage: ["owner", "admin"],
  viewBillingPage: ["owner", "admin"],
  manageSecretsPage: ["owner", "admin"],
  resolvePermissionRequest: ["owner", "admin"],
  manageSecurityRules: ["owner", "admin"],
  manageInboundChannels: ["owner", "admin"],
  manageIntegrations: ["owner", "admin"],
  manageEgressRules: ["owner", "admin"],
  manageFirewall: ["owner", "admin"],
  manageChannels: ["owner", "admin"],
  manageLlm: ["owner", "admin"],
  // Tailscale: putting an agent box on the organisation's own tailnet, with a shell on it. Sits
  // with the other firewall-mediated changes — it is a network change, and the code that confirms
  // it goes over a channel like every other one.
  manageTailscale: ["owner", "admin"],
  // Paired devices (docs/features/mac-app.md): approving one lets the OpenClaw Mac app drive the
  // agent, which is operator access, so it sits with the other firewall-mediated changes. Members
  // read the list — seeing which devices can reach an agent is not a change — but cannot alter it.
  manageAgentDevices: ["owner", "admin"],
  viewAgentDevices: ["owner", "admin", "member"],
  // Backups: owners and admins take, restore and download them and set the recovery key; members
  // read the list. A restore overwrites an agent's files, so it sits with the other write actions.
  manageBackups: ["owner", "admin"],
  viewBackups: ["owner", "admin", "member"],
  // Rescue shell access (docs/features/shell-access.md): owners and admins may let ControlClaw
  // support into a box for a bounded window; members read the record of who was let in and when.
  // Letting somebody onto the machine is the largest thing this product can be asked to do, so it
  // sits with the write actions and never with `openAgent`.
  manageShellAccess: ["owner", "admin"],
  viewShellAccess: ["owner", "admin", "member"],
  // The kill switch (docs/features/kill-switch.md): stopping every agent, or one of them, and
  // lifting it again. With the other write actions rather than on its own: it is the emergency
  // version of `manageAgents`, and an admin who may destroy an agent may certainly stop one.
  // Members see the state everywhere it is shown — an agent that is cut off is not a detail to
  // hide from the people using it — but cannot work the switch.
  manageKillSwitch: ["owner", "admin"],
  // Security → Devices (docs/plans/browser-enrollment.md): the browsers the firewall signs in to
  // the organization's agents, and removing them. Removing only takes access away, but the list
  // names people and where they sign in from, so it is not a member's page.
  manageBrowsers: ["owner", "admin"],
  // Team chat (docs/features/team-chat.md): everyone in the organization may open it and talk to
  // the agents there, as they may open an agent. Turning it on or off is `manageFirewall`.
  openTeamChat: ["owner", "admin", "member"],
} as const;

/**
 * Role hierarchy for comparison operations.
 * Higher number = more permissions.
 */
export const roleHierarchy: Record<MemberRole, number> = {
  owner: 3,
  admin: 2,
  member: 1,
};

/** The least privileged role — what an unknown or missing role falls back to. */
export const LEAST_PRIVILEGED_ROLE: MemberRole = "member";

/**
 * Check if a role has a specific permission.
 */
export function hasPermission(role: MemberRole, permission: Permission): boolean {
  const allowedRoles = permissions[permission] as readonly string[];
  return allowedRoles.includes(role);
}

/**
 * Check if role1 is higher than or equal to role2 in the hierarchy.
 */
export function isRoleHigherOrEqual(role1: MemberRole, role2: MemberRole): boolean {
  return roleHierarchy[role1] >= roleHierarchy[role2];
}

/**
 * Check if role1 is strictly higher than role2 in the hierarchy.
 */
export function isRoleHigher(role1: MemberRole, role2: MemberRole): boolean {
  return roleHierarchy[role1] > roleHierarchy[role2];
}

/**
 * Get the display name for a role.
 */
export function getRoleDisplayName(role: MemberRole): string {
  const displayNames: Record<MemberRole, string> = {
    owner: "Owner",
    admin: "Admin",
    member: "Member",
  };
  return displayNames[role] || role;
}

/**
 * One line per role for the invite dialog and the roles table in the docs.
 */
export function getRoleDescription(role: MemberRole): string {
  const descriptions: Record<MemberRole, string> = {
    owner: "Full control, including billing and roles",
    admin: "Everything except organization settings and roles",
    member: "Read-only: the console, agents and requests",
  };
  return descriptions[role] || "";
}

/**
 * Roles a user with the given role can hand out — their own and everything below it. An admin
 * invites admins and members; a member invites nobody.
 */
export function getAssignableRoles(role: MemberRole): MemberRole[] {
  if (!hasPermission(role, "inviteMembers")) return [];
  const allRoles: MemberRole[] = ["owner", "admin", "member"];
  return allRoles.filter((r) => isRoleHigherOrEqual(role, r));
}

/**
 * Can `actorRole` act on a member who holds `targetRole` (change their role, remove them)?
 * An admin manages admins and members but never an owner.
 */
export function canManageMember(actorRole: MemberRole, targetRole: MemberRole): boolean {
  if (!hasPermission(actorRole, "removeMember")) return false;
  return isRoleHigherOrEqual(actorRole, targetRole);
}

/**
 * Check if a role can view all resources (not team-scoped).
 */
export function canViewAllResources(role: MemberRole): boolean {
  return role === "owner" || role === "admin";
}

/**
 * Validate if a string is a valid MemberRole.
 */
export function isValidRole(role: string | null | undefined): role is MemberRole {
  return role === "owner" || role === "admin" || role === "member";
}

/**
 * Coerce whatever the database holds into a role, defaulting to the least privileged one.
 */
export function toMemberRole(role: string | null | undefined): MemberRole {
  return isValidRole(role) ? role : LEAST_PRIVILEGED_ROLE;
}

/**
 * Get the default role for new members.
 */
export function getDefaultRole(): MemberRole {
  return "member";
}
