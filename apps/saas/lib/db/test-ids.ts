/**
 * Deterministic test IDs for e2e testing.
 * Used by both seed script and e2e tests.
 */
export const TEST_IDS = {
  // System Admin (internal admin access)
  systemAdmin: "test-system-admin",
  systemAdminOrg: "test-system-admin-org",
  systemAdminTeam: "test-system-admin-team",
  systemAdminSubscription: "test-system-admin-subscription",

  // Organization
  org: "test-org",
  admin: "test-admin",
  // Read-only member of the Test Organization
  member: "test-member",
  /** An account that never set a name — a magic-link sign-up does not ask (T-73). */
  namelessMember: "test-member-nameless",
  teamA: "test-team-a",
  teamB: "test-team-b",
  subscription: "test-subscription",
  workspaceA: "test-workspace-a",
  workspaceB: "test-workspace-b",
  sandboxA: "test-sandbox-a",
  sandboxB: "test-sandbox-b",

  // Invitations
  invitationPending: "test-invitation-pending",
  invitationPendingForAccept: "test-invitation-pending-for-accept",
  invitationExpired: "test-invitation-expired",
  invitationAccepted: "test-invitation-accepted",

  // VMs
  vmA: "test-vm-a",
  vmB: "test-vm-b",
  vmMitm: "test-vm-mitm",
  vmConfigA: "test-vm-config-a",
  vmConfigB: "test-vm-config-b",

  // Events (sample activity for the dashboard)
  eventA: "test-event-a",
  eventB: "test-event-b",
  eventC: "test-event-c",
  eventD: "test-event-d",
  eventE: "test-event-e",
  eventF: "test-event-f",

  // Permission events (today's window — drives the WS3 metering Overview/sidebar)
  permissionEventApprovedToday1: "test-event-perm-approved-today-1",
  permissionEventApprovedToday2: "test-event-perm-approved-today-2",
  permissionEventApprovedToday3: "test-event-perm-approved-today-3",
  permissionEventDeniedToday1: "test-event-perm-denied-today-1",
  permissionEventCreatedToday1: "test-event-perm-created-today-1",

  // Permission requests (sample pending approvals)
  permissionRequestPayment: "test-perm-req-payment",
  permissionRequestDelete: "test-perm-req-delete",
  permissionRequestAccess: "test-perm-req-access",

  // App integrations (apps/saas/docs/features/integrations.md)
  connectorNotion: "test-connector-notion",
  connectorNotionAssignment: "test-connector-notion-on-a",

  // Security rules (the 6 design rules)
  securityRule1: "test-security-rule-1",
  securityRule2: "test-security-rule-2",
  securityRule3: "test-security-rule-3",
  securityRule4: "test-security-rule-4",
  securityRule5: "test-security-rule-5",
  securityRule6: "test-security-rule-6",

  // Individual Account
  soloOrg: "test-solo-org",
  soloOwner: "test-solo-owner",
  soloSubscription: "test-solo-subscription",
  soloTeam: "test-solo-team",
  soloWorkspace: "test-solo-workspace",
  soloSandbox: "test-solo-sandbox",
} as const;

export type TestIds = typeof TEST_IDS;
