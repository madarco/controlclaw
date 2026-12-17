/**
 * Unit tests for the role/permission rules (no DB, no session).
 * Run: npx tsx lib/permissions.test.ts
 */
import assert from "node:assert/strict";
import {
  canManageMember,
  getAssignableRoles,
  getDefaultRole,
  hasPermission,
  isRoleHigher,
  isValidRole,
  permissions,
  toMemberRole,
  type MemberRole,
  type Permission,
} from "./permissions";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

t("member is a role, and the default for a new invitation", () => {
  assert.equal(isValidRole("member"), true);
  assert.equal(getDefaultRole(), "member");
  assert.equal(isRoleHigher("owner", "admin"), true);
  assert.equal(isRoleHigher("admin", "member"), true);
  assert.equal(isRoleHigher("member", "member"), false);
});

t("an unknown or missing role falls back to the least privileged one", () => {
  assert.equal(toMemberRole("owner"), "owner");
  assert.equal(toMemberRole("merchant"), "member");
  assert.equal(toMemberRole(null), "member");
  assert.equal(toMemberRole(undefined), "member");
});

t("a member reads the console and opens agents, and changes nothing", () => {
  const allowed: Permission[] = ["viewConsole", "viewAgents", "viewActivity", "viewRequests", "openAgent", "openTeamChat", "useWorkbench"];
  for (const p of allowed) assert.equal(hasPermission("member", p), true, p);

  const denied: Permission[] = [
    "manageAgents",
    "manageChannels",
    "manageLlm",
    "manageFirewall",
    "manageEgressRules",
    "manageSecurityRules",
    "manageInboundChannels",
    "manageIntegrations",
    "manageBilling",
    "viewBillingPage",
    "viewMembersPage",
    "viewTeamsPage",
    "inviteMembers",
    "removeMember",
    "editMemberRole",
    "manageSecretsPage",
    "resolvePermissionRequest",
    "manageOrganization",
    "renameOrganization",
  ];
  for (const p of denied) assert.equal(hasPermission("member", p), false, p);
});

t("an admin does everything but organization settings and role changes", () => {
  assert.equal(hasPermission("admin", "manageAgents"), true);
  assert.equal(hasPermission("admin", "inviteMembers"), true);
  assert.equal(hasPermission("admin", "manageBilling"), true);
  assert.equal(hasPermission("admin", "manageOrganization"), false);
  assert.equal(hasPermission("admin", "renameOrganization"), true);
  assert.equal(hasPermission("admin", "editMemberRole"), false);
});

t("an owner holds every permission", () => {
  for (const p of Object.keys(permissions) as Permission[]) {
    assert.equal(hasPermission("owner", p), true, p);
  }
});

t("owners hand out any role, admins everything below them, members nothing", () => {
  assert.deepEqual(getAssignableRoles("owner"), ["owner", "admin", "member"]);
  assert.deepEqual(getAssignableRoles("admin"), ["admin", "member"]);
  assert.deepEqual(getAssignableRoles("member"), []);
});

t("an admin never touches an owner", () => {
  assert.equal(canManageMember("admin", "owner"), false);
  assert.equal(canManageMember("admin", "admin"), true);
  assert.equal(canManageMember("admin", "member"), true);
  assert.equal(canManageMember("owner", "owner"), true);
  assert.equal(canManageMember("member", "member"), false);
});

t("every permission lists only real roles", () => {
  const roles: MemberRole[] = ["owner", "admin", "member"];
  for (const [name, allowed] of Object.entries(permissions)) {
    for (const role of allowed as readonly string[]) {
      assert.ok(roles.includes(role as MemberRole), `${name} lists unknown role ${role}`);
    }
  }
});

console.log(fails === 0 ? "\nAll permission tests passed" : `\n${fails} test(s) failed`);
process.exit(fails === 0 ? 0 : 1);
