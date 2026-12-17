# Agent access: hostnames, the proxy, and the Open button

Every agent has an address, `https://<handle>.ccl.bot`, and the console's **Open**
button lands you inside your OpenClaw workspace in one click. This page explains what happens in
between, what protects your agent, and the few things worth knowing.

## What you see

- Your agent's **handle** (the subdomain you picked when creating it) is its hostname. The card
  shows it in full. Handles are unique across all of ControlClaw, like usernames.
- **Agents created before the move to `ccl.bot` keep `<handle>.vm.controlclaw.com`**, and keep it
  for good: their certificate, your bookmarks, and every webhook and sign-in callback already point
  there. New agents, and a new organisation's firewall, get `<handle>.ccl.bot`. One organisation
  can have both. Nothing moves an existing agent to the new name.
- **Open** appears when OpenClaw is running. It opens a new tab on your agent's address, passes
  through your organization's firewall for a moment, and signs you in. A browser that has opened
  one of your agents before goes straight in. A new browser gets a 6-digit code on your
  organization's chat channel and types it on the agent's page, once. See [Devices](devices.md).
- Reloading the tab keeps you signed in for 12 hours. After that, or in a new browser, use
  **Open** again. Visiting the address directly without going through the console shows "This
  agent is private".

## What protects the agent

Three checks, none of them made only by ControlClaw's servers.

1. **Your membership, checked by ControlClaw.** When you click Open, ControlClaw checks that you are
   a member of the organisation that owns the agent and which role you hold, and signs a one-minute,
   single-use *open intent* for that agent. It cannot sign you in by itself.
2. **Your browser, checked by your firewall.** The intent goes to your organization's firewall with
   your browser. The firewall only continues for a browser that was enrolled with a code sent over
   your own chat channel (or, before anyone in the organization is approved on a channel, it enrolls
   the browser and tells the owner later). Only then does it sign the ticket your agent accepts, with
   a key the agent has trusted since it was created. The ticket works once, for one minute, in the
   browser that started the Open. The box turns it into a session cookie that carries your role:
   that is what lets the box refuse a member's attempt to change files from the [Files](files.md)
   page rather than trusting the console to have hidden the buttons.
3. **OpenClaw's own pairing.** After those checks, the box hands your browser OpenClaw's own
   bootstrap link, which pairs the browser as a device of your agent. ControlClaw never sees your
   gateway token: it lives in a file on the box and never leaves it.

An agent or a firewall that is not up to date cannot be opened; the console says "Update this
agent" or "Update your firewall". If the firewall is down, new sign-ins wait until it is back.

If you rotate the gateway token yourself on the box (`openclaw config set gateway.auth.token …`),
the console can still open the page, but OpenClaw will then ask for the new token. That is by
design: it is how you make sure nobody, including ControlClaw, gets in without your token.

## The proxy in the middle

`*.ccl.bot` and `*.vm.controlclaw.com` resolve to a single proxy box that ControlClaw runs. It looks only at the
server name in the TLS handshake to decide which box to forward to, then passes the encrypted
bytes through. It never holds a certificate or a key, so it cannot read your traffic. What it
can see is which agent is being opened and from which IP, which is also what it uses to limit
abusive connection rates.

Your box gets its own certificate for its hostname, renewed automatically: from Let's Encrypt, or
from ZeroSSL when Let's Encrypt refuses. The first certificate is issued a minute or two after the
box boots; until then **Open** may briefly fail with a certificate error. Try again shortly.

### Widgets: a second name for each agent

HTML widgets in the OpenClaw dashboard (a diagram page the agent draws, an MCP App) run in a frame from
a second name, `sandbox.<agent's pool name>`, so that a widget's HTML never runs on the dashboard's
own address. That name goes through the same proxy and has its own certificate.

