# WebMCP console tools

ControlClaw exposes browser tools for account setup and the console. A browser agent can read
agents, configure connections and request changes using the same signed-in session as the page.
Tools refresh server data and remount stateful page panels after mutations. They do not grant additional server permissions.

## Open the tools panel

Select the WebMCP plug icon beside search and notifications in the console header, or in the
footer of the home page. The panel explains how to connect an agent and reports native browser
support or the MCP-B polyfill. Native support is recorded before MCP-B wraps the browser API.

The top of the panel also says that apps like Claude Desktop, claude.ai and Claude Code can skip
the browser and connect to the hosted MCP server ([mcp.md](mcp.md)) at `https://controlclaw.com/api/mcp`
(the panel builds it from `NEXT_PUBLIC_APP_URL`), with links to the public guide `/docs/mcp` and to
**Devices → Apps** (`/dashboard/devices#apps`), where connected apps are managed. The home page
footer shows the guide link only, since the Devices page needs a session.

The panel reads `document.modelContext ?? navigator.modelContext` and calls `getTools()` while
open. Tool-change events and a periodic refresh keep the list current across registrations and
role changes. Search matches names, descriptions and areas. Tools with explicit read-only hints
have a Read-only badge; other tools have a Changes something badge. Navigation tools are read-only
because they change the page without changing account data.

Copy a tool name or use **Copy all as JSON** to copy every descriptor, including tools hidden by
search. The export includes names, titles, descriptions, input schemas and annotations. It excludes
execution functions and browser window references. The panel never runs tools.

The public home page registers `home_product_overview`, `home_pricing` and `home_navigate`.
Product and pricing answers use the same content as the page. Navigation accepts only sign-up,
login and documentation destinations. These tools need no session and mark their output as
untrusted content. They unregister when the home page unmounts.

`/demo/webmcp` previews the live public catalog plus native, loading, empty, unavailable, error,
and long-content fixtures. Screenshots for this panel live in `shots/webmcp-panel/`.

## Try it

