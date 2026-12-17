import "dotenv/config";
import { eq, like } from "drizzle-orm";
import { db } from "./index";
import { user, organization, member, team, teamMember, invitation } from "./schema/auth";
import { subscription } from "./schema/payments";
import { workspace, sandbox } from "./schema/workbench";
import { vm, vmConfig, type VmSoftware } from "./schema/vm";
import { event } from "./schema/events";
import { agentActivity } from "./schema/activity";
import { permissionRequest, securityRule } from "./schema/permissions";
import { inboundChannelSetting } from "./schema/inbound";
import { connectorAssignment, connectorConnection } from "./schema/connectors";
import { orgBackupSettings } from "./schema/backups";
import { generateRecipientKeypair, recoveryKeyFingerprint, recoveryPublicKeys } from "@controlclaw/backup-envelope";
import crypto from "node:crypto";
import { TEST_IDS } from "./test-ids";

// Re-export for backwards compatibility
export { TEST_IDS } from "./test-ids";

/**
 * Seed script for testing.
 * Creates:
 * 1. Solo user account with organization, team, workspace, sandbox, and subscription
 * 2. System admin user
 */

async function seed() {
  console.log("Starting database seed...");

  try {
    // ============================================
    // 1. Solo User Account
    // ============================================

    // Create solo user
    await db
      .insert(user)
      .values({
        id: TEST_IDS.soloOwner,
        name: "Solo User",
        email: "owner@test.example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created solo user");

    // Create solo organization
    await db
      .insert(organization)
      .values({
        id: TEST_IDS.soloOrg,
        name: "Solo Organization",
        slug: "solo-org",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created solo organization");

    // Create solo member (owner role)
    await db
      .insert(member)
      .values({
        id: "test-solo-owner-membership",
        organizationId: TEST_IDS.soloOrg,
        userId: TEST_IDS.soloOwner,
        role: "owner",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created solo member");

    // Create default team for solo organization
    await db
      .insert(team)
      .values({
        id: TEST_IDS.soloTeam,
        name: "Default Team",
        organizationId: TEST_IDS.soloOrg,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created solo team");

    // Add solo owner to team
    await db
      .insert(teamMember)
      .values({
        id: "test-solo-owner-team",
        teamId: TEST_IDS.soloTeam,
        userId: TEST_IDS.soloOwner,
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created solo team member");

    // Create solo subscription
    await db
      .insert(subscription)
      .values({
        id: TEST_IDS.soloSubscription,
        referenceId: TEST_IDS.soloOrg,
        plan: "starter",
        status: "active",
        tokensUsage: 0,
        maxTokens: 100000,
        computeUsage: 0,
        maxCompute: 100,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created solo subscription");

    // Create workspace for solo user
    await db
      .insert(workspace)
      .values({
        id: TEST_IDS.soloWorkspace,
        organizationId: TEST_IDS.soloOrg,
        teamId: TEST_IDS.soloTeam,
        title: "My Workspace",
        archived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created solo workspace");

    // Create sandbox for solo workspace
    await db
      .insert(sandbox)
      .values({
        id: TEST_IDS.soloSandbox,
        number: 1,
        title: "Solo Sandbox",
        workspaceId: TEST_IDS.soloWorkspace,
        organizationId: TEST_IDS.soloOrg,
        externalId: "test-codesandbox-id",
        password: "sandbox-password",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created solo sandbox");

    // Update solo workspace with active sandbox ID
    await db.update(workspace).set({ activeSandboxId: TEST_IDS.soloSandbox }).where(eq(workspace.id, TEST_IDS.soloWorkspace));
    console.log("Updated solo workspace with active sandbox ID");

    // ============================================
    // 2. Organization with Admin User
    // ============================================

    // Create admin user
    await db
      .insert(user)
      .values({
        id: TEST_IDS.admin,
        name: "Org Admin",
        email: "admin@test.example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        role: "user",
      })
      .onConflictDoNothing();
    console.log("Created admin user");

    // Create organization
    await db
      .insert(organization)
      .values({
        id: TEST_IDS.org,
        name: "Test Organization",
        slug: "test-org",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created organization");

    // Create admin member
    await db
      .insert(member)
      .values({
        id: "test-admin-membership",
        organizationId: TEST_IDS.org,
        userId: TEST_IDS.admin,
        role: "admin",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created admin member");

    // Create teams
    const orgTeams = [
      {
        id: TEST_IDS.teamA,
        name: "Team A",
        organizationId: TEST_IDS.org,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: TEST_IDS.teamB,
        name: "Team B",
        organizationId: TEST_IDS.org,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    await db.insert(team).values(orgTeams).onConflictDoNothing();
    console.log("Created teams");

    // Add admin to teams
    const adminTeamMembers = [
      {
        id: "test-admin-team-a",
        teamId: TEST_IDS.teamA,
        userId: TEST_IDS.admin,
        createdAt: new Date(),
      },
      {
        id: "test-admin-team-b",
        teamId: TEST_IDS.teamB,
        userId: TEST_IDS.admin,
        createdAt: new Date(),
      },
    ];

    await db.insert(teamMember).values(adminTeamMembers).onConflictDoNothing();
    console.log("Created admin team members");

    // Create subscription
    await db
      .insert(subscription)
      .values({
        id: TEST_IDS.subscription,
        referenceId: TEST_IDS.org,
        // Must be a real plan slug — app/(agents)/lib/agent-quota.ts resolves this to the agent
        // allowance (Team = 5 included), and an unknown slug fails closed.
        plan: "team",
        status: "active",
        tokensUsage: 0,
        maxTokens: 1000000,
        computeUsage: 0,
        maxCompute: 1000,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created subscription");

    // Create workspaces
    const orgWorkspaces = [
      {
        id: TEST_IDS.workspaceA,
        organizationId: TEST_IDS.org,
        teamId: TEST_IDS.teamA,
        title: "Workspace A",
        archived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: TEST_IDS.workspaceB,
        organizationId: TEST_IDS.org,
        teamId: TEST_IDS.teamB,
        title: "Workspace B",
        archived: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    await db.insert(workspace).values(orgWorkspaces).onConflictDoNothing();
    console.log("Created workspaces");

    // Create sandboxes for workspaces
    const orgSandboxes = [
      {
        id: TEST_IDS.sandboxA,
        number: 1,
        title: "Sandbox A",
        workspaceId: TEST_IDS.workspaceA,
        organizationId: TEST_IDS.org,
        externalId: "test-codesandbox-id",
        password: "sandbox-password",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: TEST_IDS.sandboxB,
        number: 1,
        title: "Sandbox B",
        workspaceId: TEST_IDS.workspaceB,
        organizationId: TEST_IDS.org,
        externalId: "test-codesandbox-id",
        password: "sandbox-password",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    await db.insert(sandbox).values(orgSandboxes).onConflictDoNothing();
    console.log("Created sandboxes");

    // Update workspaces with active sandbox IDs
    await db.update(workspace).set({ activeSandboxId: TEST_IDS.sandboxA }).where(eq(workspace.id, TEST_IDS.workspaceA));
    await db.update(workspace).set({ activeSandboxId: TEST_IDS.sandboxB }).where(eq(workspace.id, TEST_IDS.workspaceB));
    console.log("Updated workspaces with active sandbox IDs");

    // ============================================
    // 2a. A read-only member, and the solo owner as a second owner of this org
    // ============================================

    // member@test.example.com: the "user" role. Sees the console, the agents, the activity feed
    // and the request queue; changes nothing.
    await db
      .insert(user)
      .values({
        id: TEST_IDS.member,
        name: "Org Member",
        email: "member@test.example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        role: "user",
      })
      .onConflictDoNothing();

    // A real account that never set a name. A magic-link sign-up never asks, so `name` is the
    // empty string rather than null, which is what made the console greet somebody with
    // "Welcome" and nothing after it, next to an avatar with no initials (T-73).
    await db
      .insert(user)
      .values({
        id: TEST_IDS.namelessMember,
        name: "",
        email: "nameless@test.example.com",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
        role: "user",
      })
      .onConflictDoNothing();

    await db
      .insert(member)
      .values({
        id: "test-member-nameless-membership",
        organizationId: TEST_IDS.org,
        userId: TEST_IDS.namelessMember,
        role: "member",
        createdAt: new Date(),
      })
      .onConflictDoNothing();

    await db
      .insert(member)
      .values({
        id: "test-member-membership",
        organizationId: TEST_IDS.org,
        userId: TEST_IDS.member,
        role: "member",
        createdAt: new Date(),
      })
      .onConflictDoNothing();

    await db
      .insert(teamMember)
      .values({
        id: "test-member-team-a",
        teamId: TEST_IDS.teamA,
        userId: TEST_IDS.member,
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created member user (member@test.example.com)");

    // The solo owner belongs to Test Organization as well, so the org switcher has two entries —
    // their own empty organization and this one, which has agents, a firewall and activity.
    await db
      .insert(member)
      .values({
        id: "test-solo-owner-in-org",
        organizationId: TEST_IDS.org,
        userId: TEST_IDS.soloOwner,
        role: "owner",
        createdAt: new Date(),
      })
      .onConflictDoNothing();

    await db
      .insert(teamMember)
      .values({
        id: "test-solo-owner-team-a",
        teamId: TEST_IDS.teamA,
        userId: TEST_IDS.soloOwner,
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Added the solo owner to Test Organization (second org for the switcher)");

    // Create invitations for testing
    const testInvitationIds = [
      TEST_IDS.invitationPending,
      TEST_IDS.invitationPendingForAccept,
      TEST_IDS.invitationExpired,
      TEST_IDS.invitationAccepted,
    ];
    for (const id of testInvitationIds) {
      await db.delete(invitation).where(eq(invitation.id, id));
    }

    const testInvitations = [
      {
        id: TEST_IDS.invitationPending,
        organizationId: TEST_IDS.org,
        email: "pending@test.example.com",
        role: "admin",
        teamId: TEST_IDS.teamA,
        status: "pending" as const,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        inviterId: TEST_IDS.admin,
        createdAt: new Date(),
      },
      {
        id: TEST_IDS.invitationPendingForAccept,
        organizationId: TEST_IDS.org,
        email: "accept-test@test.example.com",
        role: "admin",
        teamId: TEST_IDS.teamA,
        status: "pending" as const,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        inviterId: TEST_IDS.admin,
        createdAt: new Date(),
      },
      {
        id: TEST_IDS.invitationExpired,
        organizationId: TEST_IDS.org,
        email: "expired@test.example.com",
        role: "admin",
        teamId: TEST_IDS.teamB,
        status: "pending" as const,
        expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        inviterId: TEST_IDS.admin,
        createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
      },
      {
        id: TEST_IDS.invitationAccepted,
        organizationId: TEST_IDS.org,
        email: "accepted@test.example.com",
        role: "admin",
        teamId: TEST_IDS.teamA,
        status: "accepted" as const,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        inviterId: TEST_IDS.admin,
        createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
      },
    ];

    await db.insert(invitation).values(testInvitations);
    console.log("Created test invitations (pending, expired, accepted)");

    // ============================================
    // 2b. Test VMs with keypairs
    // ============================================

    function generateTestKeypair() {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      return { publicKey, privateKey };
    }

    // Boot history for the two agent boxes: the system admin panel's agent timeline is built
    // from `vm.createdAt`, the last provisioning report and the `vm.ready` event, so the seed
    // gives both boxes a plausible one (a four-minute boot) instead of a bare "created" line.
    const DAY_MS = 24 * 60 * 60 * 1000;
    const vmACreatedAt = new Date(Date.now() - DAY_MS);
    const vmAReadyAt = new Date(vmACreatedAt.getTime() + 4 * 60_000 + 58_000);
    const vmBCreatedAt = new Date(Date.now() - 2 * DAY_MS);
    const vmBReadyAt = new Date(vmBCreatedAt.getTime() + 7 * 60_000 + 12_000);

    // What a box reports about its software (docs/features/agent-settings.md). Seeded so the
    // Software section has something to show locally; scripts/dev-fake-mitm-box.ts keeps the
    // proxy row's up to date once it is running.
    const seedSoftware = (over: Partial<VmSoftware> = {}): VmSoftware => ({
      agent: { version: "0.1.0", commit: "6297c00", builtAt: "2026-09-18T09:12:00Z" },
      release: {
        commit: "8ae4a29406707fc8510c7027356e374a3b19f1c1",
        commitDate: "2026-09-19T08:11:00Z",
        installedAt: "2026-09-19T09:02:44Z",
        version: "1.0.0",
      },
      openclaw: "2026.9.14",
      ...over,
    });
    const softwareAt = new Date("2026-09-19T09:02:44Z");

    const vmAKeys = generateTestKeypair();
    const vmASaasKeys = generateTestKeypair();
    const vmBKeys = generateTestKeypair();
    const vmBSaasKeys = generateTestKeypair();
    const vmMitmKeys = generateTestKeypair();
    const vmMitmSaasKeys = generateTestKeypair();

    await db
      .insert(vm)
      .values([
        {
          id: TEST_IDS.vmA,
          organizationId: TEST_IDS.org,
          name: "test-server-1",
          provider: "hetzner",
          role: "openclaw",
          status: "running",
          ramGb: 4,
          zone: "eu",
          // The Hetzner location (T-87). The org's boxes share one private network, so they are all
          // in one network zone; eu-central has three cities and this org uses two of them.
          internalZone: "nbg1",
          serverType: "cx23",
          // The real disk (T-90). `cx23` is 40 GB, and a resize never changes it — so this is also
          // the number that decides which sizes this box could ever be moved to.
          diskGb: 40,
          hetznerServerId: 12345,
          hetznerVolumeId: 67890,
          ipv4: "1.2.3.4",
          software: seedSoftware(),
          softwareAt,
          vmPublicKey: vmAKeys.publicKey,
          vmPrivateKey: vmAKeys.privateKey,
          saasPublicKey: vmASaasKeys.publicKey,
          saasPrivateKey: vmASaasKeys.privateKey,
          provision: { stage: "done", at: new Date(vmAReadyAt.getTime() - 12_000).toISOString(), task: "Start the OpenClaw service", rc: 0 },
          createdAt: vmACreatedAt,
          updatedAt: new Date(),
        },
        {
          // Left with no `software` on purpose: a box created before versions were tracked, so
          // its settings page shows the "Not reported" copy without having to break a seed.
          id: TEST_IDS.vmB,
          organizationId: TEST_IDS.org,
          name: "test-server-2",
          provider: "hetzner",
          role: "openclaw",
          status: "off",
          ramGb: 8,
          zone: "eu",
          internalZone: "hel1",
          serverType: "cx33",
          diskGb: 80,
          hetznerServerId: 12346,
          hetznerVolumeId: 67891,
          ipv4: "5.6.7.8",
          vmPublicKey: vmBKeys.publicKey,
          vmPrivateKey: vmBKeys.privateKey,
          saasPublicKey: vmBSaasKeys.publicKey,
          saasPrivateKey: vmBSaasKeys.privateKey,
          provision: { stage: "done", at: new Date(vmBReadyAt.getTime() - 20_000).toISOString(), task: "Start the OpenClaw service", rc: 0 },
          createdAt: vmBCreatedAt,
          updatedAt: new Date(),
        },
        {
          // The org proxy box: makes the Test Organization's firewall read as "active". Its
          // heartbeat columns stay null on purpose (the Firewall page says "not reporting");
          // run scripts/dev-fake-mitm-box.ts to make it live and exercise the controls.
          //
          // The org has a `team` subscription (30M included tokens), this box and two agents with
          // no credentials — the shape of a brand-new organisation. With the fake firewall and
          // scripts/dev-fake-ai-gateway.ts both running, it provisions its included AI tokens on
          // the next beat and both agents come up on Kimi.
          id: TEST_IDS.vmMitm,
          organizationId: TEST_IDS.org,
          name: "test-proxy",
          provider: "hetzner",
          role: "mitm",
          status: "running",
          ramGb: 4,
          zone: "eu",
          // The firewall is the box that owns the network, so its location is what pins the org's
          // zone; the agents above are both in it.
          internalZone: "nbg1",
          serverType: "cx23",
          diskGb: 40,
          hetznerServerId: 12347,
          ipv4: "9.10.11.12",
          privateIp: "10.0.0.2",
          // No `openclaw`: a firewall box does not run one.
          software: seedSoftware({ openclaw: null, agent: { version: "0.1.0", commit: "5ab21ff", builtAt: "2026-09-12T14:03:00Z" } }),
          softwareAt,
          vmPublicKey: vmMitmKeys.publicKey,
          vmPrivateKey: vmMitmKeys.privateKey,
          saasPublicKey: vmMitmSaasKeys.publicKey,
          saasPrivateKey: vmMitmSaasKeys.privateKey,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ])
      .onConflictDoNothing();
    console.log("Created test VMs");

    // A recovery key for the Test Organization, as onboarding would have saved it before its first
    // agent (docs/features/disk-encryption.md#making-the-recovery-key). Without one the org has a
    // firewall and no key, so New agent is refused and sends you to Backups. Only the public halves
    // are stored, as always; the secret is thrown away here, so this key opens nothing.
    {
      const kp = await generateRecipientKeypair();
      const pub = await recoveryPublicKeys(kp.secretKey);
      await db
        .insert(orgBackupSettings)
        .values({
          organizationId: TEST_IDS.org,
          enabled: true,
          recoveryPublicKey: kp.publicKey,
          recoverySigningPublicKey: pub.signingPublicKey,
          recoveryFingerprint: kp.fingerprint,
          recoveryControlFingerprint: await recoveryKeyFingerprint({ publicKey: kp.publicKey, signingPublicKey: pub.signingPublicKey }),
          recoveryTofu: true,
          recoveryAwaitingFirewall: true,
          recoverySetAt: new Date(),
        })
        .onConflictDoNothing();
      console.log("Created the test org's recovery key");
    }

    await db
      .insert(vmConfig)
      .values([
        {
          id: TEST_IDS.vmConfigA,
          vmId: TEST_IDS.vmA,
          tailscaleEnabled: false,
          browserStreamEnabled: false,
          metadata: { template: "support", channels: ["web", "telegram"], displayName: "Acme Support Bot" },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: TEST_IDS.vmConfigB,
          vmId: TEST_IDS.vmB,
          tailscaleEnabled: false,
          browserStreamEnabled: false,
          metadata: { template: "ops", channels: ["slack"], displayName: "Ops Runner" },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ])
      .onConflictDoNothing();
    console.log("Created test VM configs");

    // ============================================
    // 2c. Sample events for the test org (dashboard activity feed)
    // ============================================

    const now = Date.now();
    const minutes = (n: number) => new Date(now - n * 60 * 1000);
    const hours = (n: number) => new Date(now - n * 60 * 60 * 1000);
    const days = (n: number) => new Date(now - n * 24 * 60 * 60 * 1000);

    const sampleEvents = [
      {
        id: TEST_IDS.eventA,
        type: "vm.start",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: { vmId: TEST_IDS.vmA, name: "test-server-1" },
        createdAt: minutes(5),
      },
      {
        id: TEST_IDS.eventB,
        type: "vm.stop",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: { vmId: TEST_IDS.vmB, name: "test-server-2" },
        createdAt: hours(1),
      },
      {
        id: TEST_IDS.eventC,
        type: "vm.restart",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: { vmId: TEST_IDS.vmA, name: "test-server-1" },
        createdAt: hours(3),
      },
      {
        id: TEST_IDS.eventD,
        type: "vm.start",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: { vmId: TEST_IDS.vmB, name: "test-server-2" },
        createdAt: hours(8),
      },
      {
        id: TEST_IDS.eventE,
        type: "vm.create",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: { vmId: TEST_IDS.vmA, name: "test-server-1" },
        createdAt: days(1),
      },
      {
        id: TEST_IDS.eventF,
        type: "vm.create",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: { vmId: TEST_IDS.vmB, name: "test-server-2" },
        createdAt: days(2),
      },
    ];

    // The boot timeline's "reported ready" step, and what the overview measures boot times over.
    const readyEvents = [
      { id: "test-event-ready-a", type: "vm.ready", organizationId: TEST_IDS.org, actorUserId: null, payload: { vmId: TEST_IDS.vmA }, createdAt: vmAReadyAt },
      { id: "test-event-ready-b", type: "vm.ready", organizationId: TEST_IDS.org, actorUserId: null, payload: { vmId: TEST_IDS.vmB }, createdAt: vmBReadyAt },
    ];

    // A name recreated five times this week. No box exists for it any more (deleting an agent
    // removes the row) but the certificate allowance is spent, which is exactly the case the
    // admin panel warns about — and what makes the overview's "near the certificate limit" count
    // and its filtered list show something in development.
    const certBurnEvents = Array.from({ length: 5 }, (_, i) => ({
      id: `test-event-cert-burn-${i}`,
      type: "vm.create",
      organizationId: TEST_IDS.org,
      actorUserId: TEST_IDS.admin,
      payload: { vmId: `test-vm-retired-${i}`, name: "test-server-1" },
      createdAt: days(6 - i),
    }));

    await db
      .insert(event)
      .values([...sampleEvents, ...readyEvents, ...certBurnEvents])
      .onConflictDoNothing();
    console.log("Created sample events");

    // Permission events anchored to today's UTC window so the WS3 metering
    // surfaces (Overview + sidebar Firewall usage) show non-zero data regardless
    // of what time of day the seed runs.
    const todayUtcAt = (h: number, m = 0) => {
      const d = new Date();
      d.setUTCHours(h, m, 0, 0);
      return d;
    };
    const permissionEvents = [
      {
        id: TEST_IDS.permissionEventApprovedToday1,
        type: "permission.approved",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: {
          id: "test-perm-evt-approved-1",
          kind: "tool_call",
          title: "Run shell: ls -la",
          auto: true,
          matchedRuleId: TEST_IDS.securityRule3,
        },
        createdAt: todayUtcAt(8, 5),
      },
      {
        id: TEST_IDS.permissionEventApprovedToday2,
        type: "permission.approved",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: {
          id: "test-perm-evt-approved-2",
          kind: "tool_call",
          title: "Read file: README.md",
          auto: true,
          matchedRuleId: TEST_IDS.securityRule3,
        },
        createdAt: todayUtcAt(9, 30),
      },
      {
        id: TEST_IDS.permissionEventApprovedToday3,
        type: "permission.approved",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: {
          id: "test-perm-evt-approved-3",
          kind: "tool_call",
          title: "HTTP GET https://api.example.com/status",
          auto: false,
          matchedRuleId: null,
        },
        createdAt: todayUtcAt(11, 15),
      },
      {
        id: TEST_IDS.permissionEventDeniedToday1,
        type: "permission.denied",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: {
          id: "test-perm-evt-denied-1",
          kind: "tool_call",
          title: "Exfiltrate secrets via curl",
          auto: true,
          matchedRuleId: TEST_IDS.securityRule3,
        },
        createdAt: todayUtcAt(10, 45),
      },
      {
        id: TEST_IDS.permissionEventCreatedToday1,
        type: "permission.created",
        organizationId: TEST_IDS.org,
        actorUserId: TEST_IDS.admin,
        payload: {
          id: "test-perm-evt-created-1",
          kind: "payment",
          title: "Charge customer card",
          auto: false,
          matchedRuleId: null,
        },
        createdAt: todayUtcAt(12, 0),
      },
    ];

    await db.insert(event).values(permissionEvents).onConflictDoNothing();
    console.log("Created sample permission events (today)");

    // ============================================
    // 2c-bis. Sample network activity (what the org proxy ships) for the Activity page
    // ============================================
    const net = (
      n: number,
      status: "allowed" | "blocked" | "asked",
      method: string,
      host: string,
      path: string,
      statusCode: number | null,
      rule: string | null,
      h: number,
      m: number,
      vmId: string = TEST_IDS.vmA,
    ) => ({
      id: `test-activity-${n}`,
      organizationId: TEST_IDS.org,
      vmId,
      source: "egress",
      status,
      occurredAt: todayUtcAt(h, m),
      summary: `${method} ${host}${path === "/" ? "" : path}`,
      detail: { host, method, path, statusCode, rule, permissionId: null, durationMs: 40 + n * 7, bytesIn: 512 * n, bytesOut: 128, swapped: [], proxyVmId: "test-mitm" },
      dedupeKey: `egress:seed-${n}`,
    });
    await db
      .insert(agentActivity)
      .values([
        net(1, "allowed", "POST", "api.anthropic.com", "/v1/messages", 200, null, 9, 2),
        net(2, "allowed", "GET", "api.github.com", "/repos/acme/site/issues", 200, "github-readonly", 9, 3),
        net(3, "blocked", "POST", "api.github.com", "/repos/acme/site/issues", 403, "github-readonly", 9, 3),
        net(4, "allowed", "GET", "api.stripe.com", "/v1/customers", 200, "stripe-readonly", 9, 10, TEST_IDS.vmB),
        net(5, "asked", "POST", "api.stripe.com", "/v1/charges", 451, "stripe-charges-ask", 9, 11, TEST_IDS.vmB),
        net(6, "blocked", "GET", "pastebin.com", "/raw/x1y2z3", 403, "no-paste-sites", 10, 30),
        net(7, "allowed", "POST", "api.anthropic.com", "/v1/messages", 200, null, 11, 15),
        net(8, "allowed", "GET", "slack.com", "/api/conversations.history", 429, null, 11, 16),
      ])
      .onConflictDoNothing();
    console.log("Created sample network activity (today)");

    // ============================================
    // 2d. Sample pending permission requests for the test org
    // ============================================

    const samplePermissionRequests = [
      {
        id: TEST_IDS.permissionRequestPayment,
        organizationId: TEST_IDS.org,
        vmId: TEST_IDS.vmA,
        actorUserId: TEST_IDS.admin,
        kind: "payment",
        title: "Charge $42.00 to customer card ending 4242",
        detail: [
          ["Function", "stripe.charge"],
          ["Amount", "$42.00 USD"],
          ["Customer", "cus_NfYa6...4242"],
        ] as Array<[string, string]>,
        rule: "payments > $10",
        status: "pending",
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
        createdAt: minutes(3),
        updatedAt: minutes(3),
      },
      {
        id: TEST_IDS.permissionRequestDelete,
        organizationId: TEST_IDS.org,
        vmId: TEST_IDS.vmA,
        actorUserId: TEST_IDS.admin,
        kind: "delete",
        title: "Delete 1,284 rows from production users table",
        detail: [
          ["Function", "db.users.delete"],
          ["Where", "last_login < 2024-01-01"],
          ["Rows", "1,284"],
        ] as Array<[string, string]>,
        rule: "destructive DB ops",
        status: "pending",
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
        createdAt: minutes(8),
        updatedAt: minutes(8),
      },
      {
        id: TEST_IDS.permissionRequestAccess,
        organizationId: TEST_IDS.org,
        vmId: TEST_IDS.vmB,
        actorUserId: TEST_IDS.admin,
        kind: "access",
        title: "Access internal pricing tables",
        detail: [
          ["Schema", "pricing"],
          ["Tables", "tiers, discounts"],
        ] as Array<[string, string]>,
        rule: "restricted schemas",
        status: "pending",
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        createdAt: minutes(22),
        updatedAt: minutes(22),
      },
    ];

    await db.insert(permissionRequest).values(samplePermissionRequests).onConflictDoNothing();
    console.log("Created sample permission requests");

    // ============================================
    // 2e. Security rules the organisation wrote itself. The two always-on ones are not here:
    // they are `CORE_SECURITY_RULES`, rendered by the page for every org (T-73).
    // ============================================

    const sampleSecurityRules = [
      {
        id: TEST_IDS.securityRule3,
        organizationId: TEST_IDS.org,
        name: "Large payments",
        description: "Human approval required before sending funds.",
        condDisplay: "amount > $1,000",
        enabled: true,
        locked: false,
        priority: 30,
        kinds: ["payment"] as string[],
        titleLike: null,
        vmId: null,
        effect: "ask",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: TEST_IDS.securityRule4,
        organizationId: TEST_IDS.org,
        name: "Destructive deletes",
        description: "Confirm before irreversible data removal.",
        condDisplay: "delete / drop / bulk-remove",
        enabled: true,
        locked: false,
        priority: 40,
        kinds: ["delete"] as string[],
        titleLike: null,
        vmId: null,
        effect: "ask",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: TEST_IDS.securityRule5,
        organizationId: TEST_IDS.org,
        name: "New data sources",
        description: "Approve before the agent reaches a new system.",
        condDisplay: "connect to unseen host",
        enabled: true,
        locked: false,
        priority: 50,
        kinds: ["access"] as string[],
        titleLike: null,
        vmId: null,
        effect: "ask",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: TEST_IDS.securityRule6,
        organizationId: TEST_IDS.org,
        name: "Off-hours sends",
        description: "Optionally hold outbound messages overnight.",
        condDisplay: "messages 10pm–6am",
        enabled: false,
        locked: false,
        priority: 60,
        kinds: ["other"] as string[],
        titleLike: null,
        vmId: null,
        effect: "allow",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    await db.insert(securityRule).values(sampleSecurityRules).onConflictDoNothing();
    console.log("Created sample security rules");

    // Inbound channels: enable the four channels the design defaults to "Connected".
    // Slack + REST API have no row → registry merge renders them as disabled.
    const sampleInboundChannels = [
      {
        id: "test-inbound-web",
        organizationId: TEST_IDS.org,
        channelKey: "web",
        enabled: true,
        sub: "support.example.com",
      },
      {
        id: "test-inbound-telegram",
        organizationId: TEST_IDS.org,
        channelKey: "telegram",
        enabled: true,
        sub: "@AcmeSupportBot",
      },
      {
        id: "test-inbound-whatsapp",
        organizationId: TEST_IDS.org,
        channelKey: "whatsapp",
        enabled: true,
        sub: "+1 (555) 0142",
      },
      {
        id: "test-inbound-email",
        organizationId: TEST_IDS.org,
        channelKey: "email",
        enabled: true,
        sub: "support@acme.com",
      },
    ];

    await db.insert(inboundChannelSetting).values(sampleInboundChannels).onConflictDoNothing();
    console.log("Created sample inbound channels");

    // App integrations: one connected app on the first agent, so the Integrations page and an
    // agent's Integrations tab have something in them without a real firewall. The runtime id is
    // what `scripts/dev-fake-mitm-box.ts` keys its in-memory connector store on.
    await db
      .insert(connectorConnection)
      .values({
        id: TEST_IDS.connectorNotion,
        organizationId: TEST_IDS.org,
        runtimeId: "seed-runtime-notion",
        runtimeAlias: "default",
        service: "notion",
        authType: "api_key",
        label: "Acme workspace",
        accountLabel: "Acme (Notion)",
        state: "active",
      })
      .onConflictDoNothing();
    await db
      .insert(connectorAssignment)
      .values({
        id: TEST_IDS.connectorNotionAssignment,
        organizationId: TEST_IDS.org,
        vmId: TEST_IDS.vmA,
        connectionId: TEST_IDS.connectorNotion,
        state: "active",
      })
      .onConflictDoNothing();
    console.log("Created a sample app connection");

    // ============================================
    // 3. System Admin User
    // ============================================

    // Create the system owner (user.role, see lib/system-role.ts): the /admin panel
    await db
      .insert(user)
      .values({
        id: TEST_IDS.systemAdmin,
        name: "System Admin",
        email: "sysadmin@example.com",
        emailVerified: true,
        role: "owner",
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created system admin user");

    // Create organization for system admin (required by the app)
    await db
      .insert(organization)
      .values({
        id: TEST_IDS.systemAdminOrg,
        name: "System Admin",
        slug: "system-admin",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created system admin organization");

    // Create member (owner role within their org)
    await db
      .insert(member)
      .values({
        id: "test-system-admin-membership",
        organizationId: TEST_IDS.systemAdminOrg,
        userId: TEST_IDS.systemAdmin,
        role: "owner",
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created system admin member");

    // Create default team for system admin
    await db
      .insert(team)
      .values({
        id: TEST_IDS.systemAdminTeam,
        name: "Default Team",
        organizationId: TEST_IDS.systemAdminOrg,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created system admin team");

    // Add system admin to team
    await db
      .insert(teamMember)
      .values({
        id: "test-system-admin-team-member",
        teamId: TEST_IDS.systemAdminTeam,
        userId: TEST_IDS.systemAdmin,
        createdAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created system admin team member");

    // Create subscription for system admin
    await db
      .insert(subscription)
      .values({
        id: TEST_IDS.systemAdminSubscription,
        referenceId: TEST_IDS.systemAdminOrg,
        plan: "admin",
        status: "active",
        tokensUsage: 0,
        maxTokens: 10000000,
        computeUsage: 0,
        maxCompute: 10000,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
    console.log("Created system admin subscription");

    // The console tour is for a brand-new owner coming out of onboarding. Seeded accounts have
    // already "seen" it, so it never covers the console during e2e runs or local poking about.
    await db
      .update(user)
      .set({ preferences: { tour: { step: 0, completedAt: new Date().toISOString() } } })
      .where(like(user.id, "test-%"));
    console.log("Marked the console tour as seen for the seeded users");

    console.log("\nDatabase seed completed successfully!");
    console.log("\nTest Accounts:");
    console.log("  System Admin:");
    console.log("    - sysadmin@example.com (system owner, access /admin)");
    console.log("  Test Organization:");
    console.log("    - Owner:  owner@test.example.com (also owns Solo Organization)");
    console.log("    - Admin:  admin@test.example.com");
    console.log("    - Member: member@test.example.com (read-only)");
    console.log("  Solo Organization:");
    console.log("    - Owner: owner@test.example.com");
  } catch (error) {
    console.error("Error seeding database:", error);
    throw error;
  }
}

// Run seed if called directly
if (require.main === module) {
  seed()
    .then(() => {
      console.log("Seed script completed");
      process.exit(0);
    })
    .catch((error) => {
      console.error("Seed script failed:", error);
      process.exit(1);
    });
}

export default seed;