It is signed in like the dashboard. The first widget you open sends its frame once through the
dashboard's own address, which checks you are signed in, and comes back with a sign-in for the widget
name alone. Opened any other way, the widget name answers "Not available". The details, and what else
protects it, are in [the security design](../../../../docs/security-design.md#the-widget-sandbox-html-widgets-and-mcp-apps).

Widgets need the agent and the proxy box to be updated, and are turned on for all agents after the
proxy is. Until then widgets say "Widget sandbox host is unavailable". Safari before 16.4 cannot open
widgets: it does not say that a request is for a frame, so the widget name refuses it.

### Why there are two domains

Let's Encrypt issues at most 50 new certificates per domain per week. On 29 September 2026 test
boxes used up `controlclaw.com`'s allowance and new agents went without a certificate. `ccl.bot` has
an allowance of its own, and it is shorter to type.

It is also a different *site* from the console at `controlclaw.com`, which browsers treat as a
security boundary: a page on your agent can no longer set cookies the console will read. The same
boundary affects two console features that talk to a `ccl.bot` agent from the console's own page —
see [Files](files.md) and [the live browser](agent-browser.md).

How the proxy knows which domain a box is under, and how a new domain is rolled out:
[`docs/infrastructure.md`](../../../../docs/infrastructure.md) (§4.4b, *Hostnames*).

## Network exposure of a box

| Port | Reachable from | Purpose |
| --- | --- | --- |
| 443 | the proxy only | Your agent's dashboard and ControlClaw's control calls |
| 80 | the proxy only | Let's Encrypt certificate checks |
| 22 | anywhere, **debug flag** | SSH for ControlClaw operators. Closed when `agent_ssh_debug` is off |

Nothing else is open. The vm-agent's port (3102, and 3100 while boxes move to it) is not reachable
from the internet; the console reaches it through the same 443 path.

While SSH is open, an operator can still tunnel to the gateway directly:

```bash
ssh -N -L 18789:127.0.0.1:18789 root@<box-ip>
# then open http://127.0.0.1:18789/ and paste the token from /opt/controlclaw/keys/openclaw_gateway_token
```

## Gotchas

- Automated web chat tests need a foreground tab; see [background chat rendering](../../../../docs/ops/t113-webchat-investigation.md).
- **Popup blockers.** Open uses a new tab. The console opens it inside your click, so blockers
  should allow it; if yours does not, allow popups for the console.
- **Handles are global.** If "support" is taken by anyone, pick another handle. Names of agents
  being deleted free up as soon as the deletion finishes.
- **Certificate limits.** Let's Encrypt allows about 50 new certificates per week under
  `controlclaw.com`. Each agent takes two (its name and its widget name), so that caps new agents at
  about 25 a week across all customers; after that ZeroSSL issues them, which can take longer.
- **The link in Open is single-use.** Copying the URL from the address bar of the new tab and
  sharing it does nothing: the intent and the ticket are each used once, the ticket only works in
  the browser that started the Open, and the session lives in a cookie.
- **Recreating an agent under the same handle.** The address stays the same but OpenClaw behind it
  is new, and your browser still holds the old one's pairing. Open notices this (each box reports
  a short id derived from its gateway token) and clears what the old OpenClaw left in the browser
  before pairing, so you land in the chat instead of on "Approve this browser". Boxes created
  before 2026-09-21 do not do this: clear the site data for the agent's address, or use a private
  window once.

## How it is built

```
Browser ──TLS (SNI=<handle>.<domain>)──▶ proxy box: HAProxy :443 ──ciphertext──▶ agent box
                                                                                            Caddy :443 (Let's Encrypt)
  /__cc/login, /__cc/session, /__cc/verify, /__cc/logout ──▶ vm-agent 127.0.0.1:3102 (login shim)
  /__cc/agent/*  (prefix stripped)                        ──▶ vm-agent (control plane, bearer JWT)
  everything else, after forward_auth /__cc/verify        ──▶ OpenClaw gateway 127.0.0.1:18789
```

- **Open intent and ticket**: `openAgent` (`app/(vm)/rpc/vm.rpc.ts` → `open-link.server.ts`) signs
  an open intent with the firewall row's key after the usual organisation check; `canWrite` is the
  `manageAgents` permission. The firewall signs the box ticket `{ vmId, purpose: "browser-login",
  c, deviceId, canWrite, jti, exp: 60s }` with its own key, which the box pins. Both travel in URL
  fragments, so neither reaches a server log. Details, cookies and purposes:
  [`docs/infrastructure.md`](../../../../docs/infrastructure.md) §3.5 and
  [`docs/plans/browser-enrollment.md`](../../../../docs/plans/browser-enrollment.md).