Use a Chrome version supporting WebMCP with `chrome://flags/#enable-webmcp-testing` enabled, or
install the [MCP-B extension](https://docs.mcp-b.ai/) and reload the page. The application imports
`@mcp-b/global` 5.1 after hydration. Registration waits for that import to settle, including when it wraps a native API.
The bridge disables iframe-parent transport and accepts tab messages only from the page’s own
origin; an embedding parent cannot invoke the signed-in session’s tools.
The canonical API is `document.modelContext`; older browsers may expose `navigator.modelContext`.

In the browser's developer console:

```js
const context = document.modelContext ?? navigator.modelContext;
const tools = await context.getTools();
console.table(tools.map(({ name, description }) => ({ name, description })));
const list = tools.find(tool => tool.name === "agents_list");
// MCP-B 5.1 and older Chrome previews accept JSON text. Feature-detect executeTool.
const response = await context.executeTool(list, JSON.stringify({}));
console.log(response);
```

The newer native draft accepts an input object instead: `context.executeTool(list, {})`.
Use the signature supported by your browser, or call tools through MCP-B.

Tools disappear when their page unmounts. Logging in replaces public authentication tools with
the console catalog. Changing organization or role aborts the old registrations and registers
the current catalog. The internal system-admin panel has no console tools.

## Permissions and confirmation codes

Owners receive all console tools. Admins receive the same tools except `members_update_role`
and `firewall_tear_down`, which are owner-only operations on the server.

Members receive only these reads and navigation: `console_navigate`, `console_whoami`,
`agents_list`, `agents_get`, `requests_list`, `kill_switch_status`, `backups_list`,
`backups_key_requirement`, and `orgs_list`. Restricted settings reads, including credentials,
secrets, billing and members, are absent. Organization writes remain hidden for Members.
The server still validates the current session and organization on every request.

A tool proposing a protected change returns `changeId`. Use `change_status` with that ID and
its area to follow it. When its status is `awaiting_code`, ask the human for their six-digit
code and pass it to `change_confirm`. Codes are never returned by these tools, including the
fake firewall's development code in `sentVia`. Wrong-code attempts and expiry follow the same
server rules as the console. Use `change_cancel` to abandon the proposal. First-use changes
that the existing firewall accepts without a code keep that behavior.

The areas are `models`, `channels`, `integrations`, `google`, `drive`, `exit`, `kill_switch`,
`web_search` and `backups`. AgentMail uses its existing action-specific verification flow,
including its email OTP for claiming an account. Poll `agentmail_status` for its latest change.

OAuth starts asynchronously on the firewall. After `google_connect`, `integrations_oauth_connect`
or `integrations_oauth_reconnect`, poll `change_status` with `openAuthorization: true`. When the
provider URL is ready, the tool returns it and opens it so the human can consent. Any subsequent
confirmation code is still required. Checkout and billing-portal tools also open their hosted
pages; the human completes the payment there. `billing_list_plans` supplies the configured price
IDs. A plan change that needs further payment authentication opens its HTTPS challenge URL, falling
back to Billing when the provider supplies no URL. Payment client secrets are never returned.

All writes carry `consequentialHint: true`, including destructive and paid actions. This is a
client hint, not permission or a substitute for a required code. No extra in-page confirmation
modal is introduced. Tool results include only selected metadata, never stored secrets, partial
secret hints, session tokens, payment client secrets, raw error details or confirmation codes.
Names and other user-authored text carry `untrustedContentHint: true`.

## Catalog

Navigation: `console_navigate`, `console_whoami`. Navigation accepts a permission-filtered enum
of console routes, including models, Google, Drive, AgentMail, firewall and internet settings.

Confirmation: `change_status`, `change_confirm`, `change_cancel`.

- AgentMail: `agentmail_status`, `agentmail_change`.
- Agents: `agents_list`, `agents_get`, `agents_create`, `agents_start`, `agents_stop`, `agents_restart`, `agents_pause`, `agents_resume`, `agents_resize`, `agents_delete`.
- Authentication: `auth_sign_up` (fills the name and email on the Create account form; the person types the password and presses Create account, see [`sign-up.md`](sign-up.md)), `auth_sign_in`, `auth_send_magic_link` (for a new address, the page may ask the person to confirm they're human first), `auth_request_password_reset` (emails a reset link; the person sets the password), `auth_sign_in_with_provider` (Google or GitHub, when switched on), `auth_sign_out`.
- Onboarding: `onboarding_save_agent`, `onboarding_choose_plan`, `onboarding_checkout`, `onboarding_progress`.
- Backups: `backups_list`, `backups_create`, `backups_restore`, `backups_key_requirement`, `backups_set_first_key`, `backups_enable`.
- Channels: `channels_list`, `channels_add`, `channels_replace_secret`, `channels_remove`, `channels_assign`, `channels_unassign`, `channels_approve_pairing`, `channels_add_code_recipient`, `channels_remove_code_recipient`, `channels_list_code_recipients`.
- Drive folders: `drive_status`, `drive_connect`, `drive_add_folder`, `drive_edit_folder`, `drive_remove_folder`, `drive_assign`, `drive_forget`.
- Google: `google_status`, `google_connect`, `google_grant`, `google_set_services`, `google_forget`.
- Members and organizations: `members_list`, `members_list_invitations`, `members_invite`, `members_resend_invitation`, `members_revoke_invitation`, `members_update_role`, `members_remove`, `orgs_list`, `orgs_create`, `orgs_rename`, `orgs_switch`.
- App integrations: `integrations_list`, `integrations_search`, `integrations_setup`, `integrations_connect`, `integrations_replace`, `integrations_remove`, `integrations_assign`, `integrations_oauth_connect`, `integrations_oauth_reconnect`.
- Kill switch: `kill_switch_status`, `kill_switch_engage`, `kill_switch_release`.
- Models and web search: `models_list_credentials`, `models_add_credential`, `models_remove_credential`, `models_set_default`, `models_bind_agent`, `models_unbind_agent`, `models_enable_included`, `web_search_status`, `web_search_add_key`, `web_search_remove_key`.
- Firewall and internet: `firewall_status`, `firewall_command`, `firewall_tear_down`, `egress_create_rule`, `egress_update_rule`, `egress_delete_rule`, `egress_cycle_rule`, `egress_list_rules`, `egress_ai_settings`, `egress_update_ai_settings`, `egress_scan`, `exit_status`, `exit_connect`, `exit_update`, `exit_remove`.
- Billing: `billing_list_plans`, `billing_status`, `billing_preview_plan_change`, `billing_change_plan`, `billing_open_checkout`, `billing_open_portal`.
- Requests: `requests_list`, `requests_resolve`, `requests_approve_always`.
- Security: `security_list_rules`, `security_create_rule`, `security_update_rule`, `security_delete_rule`, `security_cycle_rule`.
- Secrets: `secrets_list`, `secrets_create`, `secrets_update`, `secrets_replace`, `secrets_delete`, `secrets_status`, `secrets_confirm`, `secrets_cancel`.

`/login` registers the four auth tools. `/onboarding` registers auth tools while signed out;
after sign-in it registers onboarding, backup recovery-key and confirmation tools permitted by
the active role, plus sign-out. Sign-up explicitly signs in because automatic sign-in is disabled.
Two-factor sign-in still opens the existing challenge page.

Before onboarding checkout, complete the recovery-key step on the page. An agent may submit the
human's **public** recovery keys with `backups_set_first_key`; it must never request the private
recovery key. Existing organizations use `backups_enable` and the normal confirmation flow.

There is no `backups_delete`: the current backup API has no deletion operation. Retention remains
the existing automatic expiry. Tools cover the existing list, create and restore operations.

## Configuration and development

Set `NEXT_PUBLIC_WEBMCP_OT_TOKEN` to a Chrome origin-trial token for the deployed origin to emit
the meta tag. Register the console's own origin for the trial. Chrome's trial covers versions 149–156; without a matching token,
use the testing flag or MCP-B. The polyfill works without a token.

Tool definitions live in `*.tools.ts` files next to each feature's schemas (`lib/tools/catalog.ts`
lists them). A definition is data: name, description, input schema, permission, and a `call` that
receives the oRPC client as an argument. The browser passes its own client (`lib/webmcp/tool-helpers.ts`
`webTool`); the hosted MCP server ([mcp.md](mcp.md)) passes a server-side one, so
both run the same procedures with the same checks. Tools that need the window (navigation, sign-in,
onboarding, checkout) stay in their `*.webmcp.ts` files. A tool marked `surfaces: PUBLIC` is also
offered by the hosted server; secrets, payments and anything that costs money are not.

Inputs use the feature's shared Zod schemas, converted with `z.toJSONSchema` in input mode.
`defineTool` parses them again before RPC. Errors return a generic message and a known oRPC code;
local custom validation messages, such as reserved agent handles, remain readable.
Registration owns an AbortController and forwards cancellation to RPC. Aborting does not undo
an operation the server has already accepted. Server actions do not support in-flight cancellation.

Tests live in `lib/webmcp/__tests__/catalog.test.ts` and `lib/tools/__tests__/catalog.test.ts` and run with the repository's existing Node/tsx
runner, not a second Vitest setup: `pnpm --filter @controlclaw/saas test`. They cover names,
schema conversion, role permissions, consequential hints, input validation, error redaction,
required output IDs, secret exclusion and registration ownership.

### Local verification

The initial implementation was checked with seeded Owner, Admin and Member sessions: 110, 108
and 9 console tools respectively, with no duplicate names. Browser checks covered sign-up,
sign-in and sign-out, onboarding choices, seeded agent reads, reserved-handle validation,
console navigation, and egress rule creation/deletion. Agent creation and both egress mutations
updated the visible page without a second navigation.

Agent creation used the real authenticated RPC and local database with a temporary Node fetch
fixture for Hetzner, plus the development unsecured-agent setting. No external server was created.
The fake firewall exercised model proposal, `awaiting_code`, confirmation and `applied`; its
inventory does not retain the added credential, so credential-list ID preservation is checked by
response fixtures. The fake code was supplied only to the confirmation input, never returned by
a tool. Hosted checkout and real third-party OAuth consent were not completed.

Screenshots in `shots/webmcp/` cover 1440px and 390px in both themes. The inspector screenshot is
a temporary local panel populated from the live `getTools()` descriptors, not a shipped UI.
