# Agents — creating one from the console

An **agent** is the user-facing unit of a provisioned OpenClaw VM (a `vm` row with
`role = "openclaw"`). This doc covers the "New OpenClaw agent" modal: what a user sees, what it
creates, and the rules around it.

## What the user does

Every "New agent" entry point in the console opens the same modal:

- Agents page header button and the dashed "Create a new agent" tile (and the empty-state card)
- Overview page header button and the "New OpenClaw agent" quick action

The modal asks for four things:

| Field | What it becomes |
| --- | --- |
| **Agent name** | The human name shown on the agent card. Stored on `vm_config.metadata.displayName`. |
| **Subdomain** | The VM's hostname (`vm.name`). Auto-derived from the name until the user edits it. |
| **Template** | Support bot / Ops runner / Research scout / Blank → `vm_config.metadata.template`. |
| **Inbound channels** | Web, Telegram, WhatsApp, Slack, Email, REST API → `vm_config.metadata.channels`. |
| **Size and location** | How big the machine is (Small/Standard/Large) and which city it runs in → `vm.ram_gb`, `vm.server_type`, `vm.internal_zone`. Collapsed, pre-filled with the recommendation. |

**Size and location** is a section of its own — see
[agent size and location](agent-sizes-and-locations.md). The short version: Standard (8 GB) is the
default because a 4 GB box swaps, the organisation's first agent fixes the region for every later
one, and a size that Hetzner has run out of is shown greyed out rather than hidden. Leaving the
section alone gives the recommended size in the organisation's own region, so the simple path is
still one click.

