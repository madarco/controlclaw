# The Mac app: your agent in a native window

Your agent runs on a box of its own, and most of the time you talk to it in the console or over a
chat channel. The **OpenClaw Mac app** is the third way: the same agent, in a native app on your
Mac, with your files and your keyboard.

It reaches the agent over **your own Tailscale network**. Nothing about the agent is published to
the internet for this, no port is opened, and the session does not go through ControlClaw. It is your
Mac talking to your box. ControlClaw does the part that needs a decision. It shows you every device
that can drive the agent, and lets you cut any of them off.

The section is on the agent's settings page (`/dashboard/agents/<id>`), under **Mac app**.

## What you need first

The agent has to be **on your Tailscale network**, with **Tailscale SSH** on. That is the
[Tailscale](tailscale.md) section, one step above this one. Until it is, the Mac app section says so
and points you there. There is deliberately nothing to copy, because the app finds the agent by its
name on your tailnet and no other address would work.

You also need the app itself, from OpenClaw. Its own notes on remote mode are at
[docs.openclaw.ai/platforms/mac/remote](https://docs.openclaw.ai/platforms/mac/remote).

## Connecting

The section prints the exact values. In the app, **Settings → Gateway**, connection mode **SSH**:

| Field | What to type |
| --- | --- |
| **SSH target** | `controlclaw@<your-agent>.tailXXXX.ts.net` |
| **Gateway port** | `18789` (both the local and the remote one) |
| **Gateway token** | the agent's own token. See below. |

The app opens an SSH tunnel to the box and talks to OpenClaw through it. If you would rather do it
by hand, the section has the one-liner too:

```
ssh -N -L 18789:127.0.0.1:18789 controlclaw@<your-agent>.tailXXXX.ts.net
```

Point anything that speaks to an OpenClaw gateway at `ws://127.0.0.1:18789` on your Mac while that
tunnel is open. The CLI works that way too.

### The gateway token

OpenClaw asks for a credential, and the agent's is a token in a file on the box. The section shows
you the command that prints it:

```
ssh controlclaw@<your-agent>.tailXXXX.ts.net cat /opt/controlclaw/keys/openclaw_gateway_token
```

That is a command, not a value, on purpose: **ControlClaw does not hold that token and will not pass
it on.** It is generated on the box when the agent is built, it never leaves it, and the only reason
you can read it is that it is your box and you are on your own network.

Treat it the way you would a password for the agent. A Mac that has it can drive the agent until you
either cut the device off here or rotate the token on the box
(`openclaw config set gateway.auth.token …`, which signs every other device out too).

## Devices

Below the settings is every device the agent's gateway knows about:

- **Waiting for you.** Something has asked for access and has not got it. **Approve** lets it in,
  **Refuse** turns it away.
- **Approved.** Everything that may drive the agent, whether it is connected right now or not.
  **Cut off** revokes one. It loses its session at once and cannot come back without being approved
  again.

Each row says what the device calls itself, what kind of client it is, what it is running on, and
when it was last seen.

Three kinds are worth telling apart. An **Operator** is somebody driving the agent, and the Mac app
is one. A **Node** is a machine lending the agent a capability rather than steering it. A **Console
browser** is a tab you opened with the console's **Open** button. Those pair themselves every time you
click it, so **Cut off** is not offered for them. Removing one would only sign that tab out, and the
next Open would put it straight back.

### Every change needs a code

Letting a device in gives it the control over the agent that you have: its files, its tools, its
model budget. So it goes the same way a [Tailscale](tailscale.md) join does. Your **firewall** sends
a **6-digit code** over one of the agent's own channels, with a line saying what it confirms, and you
type it back. Before anybody is approved anywhere, the first change applies straight away.

Refusing and cutting off need a code too, even though neither grants anything. That is deliberate:
they are how you take access away under pressure, and something that could quietly drop a device
could lock you out of your own agent.

Everything that happens here is on the [Activity](activity.md) page: asked for, let in, refused,
cut off.

## What actually gets approved, and when

Worth knowing, because it decides what you will see.

Over the **SSH tunnel** the agent's gateway sees the connection arriving on its own loopback
interface, with a valid token. That counts as local, so OpenClaw pairs the device **silently**: your
Mac appears under **Approved** without ever having been in **Waiting for you**. The token is what let
it in, and cutting it off here is how you take that back.

**Waiting for you** does fill up, in two cases:

- a device already approved asks for **more** than it had, meaning a wider role, extra scopes, or an
  identity that changed and has to be re-approved;
- the gateway is published on your tailnet rather than tunnelled, which is the optional setup below.

## Publishing the gateway on your tailnet instead

There is a second route: instead of tunnelling, OpenClaw can serve its gateway on your tailnet
directly (`tailscale serve`), still with **no public port**. The app then connects to
`wss://<your-agent>.tailXXXX.ts.net` with the certificate pinned, and needs **no token at all**.
Your Tailscale identity gets it to the door, and your approval here lets it in.

That is the better story, and it is not on by default, because it moves the decision about who may
reach the agent onto your tailnet's ACLs and takes the gateway off loopback. It is an opt-in your
operator applies to the box: the patch and the reasoning are in
`infra/ansible-patches/t93-gateway-tailnet-device-approval.patch`. Ask us if you want it on.

The tunnel is the default because it needs nothing changed, keeps the gateway on loopback, and works
on every agent today.

## Gotchas

- **Tailscale SSH has to actually be allowed.** The section prints the target; whether you may log
  in is your tailnet's `ssh` rules. If the app hangs on connecting, look there first. Same advice as
  in [Tailscale](tailscale.md).
- **A stopped agent has no device list.** OpenClaw's gateway holds it, so the section says to start
  the agent rather than showing an empty list as though nothing were paired.
- **"The agent is busy" is not "nothing is paired".** Right after a restart the gateway will not
  answer for a few seconds. The section says which of the two it is, because only one of them is
  safe to act on.
- **Unsecured agents cannot use this.** There is no firewall behind them, so nothing can carry the
  confirmation a device change needs. The section says so and the buttons are off.
- **Members can look, not change.** Seeing what can reach an agent is not a change; letting
  something in is an owner/admin one, like everything else that reaches your firewall.
- **A rebuilt box forgets its devices.** Destroying and recreating an agent gives it a new gateway
  and a new token, so every device has to be set up again.

## How it is built

- **The box** (`rust/bins/vm-agent/src/boxside/devices.rs`, `routes/devices.ts`) answers `GET /devices` with
  OpenClaw's own pending and paired lists, and `POST /devices/approve|reject|remove`. It reads them
  over the gateway socket it already keeps open (`device.pair.list` and friends, 30-80 ms) and falls
  back to the `openclaw devices` CLI when that socket is down. The CLI costs a ~240 MB Node
  start-up, so it is never the first choice, and the listing is single-flighted and cached for a few
  seconds (`once.ts`) because the console polls it.
- **The write side is firewall-signed only.** `/devices/*` takes a token with purpose `devices`,
  minted by the organisation's firewall. The control plane can read the list and can *ask* for a
  change; it cannot make one. `rust/bins/mitm-agent/src/core/devices.rs` holds no store at all, since
  the gateway owns the device list. It mints the code and forwards the call, nothing else.
- **The console** (`app/(mac)/`) reads the box live on every poll and keeps no copy: a device the
  owner removed on the box must never still read as approved here. The only rows it stores are the
  confirmation-code round trips (`agent_device_change`), the same shape the Tailscale, channel, model
  and app-connection changes use.
- **The label in the code message is read from the box**, not taken from the browser, so the name in
  the message is the gateway's name for the device that is actually waiting.
