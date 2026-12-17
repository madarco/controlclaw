import { z } from "zod";
import { PUBLIC, catalogTool, consolePage, emptyInput, project } from "@/lib/tools/catalog-tool";
import { loginChange } from "./logins.schema";

/**
 * Website logins (docs/features/website-logins.md). The password is typed on the firewall's own
 * page and never reaches ControlClaw, so a tool cannot add one or replace a password: it says where
 * the person does that. A change that lets a password go to more sites or agents needs the
 * firewall's code: change_confirm with area "logins".
 */
export const tools = [
  catalogTool({
    name: "logins_list",
    surfaces: PUBLIC,
    description: "The website logins the firewall keeps: name, sites, which agents may use each, how it is filled in, whether it has a two-step key (totp: yes or no), and 1Password's state. Never the username, the password or the two-step key itself.",
    input: emptyInput,
    permission: "manageSecretsPage",
    readOnly: true,
    call: (client, _input, options) => client.logins.list(undefined, options),
    select: (r) =>
      project(r, "logins id kind name sites loginUrl mode auth signInPaths needsSignInPage vmIds totp createdBy createdAt onePassword vaults items addedBy addedAt lastSyncAt lastError"),
  }),
  catalogTool({
    name: "logins_agents",
    surfaces: PUBLIC,
    description: "The agents a website login can be given to, with their ids and names.",
    input: emptyInput,
    permission: "manageSecretsPage",
    readOnly: true,
    call: (client, _input, options) => client.logins.agents(undefined, options),
    select: (r) => project(r, "id name displayName"),
  }),
  catalogTool({
    name: "logins_change",
    surfaces: PUBLIC,
    description:
      'Change where a website login\'s password may go (action "update": its name, sites and agents) or delete it (action "delete"). Letting it go to more sites or agents needs the confirmation code the firewall sends the person: poll change_status with area "logins", then change_confirm. Adding a login or a new password is done by the person on the firewall\'s page: see logins_page.',
    input: z.object({ change: loginChange }),
    permission: "manageSecretsPage",
    readOnly: false,
    confirm: async (_client, input) =>
      input.change.action === "delete" ? { effect: "Deletes the login from the firewall. Agents can no longer sign in with it, and adding it back means typing the password again." } : null,
    call: (client, input, options) => client.logins.change(input.change, options),
  }),
  catalogTool({
    name: "logins_1password",
    surfaces: PUBLIC,
    description: 'Read the logins again from 1Password now ("sync"), or disconnect 1Password ("disconnect", which removes the logins read from it).',
    input: z.object({ action: z.enum(["sync", "disconnect"]) }),
    permission: "manageSecretsPage",
    readOnly: false,
    confirm: async (_client, input) =>
      input.action === "disconnect" ? { effect: "Disconnects 1Password from the firewall. The logins read from it are removed, and agents can no longer sign in with them." } : null,
    call: (client, input, options) => client.logins.onePassword(input, options),
  }),
  catalogTool({
    name: "logins_page",
    surfaces: PUBLIC,
    description: "Where the person adds a website login or replaces its password: on the firewall's own page, opened from Settings → Secrets. The password never passes through ControlClaw or this app.",
    input: emptyInput,
    permission: "manageSecretsPage",
    readOnly: true,
    call: async () => consolePage("/settings/secrets#logins-heading", "Website logins on Settings → Secrets: press Add a login, which opens the firewall's page where the password is typed."),
    select: (r) => r,
  }),
];