Every agent is secured. That is not a constant but a call to `agentSecuredDefault()` — see
[Unsecured agents in dev](#unsecured-agents-in-dev).

> **Template and channels are stored as configuration only.** Provisioning still creates a standard
> secured OpenClaw box regardless of the choices; nothing on the VM reads them yet.

## What happens after "Create agent"

```
form → submitting → provisioning → ready
                                 ↘ error
```

1. **submitting** — `agents.createAgent` runs. It re-checks the quota, rejects a duplicate subdomain,
   then calls `provisionOpenclawVm`, which inserts the `vm` + `vm_config` rows and creates the
   Hetzner server. Takes a few seconds. The dialog cannot be dismissed during this step.
2. **provisioning** — the modal polls `vm.getVm` every 3 s and shows a checklist. The VM sits at
   `initializing` until the box finishes cloud-init and Ansible and calls `POST /api/vm-agent/ready`,
   which flips it to `running`. That usually takes under a minute but can take several.
3. **ready** — the agent is live.

Closing the modal mid-provisioning is fine: the VM keeps building server-side. The Agents grid polls
`vm.listVms` every 5 s while any agent is in a transitional status, so the card updates on its own.

The RPC also emits a `vm.create` event, so a new agent shows up in the Overview activity feed and the
Activity log.

## Reading the agent's log

The scroll icon on a card opens the agent's OpenClaw log, live from the box, with the service
state above it. See [`agent-logs.md`](agent-logs.md).

## Browsing the agent's files

The agent's page has a **Files** button and a **Files** section: the agent's home directory on its
box, browsable, with upload, rename and delete for owners and admins. The browser reads it from
the box directly, so no file byte passes through ControlClaw. See [`files.md`](files.md).

## Searching the web

Every agent created from now on can search the web, with no key and nothing to set up. The
provider is Parallel's free tier, and DuckDuckGo is installed as a one-line fallback. An agent
that already exists needs one **Update** first, because the plugins are installed while the box is
built. See [`web-search.md`](web-search.md).

## Plan limits

Creating an agent is **hard-blocked** once the org has used the agents its plan includes. The Create
button is disabled and the footer shows an "Upgrade plan" link to `/settings/billing/plan`.

- The allowance lives on `PlanConfig.includedAgents` in `app/(payments)/lib/payments.client.ts`
  (Starter 1, Team 5) — the single source of truth, mirroring the first graduated tier in
  `infra/stripe/main.tf`. Onboarding's plan cards read the same value.
- `enterprise` and `admin` are unlimited.
- No subscription (or a canceled one) → nothing can be created; the footer links to plan selection.
- An **unknown** plan slug fails closed to 1 agent rather than granting unlimited.
- `subscription.plan` holds a Stripe **price ID** in production but a plain **slug** in seeds and
  older rows. `resolvePlanSlug` handles both.

Usage counts `vm` rows with `role = "openclaw"` and `status != "deleting"` — exactly the rows
`syncAgentBilling` bills for, so the modal's number always matches the Stripe subscription quantity.
After a successful create, `syncAgentBilling` updates that quantity (best-effort; it never throws).

**Known gap — the quota check is not atomic.** It counts, then inserts. Two simultaneous creates
could both pass the check and exceed the plan. That is acceptable for a button-driven action; the
fix would be a transaction with a row lock on the org's subscription.

## Security notes

`vm` rows carry the SaaS↔VM EdDSA keypairs and the one-time bootstrap token hash. `listVms`, `getVm`
and `createVm` project through `PUBLIC_VM_COLUMNS` so those never reach the browser, and `createAgent`
returns only `{ id, name, displayName, status, createdAt }`. `listVms` also filters
`role = "openclaw"` so the org's shared mitm box does not appear as an agent.

### Every agent gets a second box

A secured agent (the default everywhere, and the only kind in production) is two boxes, not one.
The first agent an organisation creates also provisions an **org proxy** (`mitm-<id>`, a small
cx23) and a private network between the two. The agent box can only reach the internet through
that proxy: on the box every outbound TCP connection is redirected to it, DNS is answered by it,
and the Hetzner firewall around the agent box allows nothing out except the proxy's private IP
(applied when the box reports ready, so it can still fetch its packages while booting).

What that buys the customer:

- every outbound call is logged (Activity → Network) and subject to their egress rules (Egress
  filtering), including "ask before calling" rules that land in Permission requests;
- real credentials never sit on the agent box; the agent holds placeholders and the proxy swaps
  the secret in only for the domain it belongs to.

What it costs and where it shows: one extra cx23 per organisation (not billed to the customer),
created with the first agent and deleted with the last one. The proxy box never appears in the
Agents list, the quota, global search or the rule pickers (`role = "mitm"` is filtered out).
Creating the *first* agent of an org takes longer, since the network and the proxy box are created
inside the same request.

`ENABLE_MITM_PROVISIONING=false` turns this off (single secured box, open egress); leave it unset.
`AGENT_SSH_DEBUG=true` keeps port 22 open on the agent box after lockdown and tells Ansible to leave
the box's own sshd alone, mirroring the Terraform `agent_ssh_debug` flag. It is **dev only** —
production must not set it, and the value is ignored there. `HCLOUD_SSH_KEYS` names the Hetzner keys
put on a dev box, and is likewise ignored in production. Details in `docs/infrastructure.md` §4.4
and §8.

### Unsecured agents in dev

A secured box is pinned to the production ansible repo (`PROD_ANSIBLE_REPO`,
`madarco/controlclaw-ansible`, branch `main`) and needs the two-box path above, which in turn needs
the box to call back the dev server through a tunnel (`pnpm dev:ngrok`). Without the tunnel the
agent sits at `initializing`. Cloud-init itself reports success — the failure is visible only in
`/var/log/cloud-init-output.log` on the box.

Unsecured boxes use the public dev repo (`DEFAULT_ANSIBLE_REPO`, `controlclaw-ansible-test`) and run
single-box. Neither the agents console nor the onboarding flow has a secured/unsecured control, so
they read an env var instead:

```bash
ALLOW_UNSECURED_AGENTS=true   # in apps/saas/.env
```

`agentSecuredDefault()` (`app/(vm)/lib/provisioning.ts`) is the single place that reads it, and both
agent-creation paths call it. Only the exact string `true` opts out. It is a plain server var, so
Next dev picks it up on save without a restart.

**What you give up:** the pinned ansible repo, disk encryption, and mitm egress routing — the whole
point of a secured box. It is ignored when `VERCEL_ENV=production` so a stray env var cannot ship
unsecured customer agents; preview deployments do honor it.

## Files

| Path | Role |
| --- | --- |
| `app/(agents)/components/CreateAgentModal.tsx` | The dialog and its state machine |
| `app/(agents)/components/NewAgentTrigger.tsx` | Wraps any element into a trigger; owns one modal |
| `app/(agents)/components/ChoiceCard.tsx` | Template/channel selection cards |
| `app/(agents)/components/ProvisioningProgress.tsx` | The checklist shown while the box boots |
| `app/(agents)/lib/agents.rpc.ts` | `createAgent`, `getAgentQuota` |
| `app/(agents)/lib/agent-quota.ts` | Pure quota maths (unit-tested) |
| `app/(agents)/lib/agent-quota.server.ts` | DB-backed quota lookup |
| `app/(agents)/lib/agent-templates.ts` | Templates, channels, `autoSlug`, `toHostname` — shared with onboarding |
| `app/(agents)/lib/agents.schema.ts` | Zod schemas shared by client and server |
| `app/(agents)/components/AgentSettingsPanel.tsx` | One agent's page — see [`agent-settings.md`](agent-settings.md) |

## Testing it

```bash
npx tsx "app/(agents)/lib/agent-quota.test.ts"   # pure quota + slug logic
pnpm test:e2e -- agents                          # UI, no Hetzner calls
```

`/demo/agents` renders every variant (quota OK, quota reached, no subscription, loading, and the
provisioning checklist in each status) against a mock API, so you can exercise the modal without
provisioning anything.

For a **real** create against Hetzner: seed accounts start with `owner@test.example.com` on
Starter with 0 agents. Run `pnpm dev:ngrok` first so the box can reach `/api/vm-agent/ready` —
without the tunnel the VM stays at `initializing` forever and the modal sits on its last checklist
item. Set `ALLOW_UNSECURED_AGENTS=true` too, or the box cannot clone the ansible repo and stalls the
same way (see [Unsecured agents in dev](#unsecured-agents-in-dev)). To exercise the ready state without a tunnel, flip the row by hand:

```sql
UPDATE vm SET status = 'running' WHERE name = '<slug>';
```

Destroy the agent from its settings page (`/dashboard/agents/<id>` → Danger zone) when done — it
removes the Hetzner server and firewall and re-syncs billing. See
[`agent-settings.md`](agent-settings.md).

Browser agents can use [WebMCP console tools](webmcp.md) to read and manage agents with the signed-in user's permissions.
