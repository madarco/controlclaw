import { PUBLIC, catalogTool, emptyInput, project } from "@/lib/tools/catalog-tool";
import { updateProfileSchema } from "./profile.schema";
import { revokeBrowserSchema } from "@/app/(browsers)/lib/browsers.schema";
import { disconnectInputSchema } from "@/app/(mcp)/lib/connections.schema";

/**
 * The person's own account and the organization's access (docs/features/devices.md,
 * docs/features/two-factor.md). Only the switches that narrow are here: turning two-step sign-in
 * off, or taking codes out of the console, stays in the console, where it cannot be done by the
 * very app it would let in.
 */
export const tools = [
  catalogTool({
    name: "profile_get",
    surfaces: PUBLIC,
    description: "The signed-in person's name and email.",
    input: emptyInput,
    permission: "viewConsole",
    readOnly: true,
    call: (client, _input, options) => client.profile.getProfile(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "profile_update",
    surfaces: PUBLIC,
    description: "Change the signed-in person's name.",
    input: updateProfileSchema,
    permission: "viewConsole",
    readOnly: false,
    call: (client, input, options) => client.profile.updateProfile(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "browsers_list",
    surfaces: PUBLIC,
    description: "The browsers that can open the organization's agents: who, which browser, when last used.",
    input: emptyInput,
    permission: "manageBrowsers",
    readOnly: true,
    call: (client, _input, options) => client.browsers.list(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "browsers_revoke",
    surfaces: PUBLIC,
    description: "Take one browser's access to the agents away. It must be enrolled again to open them.",
    input: revokeBrowserSchema,
    permission: "manageBrowsers",
    readOnly: false,
    call: (client, input, options) => client.browsers.revoke(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "browsers_sign_out_all",
    surfaces: PUBLIC,
    description: "Sign every browser out of the agents. Each person enrolls their browser again.",
    input: emptyInput,
    permission: "manageBrowsers",
    readOnly: false,
    confirm: async () => ({ effect: "Signs every browser out of the agents, the person's own included. Each browser has to be enrolled again to open an agent." }),
    call: (client, _input, options) => client.browsers.signOutAll(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "apps_list_mine",
    surfaces: PUBLIC,
    description: "The MCP apps (Claude and others) the signed-in person connected to this organization.",
    input: emptyInput,
    permission: "viewConsole",
    readOnly: true,
    // This organization's only: a connection is for one organization, and the others are not its business.
    call: async (client, _input, options) => (await client.mcpConnections.listMine(undefined, options)).filter((c) => c.organizationId === options.organizationId),
    select: (r) => r,
  }),
  catalogTool({
    name: "apps_list_org",
    surfaces: PUBLIC,
    description: "Every MCP app connected to this organization, by whom, with what it may do and when it was last used.",
    input: emptyInput,
    permission: "manageMcpConnections",
    readOnly: true,
    call: (client, _input, options) => client.mcpConnections.listOrg(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "apps_disconnect",
    surfaces: PUBLIC,
    description: "Disconnect an MCP app: its tokens stop working at once. It may be this very app.",
    input: disconnectInputSchema,
    permission: "viewConsole",
    readOnly: false,
    confirm: async () => ({ effect: "Disconnects the app: its tokens stop working at once, and it has to be connected again from scratch. If it is this app, this is its last call." }),
    // This organization's connections only, also the person's own (connections.schema.ts).
    call: (client, input, options) => client.mcpConnections.disconnect({ ...input, organizationOnly: true }, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "codes_in_console_on",
    surfaces: PUBLIC,
    description: "Turn on \"Confirmation codes in the console only\": no app is offered change_confirm (or the changes the console must start itself) any more. Turning it off is done in the console.",
    input: emptyInput,
    permission: "manageMcpConnections",
    readOnly: false,
    confirm: async () => ({ effect: "From now on, every confirmation code is typed in the console; apps, this one included, can no longer pass one on. Only the console can turn this off." }),
    call: (client, _input, options) => client.mcpConnections.setCodesInConsole({ enabled: true }, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "two_factor_overview",
    surfaces: PUBLIC,
    description: "Two-step sign-in: whether the organization requires it, and who has it on. Never a secret or a backup code.",
    input: emptyInput,
    permission: "viewOrganizationSettings",
    readOnly: true,
    call: (client, _input, options) => client.twoFactor.overview(undefined, options),
    // The organization's requirement and who has two-step sign-in on; never the caller's own
    // password, backup codes or passkeys.
    select: (r) => ({ organization: project((r as { organization: unknown }).organization, "requireTwoFactor members userId name email role twoFactorEnabled") }),
  }),
  catalogTool({
    name: "two_factor_require",
    surfaces: PUBLIC,
    description: "Require two-step sign-in for everyone in the organization. Lifting the requirement is done in the console.",
    input: emptyInput,
    permission: "manageOrganization",
    readOnly: false,
    confirm: async () => ({ effect: "Requires two-step sign-in for everyone in the organization: people without it are asked to set it up before they can use the console." }),
    call: (client, _input, options) => client.twoFactor.setRequirement({ required: true }, options),
    select: (r) => r,
  }),
];
