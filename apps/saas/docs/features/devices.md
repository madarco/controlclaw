# Devices

**Where:** Console → Configure → **Devices** (`/dashboard/devices`). Two sections:

- **Browsers**: the browsers that can open your agents. Owners and admins.
- **Apps**: the MCP apps (Claude and others) that use ControlClaw for you. Every role. See
  [Apps](#apps) below.

A member sees the page with the Apps section only.

## Browsers

### What it is

Every browser that opens your agents is checked by your organization's firewall. A browser that has
opened one of your agents before goes straight in. A browser the firewall has not seen gets a
6-digit code on your organization's chat channel (Telegram, WhatsApp or Slack), and whoever is
opening the agent types it on the agent's own page. After that, that browser opens every agent in
the organization without a code.

The Devices page lists every browser the firewall will let in: which browser and system, who
opened it, when it was first and last used, and whether it came in with a code.

### Why it matters

ControlClaw's servers cannot sign anyone in to your agents. Only your firewall can, and only for a
browser someone confirmed with a code from your own channel. If our servers were ever compromised,
the most an attacker could do is make a code arrive on your phone for a browser you don't
recognise. The message says which browser, and which agent it wants to open.

### Using it

- **Remove** signs that browser out of every agent at once. To come back it needs a new code.
- **Sign out all browsers** does the same for every browser, yours included.
- Neither needs a code: they only take access away.

### Things worth knowing

- **Before anyone is approved on a channel** there is nobody to send a code to, so new browsers are
  let in without one, the same way the first channel and model changes are. When the first person
  is approved, the firewall sends them the list of those browsers. Remove any you don't recognise.
  After that, every new browser needs a code.
- **If your firewall is down**, nobody can sign in to an agent until it is back. Browsers already
  signed in keep working for up to 12 hours. The console says so instead of opening the agent.
- **One code per browser, not per agent.** The code goes over the chat channel of the agent being
  opened. Clearing your browser's cookies means a new code next time.
- **An agent or firewall that is not up to date cannot be opened.** There is no older way in: the
  console says "Update this agent" or "Update your firewall", and the Update button on its page
  fixes it. The Devices page lists the agents that need it.
- **Files, Screen, Logs and the WhatsApp code** open the same way, in a new tab on the agent.
  The WhatsApp code is shown only to owners and admins.

The design and the trust argument are in
[`docs/plans/browser-enrollment.md`](../../../../docs/plans/browser-enrollment.md).

## Apps

The MCP apps you let use ControlClaw for you, such as Claude or Claude Code. How they connect and
what they can do is in [`mcp.md`](mcp.md); the public guide is `/docs/mcp`.

- **Everyone** sees the server URL (`https://controlclaw.com/api/mcp`) with a Copy button and a link
  to the guide, and **Your apps**: their own connections in every organization, each with
  Disconnect. With nothing connected, the URL box is all the section shows.
- **Owners and admins** also see **Everyone else in** the organization, with Disconnect, and the
  **Confirmation codes in the console only** switch.
- Disconnecting needs no code: it only takes access away. The server checks the role on every
  call (`manageMcpConnections` for other people's connections), whatever the page shows.

This section used to be its own page, Settings → Connected apps. `/settings/connected-apps` now
redirects to `/dashboard/devices#apps`.