- **Session**: HS256 cookie `__Host-cc_session` signed with a per-box secret generated on first
  start (`/opt/controlclaw/keys/session_secret`), 12 hours. Verified by `GET /__cc/verify`, which
  Caddy calls before every request including the WebSocket upgrade.
- **Origin**: `/__cc/verify` also checks that the request came from this box's own origin, and
  nothing else. Every agent box and the console share `controlclaw.com`, so they are one **site**
  and `SameSite=Lax` stops nothing between them: without this, a page on box A could open
  `wss://B/` in the browser of somebody signed in to B and drive B's agent. A cross-site top-level
  navigation is let through — that is somebody clicking a link to their agent, and everything after
  it is same-origin. The same check guards the ticket exchanges, the live browser and the file
  explorer, through one helper (`@controlclaw/origin-guard`). It depends on Caddy's `forward_auth`
  passing `Origin`, `Sec-Fetch-*` and `X-Forwarded-Method` through, which it does by copying the
  request's headers. The model, and what a new route has to do, is in
  [`security-design.md`](../../../../docs/security-design.md#boxes-and-the-console-share-one-site-so-origin-checks-are-load-bearing). It carries the ticket's
  `canWrite` claim and nothing else about you — the box never asks the control plane who is behind
  the cookie. The claim is present only when true, so a session minted before it existed (or by an
  older control plane) reads as read-only; the file explorer's write routes are the only ones that
  check it, and they answer 403 `read_only`. The live-browser cookie carries no such claim:
  watching is watching. The claim is fixed for the cookie's 12 hours, so a role change — or a
  removal from the organisation — reaches a box only when the next pass is minted; that is already
  true of the session itself, which is what makes it acceptable here.
- **Pairing**: after a valid ticket, the vm-agent runs `openclaw dashboard --json` and rewrites
  the returned bootstrap URL onto the public origin. This pairs the browser as an operator device
  without a manual approve (verified live). It is per browser and per Open, not per member: the box
  knows nothing about who is in the organisation, and every role that can open an agent gets a
  pairing link the same way. The CLI gets 40 s in all and one retry — when OpenClaw says its
  gateway is not ready, and also when our own clock killed the CLI, which is what a box under
  memory pressure looks like. Two Opens at once share one run rather than starting a second
  ~240 MB process on the box that was already too slow to answer the first. Each failure is logged
  on the box as `[access] openclaw dashboard failed (attempt n): <OpenClaw's reason>`
  (`journalctl -u controlclaw-agent`). When it still fails, the page says **"Couldn't pair this
  browser"** and gives OpenClaw's own reason — it used to say "Your agent is still starting" at
  boxes that had been up for hours, which was both untrue and impossible to act on. **Continue
  anyway** is still there and still goes to `/#token=<gateway token>`: that works for a browser
  paired on an earlier Open, but OpenClaw 2026.9.5+ shows a new browser "Approve this browser",
  which nobody can do from the console.
- **Routing**: the proxy rebuilds `/etc/haproxy/routes.map` every 20 seconds from Hetzner server
  labels `cc-role=agent` and `cc-host=<handle>`, set at creation, using a read-only token.
  Labels exist before the box boots, so the route is live before the first certificate request.
- **Control plane**: `callVmAgent` in `app/(vm)/lib/vm-command.ts` targets
  `https://<handle>.<domain>/__cc/agent/<path>`, and the box accepts its key only for the lifecycle
  and status routes on `CONTROL_PLANE_ROUTES` (`rust/crates/cc-auth/src/console.rs`). It has no route
  that signs a browser in, reads logs or files, or shows the WhatsApp code.

Files: `rust/bins/vm-agent/src/boxside/access.rs`, `rust/bins/vm-agent/src/boxside/session.rs`,
`roles/controlclaw/tasks/caddy.yml`, `roles/controlclaw/templates/Caddyfile.j2`,
`roles/controlclaw/tasks/proxy.yml`, `roles/controlclaw/templates/haproxy.cfg.j2`,
`roles/controlclaw/files/cc-proxy-routes.py`, `infra/proxy.tf`, `infra/hetzner-firewall.tf`.
Design and threat model: `docs/plans/blind-proxy-and-remote-access.md`.
