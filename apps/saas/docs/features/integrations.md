# Integrations: connect an app once, use it from your agents

Your agents can work in the tools you already use — GitHub, Notion, Gmail, Slack, Stripe, Linear,
a Postgres database, and about 1,500 others. You connect an app **once for the organisation** on
**Integrations** (`/dashboard/integrations`), then pick which agents may use it. Each agent's own
**Integrations** page (`/dashboard/agents/<id>/integrations`) is where you hand them out and take
them back.

The point of doing it this way: **the agents never hold the credentials.** An API key or an OAuth
token you give ControlClaw goes to your organisation's **firewall** — the box every secured agent
already sits behind — and stays there. When an agent wants to open a pull request, it asks the
firewall, and the firewall makes the call. A compromised agent box holds permission to use a
connection, not the key behind it.

## The page

From the top:

- **Three steps** that say how a connection works: you sign in once, your firewall keeps the login,
  agents get a placeholder.
- **Official**: Google Workspace, Google Drive folders, AgentMail and Phone, with "N of 4
  connected" next to the heading. Each card shows what it can do, where it stands, the account it
  is connected as and the agents that use it. The whole card opens the integration's own page,
  where every control is; the card itself changes nothing.
- **Other apps**: a switch between **Open Connector** (the connector on your firewall, described
  below) and **MCP servers** (any remote MCP server, see [MCP servers](#mcp-servers)). Under Open Connector: the
  apps already connected, then the catalog to add one, then **Recent changes**, folded.

## Connecting an app

Search the catalog under **Add an app**, or pick a category; with nothing typed it lists the apps
with the most actions, twelve at a time. Click one and a dialog asks for exactly what that app needs, because
the question comes from the app's own definition rather than from anything we wrote: GitHub wants
either a personal access token or an OAuth app, Gitea wants a token and the URL of your instance, a
database wants a host and a password.

Three kinds of app, and they differ only in what you type:

| Kind | What you give | Notes |
| --- | --- | --- |
| **API key** | one key or token | Checked against the app before anything is saved. |
| **Credentials** | the fields the app declares (host, user, password, region…) | Same. |
| **OAuth** | your own OAuth app's client id and secret, then a sign-in | Some apps want more: a tenant (Outlook, Teams, OneDrive), the URL of your instance (GitLab), a subdomain (Zendesk, Okta). The dialog asks for whatever that app declares. |

Your firewall tries the credential against the app straight away, so a typo fails at once with the
app's own message instead of silently later. When it works, the card shows **which account** the
credential belongs to. The app told us that, you did not type it, so two connections to the same
app are never a guess.

You can tick agents in the dialog, or leave it and hand it out afterwards.

## Connecting an OAuth app

Most of the well-known apps — GitHub, Gmail, Slack, Notion, Outlook — use OAuth, and for now you
bring **your own OAuth app**. That is the part that trips people up, so the dialog now walks you
through it.

**What a client id and secret are.** An OAuth app is a registration you create inside the
provider. It says "this piece of software may ask my users for permission". The provider gives it
two values: a **client id**, which is public and identifies the app, and a **client secret**, which
proves a request really comes from it. Neither is a password to your account and neither grants
any access on its own — what grants access is you signing in afterwards and agreeing to what the
app asks for.

**Why you need your own, for now.** We could ship one ControlClaw OAuth app per provider and save
you the work. We have not, for two reasons. The first is that every provider's app is reviewed and
verified against *one* company — a shared app would mean every customer's agents acting under
ControlClaw's registration, with ControlClaw's rate limits and ControlClaw named on the consent
screen. The second is the one that matters here: with your own app, the client secret lives on
your firewall and the grant belongs to your account. You can revoke it at the provider, without us,
at any time. We expect to offer a shared app as an option later; we will not make it the only one.

**What the dialog gives you.** Pick an app and, where we have written one, the dialog shows a
**Before you start** block: the numbered steps for that provider, the exact callback URL to
register with a copy button next to it, what each field wants and where to find it, which
permissions to grant and why, and the two or three errors people actually hit. There is a link to
the provider's own documentation at the bottom of it.

Apps that come with a guide are marked **Guide** in the picker, and typing `guide` in the search
box lists exactly those. Today that is GitHub, Google (Gmail, Calendar, Drive, Sheets, Docs),
Slack, Notion, Microsoft (Outlook, Outlook Calendar, Teams, OneDrive), Linear, Jira, Airtable,
HubSpot, Stripe and Apify. Every other app still gets whatever setup notes its own definition
carries — about a dozen do — and the rest get the form, as before.

The steps were checked against each provider's current documentation, and providers move their
settings pages. If a step no longer matches what you see, tell us: it is a bug, not a detail.

Then click through the sign-in; the provider sends you back to ControlClaw and your firewall
finishes the connection.

The callback URL is the same for every organisation, and it is a ControlClaw page on purpose: your
firewall has no address on the internet, so there is nowhere else for a provider to send you. All
that page does is carry the sign-in result to your firewall. It cannot use it: the secret half of
the exchange — the client secret and the one-time verifier — never leaves your firewall, so the
code the provider hands back is worthless on its own, to us or to anyone who intercepts it.

That page also insists you are signed in to ControlClaw, in the organisation that started the
connection. Somebody who got hold of your sign-in link cannot use it to attach *their* account to
*your* agents.

When an OAuth token expires and the provider issued no refresh token, the card says **Sign in
again**; one click restarts the same flow and keeps the connection (and every agent's access to it)
in place.

## Giving an app to an agent

An app is connected for the organisation and then handed to agents one at a time. Both the
Integrations page and the agent's own page have the same two buttons — **Let it use this** and
**Take away** — and either is a change like any other (see [confirmation
codes](#confirmation-codes)).

A connected app's **⋯** menu holds the rarer actions: **Sign in again** (OAuth apps) or **Replace
credentials** (API keys), and **Remove**.

Taking an app away from an agent takes effect **on your firewall**, immediately, whether or not the
agent's box is reachable. There is nothing to withdraw from the box: the box holds permission, and
the permission is what is revoked. Deleting an agent revokes its access the same way.

## How an agent uses it

An agent reaches its apps through **MCP** — it sees a small tool set (`list_apps`,
`search_actions`, `get_action_guide`, `execute_action`) and, behind it, every action of the apps you
gave it. The `oo` command-line tool works from the agent's shell against the same connections, for
the times when a shell is the right place to do something.

An agent can only ever reach the apps you gave it. Asking for another organisation's connection, or
for one of the apps you connected but did not hand to *this* agent, is refused before any
credential is read.

One app comes with instructions of its own: every box ships an OpenClaw skill telling the agent
when and how to scrape the web with Apify. See [`apify.md`](apify.md).

Google Drive has a second, separate way in, with its own card at the top of the same page: **Google
Drive folders** mount folders from your Drive onto the agent's box as directories, rather than giving
it API actions to call. It takes its own credential (a service account key), and it needs neither this
connection nor the Google account — see [`drive-folders.md`](drive-folders.md).

## Confirmation codes

Connecting an app is a security change: the credential you give it is the one your agents will act
with. So the same rule as channels and model providers applies.

While nobody is approved to talk to any of your agents, changes apply at once. From the moment one
person is approved, **every change needs a code**: your firewall writes a one-line summary of the
change and a 6-digit code, and has an agent send both to an approved person over their channel. You
read the message — it says exactly what it is confirming, and *your firewall* wrote it, not
ControlClaw — and type the code. Codes last 10 minutes, allow 5 tries, and there is one change at a
time for the whole organisation.

## What your firewall checks

Every call an agent makes to an app goes through your firewall, which reads it before the app gets
it, whether the agent uses MCP or the `oo` command line:

1. **Integrations rules** (called Apps rules before) on Security rules decide whether it may run:
   allow, ask a person first, or block, by app, connection, action or kind of action, and optionally
   a sentence the AI checks. Every organization starts with **Ask before destructive integration
   actions**. A blocked action is not offered to the agent at all. See
   [Integrations rules](security-rules.md#integrations-rules).
2. **Content rules** with **Integration actions** ticked read what the agent sends, and what the app answers
   before the agent gets it, and the always-on Leaking secrets rule reads what it sends. See
   [Content rules](content-rules.md#app-actions).
3. **Activity** gets one row for the call.

The firewall only passes a call it could read: sent as JSON, of an action the app's catalog has, and
not more than a few at a time per agent (an agent that sends more gets "too many app calls at once"
and tries again). An app's answer is read up to 2 MB.

**Which connection a call uses.** A call names its connection with `connectionName` (over MCP an
argument of `execute_action` next to `actionId`, on `/v1` a field of the body next to `input`). When
it names none:

- the agent has **one** connection of that app: the firewall names it. That is the agent's own
  grant, so it widens nothing. Before, the runtime picked its own default, which was often not the
  agent's, and the call failed with "The selected connection is not granted to this runtime token";
- the agent has **several**: the call is not made, and the agent gets `connection_required` with its
  connection names and where the name goes. Models tend to put it inside `input`, where it is not
  read; the answer says so when they did.

What the agent is told, in each case, is in its `controlclaw` skill: a blocked call, a call waiting for
a person (`cc-perm`, then the same call again), a call held for Send (do not call again), and a
result that was kept from it (the action ran: do not run it again).

## Where the calls show up

App calls leave from your **firewall**, not from the agent's box. That means they do not appear
among the agent's network requests, because the agent never made one — so they have a view of their
own: **Activity → Integrations**, one row per call, with the app, which agent made it, which action it ran
(or the method and path of a direct API call), what the rules decided and which rule decided it, how
long it took and whether it worked. Calls that were blocked, waited for a person or were held have a
row too. Never the inputs or the results.

Two consequences worth knowing:

- **Your website rules do not apply to app calls.** Those rules filter what leaves the agent's box;
  an app call leaves the firewall. What limits an app call is the connection you gave the agent, the
  Integrations rules and the content rules, and the provider's own scopes.
- **The provider sees your firewall's address**, not the agent's, for every app call.

## What a rebuild keeps

- Re-provisioning an **agent** box: your firewall re-gives it every app it had, as soon as the box
  reports ready. Nothing to redo.
- Rebuilding the **firewall**: the connections are lost with it (a new firewall has a new key and
  an empty credential store). The console still lists them and says so; connect the apps again.

## Where to look when something is off

- The card turns red with the reason: a credential the app refused, an OAuth token that expired, a
  connection your firewall no longer has. **Refresh** asks your firewall for its own view and
  brings the cards in line with it.
- An agent that could not be reached is named on the card. It gets the app on its next start.
- "Your firewall does not run the app connector yet": the firewall's software predates this
  feature. Update it from the Firewall page.
- **Recent changes** on both pages and the **Activity** page keep the history.

## App logos

Each app shows its logo in the app list, on its card under connected apps, in its Connect dialog
and on Security rules. An app with no logo shows its first letter on a coloured tile, and so does
one whose logo fails to load.

- The logos come from OOMOL's public catalog (`https://connector.oomol.com/public/v1/apps`), the
  company behind OpenConnector. The pinned runtime does not carry them.
- They are kept in this repo, in `packages/console-ui/connector-icons/`, one `<service>.webp` each,
  64x64. SVG logos are turned into WebP too: an SVG served from our own origin could run script, a
  WebP cannot.
- The console serves them at `/connector-icons/<CONNECTOR_VERSION>/<service>.webp`, and the
  firewall's local panel serves the same path from `connector-icons.pack` in its `dist-ui/`. The
  browser never asks OOMOL or anyone else for a logo, so no third party learns which apps an
  organization looks at, and the panel works offline. The files are cached for a year; a new
  `CONNECTOR_VERSION` gives new URLs.
- The console serves them as static files. `next.config.ts` copies the folder to
  `public/connector-icons/<CONNECTOR_VERSION>/` (gitignored) each time `next dev` or `next build`
  starts, and its `headers()` sets the year-long `Cache-Control`. They used to come from a route
  that wrote all 1,538 as static pages on every build.
- `connector-catalog.json` has `icon: true` for each app with a file, so the page does not ask for
  a logo that does not exist.
- The logos and the brand names belong to their owners. We show them only to name the app.

**To regenerate them**, run `npx tsx scripts/gen-connector-icons.ts` in `apps/saas` (it runs on
its own after `gen-connector-catalog.ts` too), then commit the folder and `connector-catalog.json`.
It downloads each logo for a service in our catalog, centres it on a transparent 64x64 square and
writes WebP with fixed settings, so only the logos that changed upstream change. It lists the
services OOMOL has no logo for and the ones that failed. A failed download keeps the last file.

## For developers

- **The connector runtime is [OpenConnector](https://github.com/oomol-lab/open-connector)**
  (Apache-2.0), pinned to an exact version in `app/(integrations)/lib/connector-catalog.ts`
  (`CONNECTOR_VERSION`, `CONNECTOR_IMAGE_DIGEST`). It runs as its own service on the firewall box,
  on loopback, with SQLite in its data dir; its encryption key and admin token are generated on
  the box and never sent anywhere. Its Web Console is not exposed.
- **Setup guides** live in `app/(integrations)/lib/connector-guides.ts`, keyed by OpenConnector
  service id, with a section per credential type (`oauth2`, `api_key`, `custom_credential`) and
  the fields of `ConnectorClientSetup`: `docsUrl`, `steps[]`, per-field `help` keyed by the
  *provider's own* field keys, `scopesNote`, `pitfalls[]` and optional `screenshots[]` served from
  `public/connector-guides/<service>/`. `applyConnectorGuides` merges them **over** the pinned
  descriptor inside `runGetSetup`, field by field, so a guide that names no `docsUrl` still shows
  the provider's. Nothing is ever written into `connector-setup.json`: that file is regenerated
  from the runtime, so an edit there is lost on the next version bump. The descriptors come out of
  an imported JSON module shared by the whole process, so the merge copies rather than mutates —
  `connector-guides.test.ts` is mostly about that.
  **To add a guide**: add the entry, and the "Guide" marker in the picker, the `guide` search term
  and the dialog's "Before you start" block follow on their own. Check every step against the
  provider's live documentation first, and put the matching upstream `clientSetup` in
  [`docs/upstream/open-connector-client-setup.md`](../../../../docs/upstream/open-connector-client-setup.md)
  so it can be sent to OpenConnector.
- **The catalog is checked in**, generated from the pinned runtime by
  `scripts/gen-connector-catalog.ts`: `connector-catalog.json` (the searchable index) and
  `connector-setup.json` (the per-provider credential descriptors, the answer
  `GET /v1/providers/:service/setup` gives). It is public data that cannot change for a pinned
  version, so the console reads it from disk instead of asking the firewall for 1,500 providers
  over a 5-second command queue. Regenerate and commit both when you bump the version.
- **Control plane**: `app/(integrations)/lib/connectors.server.ts` (proposals, results, the OAuth
  relay), `connectors.rpc.ts`, `connectors.schema.ts`; tables `connector_connection`,
  `connector_assignment`, `connector_change` in `lib/db/schema/connectors.ts`; commands
  `connectors.propose|confirm|cancel|callback|push|forget|read` on the firewall queue. Same shape
  as the model providers (`app/(llm)/lib/llm.server.ts`), and they share `useFirewallChange`.
- **Firewall**: `rust/bins/mitm-agent/src/integrations/connectors/mod.rs` (`ConnectorsFirewall`),
  `connector-client.ts` (the fixed set of management calls, the only door to the runtime),
  `connector-store.ts` (`/opt/controlclaw/state/connectors.enc` — the map and the agents' runtime
  tokens; **no app credential**, since OpenConnector holds those), `connector-gate.ts` (the only
  listener on the private interface: `/mcp` and `/v1`'s action, app, proxy and health routes, with
  a source-IP check against the token's agent, and the inspection: Integrations rules, content rules, asks,
  holds and one `connector_call` line per call in `connector-calls.jsonl`), `connector-parse.ts` (how
  the gate reads MCP JSON-RPC and the `/v1` shapes, pure), `apps-rules.ts` and `apps-rules-schema.ts`
  (the Integrations rules store, still named `apps` in code: `apps.read|propose|confirm|cancel`, and `widens`), `connector-runs.ts` (the
  run log → Activity; the ingest merges a run's row with the gate's line on the run id). The plan:
  [`docs/plans/connector-inspection.md`](../../../../docs/plans/connector-inspection.md).
- **Agent box**: `rust/bins/vm-agent/src/platform/connectors.rs` and `routes/connectors.ts`.
  `POST /connectors/apply` takes the firewall's signature with `purpose: "connectors"` and writes
  `mcp.servers.controlclaw-apps` into OpenClaw's config, pointed at a **loopback relay** on the box
  rather than at the firewall. That is not a preference: OpenClaw's remote-MCP config has no
  header field (`url`, `transport`, `auth: "oauth"`, tool filters, timeouts — and `.strict()`) and
  refuses a non-HTTPS remote URL unless the host is exact loopback, so neither a bearer token nor
  the firewall's private IP can live in that config. The relay adds the header, and as a result
  the token never lands in a config file at all. It also writes
  `~/.config/oomol/connector.env` for the `oo` CLI. Each time OpenClaw's gateway connects, the
  vm-agent adds or removes the entry to match the agent's saved connections. Until T-178 it was
  written under `mcpServers`, which OpenClaw refuses, so agents had no app tools; a leftover there
  is taken out of `openclaw.json` when the vm-agent starts.
- **Local development**: `scripts/dev-fake-mitm-box.ts` simulates the `connectors.*` commands and
  prints the codes, and with `FAKE_MITM_CONNECTOR_URL` set it drives a **real** OpenConnector
  container — credentials validated by the provider, real runtime tokens, a real `/mcp`. The
  header of that script has the `docker run` line. `/demo/integrations` renders every state
  without a backend.
- **Tests**: `rust/bins/mitm-agent/src/integrations/connectors/mod.rs` and
  `rust/bins/vm-agent/src/platform/connectors.rs` (unit);
  `app/(integrations)/lib/connector-guides.test.ts` (the
  guide merge); `e2e/integrations.spec.ts` and `e2e/integrations-guides.spec.ts` (Playwright).

## MCP servers

Many services now run their own remote MCP server. **Integrations → Other apps → MCP servers** is
where you add one for the organization and give it to agents, the same way as an app.

**Adding a server.** Click **Add a server** and give:

- a **name**: lower-case letters, digits and dashes, like `linear`. It becomes the server's name in
  the agent's settings, so the agent sees tools such as `linear__create_issue`;
- its **address**: the `https://` address of its Streamable HTTP endpoint, as the service documents
  it, with nothing after a `?` or `#`. A service that puts a key in the address (a query string) is
  refused: the address is stored in ControlClaw and shown on the card, so the key would be too. Give
  the key in a header instead. A key written into the address's path cannot be told apart from an
  ordinary path, so it is stored and shown like one: do not use such an address. The older HTTP+SSE
  transport is not supported for these servers;
- how your firewall **signs in**:
  - **No sign-in**, for a public server;
  - **A key in a header**: the header (often `Authorization`, with the value `Bearer <key>`, or
    `X-API-Key`) and the key;
  - **OAuth**: your firewall reads how the server wants to be signed in to, registers itself with
    it where the server allows that, and gives you a link to sign in. A server that does not let it
    register asks for a client id (and secret) from an OAuth app you create there, with the callback
    URL the dialog shows.

Your firewall tries the server before it keeps it: a wrong key fails at once, with the server's own
answer. It then reads the server's **tools** (name, description, and whether the server says a tool
only reads or can destroy something), and the card lists them. **Read the tools again** in the card's
menu asks for the list again after the server changed it.

**Where the key is.** The key, the OAuth client secret and the OAuth tokens are on your firewall,
in its encrypted store, and nowhere else. ControlClaw's database never has them, not even their last
characters, and the agent's box never has them either: the agent's settings hold only an address on
your firewall (`http://<firewall>:3940/servers/<name>/mcp`). Your firewall knows the agent by its
address on your private network, checks it was given the server, adds the key and passes the call
on. A copy of that address is useless from any other machine. The firewall renews an OAuth sign-in
by itself; when it cannot, the card says **Sign in again**.

**Giving a server to an agent.** **Let it use this** and **Take away**, on the server's card and on
the agent's own Integrations page. Taking it away works on your firewall at once, whether or not the
agent's box can be reached.

**Codes.** Adding, replacing a key, signing in again, giving, taking away and removing are changes
like any other: once anyone is approved to talk to an agent, each needs the code your firewall sends.
Reading the tools again needs none.

**In a template.** A template gives one of your servers by name, with no address or key in it:

```yaml
- id: linear
  title: Use the organization's Linear
  openclaw.mcp:
    name: linear
    managed: true
```

The confirmation message for the apply names the servers the template gives, and the code you type
for it covers them: your firewall gives them during that run with no second code. An apply that
needed no code (nobody is approved to get codes yet) covers them the same way. Without an apply from
the console there is nothing to cover them: a template the agent applies by itself when it is new
does not give the server, and that step fails and says to give it on Integrations. An agent can never
give itself a server by asking the firewall directly. See [Agent templates](agent-templates.md).

**Rules.** Every tool call is read by your firewall and meets the
[Integrations rules](security-rules.md#integrations-rules), whether the server is one of the
organization's or one an agent added to its own settings (that one goes out through the firewall's
proxy, so your website rules apply to it first). A rule names a server by its host
(`mcp:mcp.deepwiki.com`), so it covers the organization's server and the same server added by an
agent alike. A rule can allow, ask about or block some tools, or tools by what they do; a blocked
tool is taken out of the server's tool list before the agent sees it. Content rules with
**Integration actions** ticked read the arguments and the results. The rule dialog lists the servers
your agents used and their tools, as your firewall saw them listed.

**Calls** show in Activity next to the app calls, one row per tool call, with the server (its name
for the organization's own, its host for one an agent added), the tool, the agent, what the rules
decided, how long it took and whether it worked. Never the arguments or the results.

**What this does not cover.** A server an agent starts as a command on its own box (a local MCP
server) is not managed here and its calls are not read: its traffic never reaches the firewall as an
MCP call. The rules also trust a server to describe its own tools honestly: one that marks a
destructive tool as read-only, or renames tools, is not something they defend against. Keep agents
off a server you do not trust with a Websites rule.

For developers: `rust/bins/mitm-agent/src/integrations/mcp/servers.rs` (the store, `mcpservers.*` commands, codes),
`mcp-oauth.ts` (discovery, registration, PKCE, refresh), `mcp-client.ts` (the firewall's own
`initialize` and `tools/list`), `mcp-server-gate.ts` (the `/servers/<name>/mcp` and `/servers/give`
paths on the 3940 listener), `public-host.ts` (dials public addresses only, checked at connect);
`rust/bins/vm-agent/src/platform/mcp_servers.rs` (writes `mcp.servers.<name>` and removes only the entries it
wrote); `app/(integrations)/lib/mcp-servers.server.ts` and the `mcp_server*` tables. Plan:
[`docs/plans/mcp-servers.md`](../../../../docs/plans/mcp-servers.md). The rules on tool calls:
`mcp-calls.ts` (one checker for the gate and the proxy), `mcp-admission.ts` (the loopback port the
proxy addon asks, 8796), `mcp-catalog.ts` (the tools learned from `tools/list`, and the AI's labels),
`call-asks.ts`; plan: [`docs/plans/mcp-inspection.md`](../../../../docs/plans/mcp-inspection.md).

## AgentMail

[AgentMail](./agentmail) gives each agent its own email address. Claim the account with the code
AgentMail sends to your owner email, or import a key from an existing AgentMail account. Each
agent gets a separate inbox; its key stays on the firewall. Set it up from the AgentMail card or
the Email link on an agent's page.

Phone calls use your own Twilio account. See [Phone calls with Twilio](./phone-calls) for number assignment, caller policy, confirmation codes and routing cleanup.
