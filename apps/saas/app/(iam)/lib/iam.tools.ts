import { PUBLIC, catalogTool, emptyInput, project, CONSOLE } from "@/lib/tools/catalog-tool";
import {
  listInvitationsSchema,
  inviteMemberSchema,
  invitationIdSchema,
  updateMemberRoleSchema,
  removeMemberSchema,
} from "@/app/(iam)/lib/members.schema";
import {
  createOrganizationSchema,
  renameOrganizationSchema,
  setActiveOrganizationSchema,
} from "@/app/(iam)/lib/organizations.schema";

export const tools = [
  catalogTool({
    name: "members_list",
    surfaces: PUBLIC,
    description: "Members list. Returns metadata only.",
    input: emptyInput,
    permission: "viewAllMembers",
    readOnly: true,
    call: (client, input, options) => client.members.list(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt userId role isSelf canManage user email teams",
      ),
  }),
  catalogTool({
    name: "members_list_invitations",
    surfaces: PUBLIC,
    description: "Members list invitations. Returns metadata only.",
    input: listInvitationsSchema,
    permission: "inviteMembers",
    readOnly: true,
    call: (client, input, options) => client.members.listInvitations(input, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt email role expiresAt teamName",
      ),
  }),
  catalogTool({
    name: "members_invite",
    surfaces: PUBLIC,
    description:
      "Members invite. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: inviteMemberSchema,
    permission: "inviteMembers",
    readOnly: false,
    // Any role that can change something waits for confirm: true; a member only looks.
    confirm: async (_client, input) =>
      input.role === "owner"
        ? { effect: `Invites ${input.email} as an owner. Once they accept they can do everything, including billing, roles and deleting the firewall.` }
        : input.role === "admin"
          ? { effect: `Invites ${input.email} as an admin. Once they accept they can change agents, the firewall's rules and the organization's settings, but not billing or roles.` }
          : null,
    call: (client, input, options) => client.members.invite(input, options),
  }),
  catalogTool({
    name: "members_resend_invitation",
    surfaces: PUBLIC,
    description:
      "Members resend invitation. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: invitationIdSchema,
    permission: "inviteMembers",
    readOnly: false,
    call: (client, input, options) => client.members.resendInvitation(input, options),
  }),
  catalogTool({
    name: "members_revoke_invitation",
    surfaces: PUBLIC,
    description:
      "Members revoke invitation. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: invitationIdSchema,
    permission: "inviteMembers",
    readOnly: false,
    call: (client, input, options) => client.members.revokeInvitation(input, options),
  }),
  catalogTool({
    name: "members_update_role",
    surfaces: PUBLIC,
    description:
      "Change a member's role (owner, admin or member). Owners only. Call without confirm first, tell the person, then call with confirm: true.",
    input: updateMemberRoleSchema,
    permission: "editMemberRole",
    readOnly: false,
    // Every role change waits for confirm: true, a demotion too (an owner made a member loses billing and roles).
    confirm: async (_client, input) => ({
      effect:
        input.role === "owner"
          ? "Makes them an owner: they can do everything, including billing, roles and deleting the organization's firewall."
          : input.role === "admin"
            ? "Makes them an admin: they can change agents and settings, but not billing or roles."
            : "Makes them a member: they can look at the console but change nothing.",
    }),
    call: (client, input, options) => client.members.updateRole(input, options),
  }),
  catalogTool({
    name: "members_remove",
    surfaces: PUBLIC,
    description:
      "Remove a member from the organization. Call without confirm first, tell the person, then call with confirm: true.",
    input: removeMemberSchema,
    permission: "removeMember",
    readOnly: false,
    confirm: async () => ({ effect: "Removes them from the organization. They lose access to its console and agents at once; to come back they need a new invitation." }),
    call: (client, input, options) => client.members.remove(input, options),
  }),
  catalogTool({
    name: "orgs_list",
    surfaces: CONSOLE,
    description: "Orgs list. Returns metadata only.",
    input: emptyInput,
    permission: "viewConsole",
    readOnly: true,
    call: (client, input, options) => client.organizations.list(undefined, options),
    select: (result) => project(result, "id name slug role plan active"),
  }),
  catalogTool({
    name: "orgs_create",
    surfaces: CONSOLE,
    description:
      "Orgs create. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: createOrganizationSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.organizations.create(input, options),
  }),
  catalogTool({
    name: "orgs_rename",
    surfaces: PUBLIC,
    description:
      "Orgs rename. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: renameOrganizationSchema,
    permission: "renameOrganization",
    readOnly: false,
    call: (client, input, options) => client.organizations.rename(input, options),
  }),
  catalogTool({
    name: "orgs_switch",
    surfaces: CONSOLE,
    description:
      "Orgs switch. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: setActiveOrganizationSchema,
    permission: "manageAgents",
    readOnly: false,
    call: (client, input, options) => client.organizations.setActive(input, options),
  }),

];
