# Kill switch: stopping an agent in a hurry

Sometimes you need an agent to stop, now. It is doing something you did not ask for, a key has
leaked, someone has got into a chat it listens to, or you simply do not know what is happening and
want it to stop while you find out.

The kill switch is the octagon button in the top bar of the console, on every page. Two taps stops
everything.

## What it does

When you turn it on, for the whole organization or for one agent:

- **Your firewall cuts the agent off.** No model calls, no web, nothing on any connected channel.
  Not "asked to stop". Cut off, at the box every agent's traffic goes through, by a flag the agent
  has no way to reach.
- **OpenClaw is stopped**, so it stops reading its chats and stops writing files.
- **Everything waiting for you to approve it is turned down.** A queue of approvals for an agent you
  have just stopped is the last thing you want to come back to.
- **It is cut off from the organization's [brain](brain.md)**, which refuses its calls until the
  stop is released. For the whole organization, the brain's own AI calls stop too.
- **The machine stays up.** The disk stays unlocked, [shell access](shell-access.md) and
  [Tailscale](tailscale.md) still work. Nothing is deleted and nothing is lost, so you can look at
  what happened.

Your agents show "Stopped by kill switch" on their cards and on their own pages, a red band runs
across the top of the console for everyone in the organization, and every owner gets an email. It is
all on the [Activity](activity.md) page too, with who did it and when.

## Turning it on never needs a code

Every other change that goes through your firewall needs a
[six-digit confirmation code](consent.md) on one of your channels. This one does not, in this
direction, and that is deliberate. Turning it on only ever takes things away, and the reason you are
reaching for it may be that you no longer trust the channel the code would arrive on.

You type `STOP` to confirm instead, so it cannot be hit by accident.

## Turning it off does need one

Lifting the stop puts your agents back on the internet and starts OpenClaw again, so it needs the
same code as any other firewall change. Your firewall sends six digits over one of your channels,
with a line saying what it confirms, and you type them back. If you have never approved anybody on
any channel there is nobody to ask, so it applies straight away, the same rule the rest of the
console follows.

Everything goes back to how it was, including agents that were already stopped before. An agent you
had turned off yourself stays off.

### How the code gets out at all

The code is sent by one of your agents, on one of your own channels, and the stop has just turned
every agent off. So asking to lift it opens a ten-minute window on **one** agent: OpenClaw starts
there and your firewall lets it reach that channel's own service, and nothing else. No model, no
web, no other destination, so it can carry six digits and it still cannot do anything. The window
shuts the moment you type the code, get it wrong five times, let it expire, cancel, or press Stop
again, and the agent goes straight back to being cut off.

If one of your agents was stopped on its own and the rest are running, no window is needed: the code
goes through an agent that never stopped.

## If your firewall itself is down

"My firewall is not answering" is one of the shapes an emergency takes, so the switch does not
simply fail. Each agent is cut off at its cloud provider instead. The rules on the machine are
narrowed to one port, the one its neighbour uses to unlock its disk after a reboot, and nothing else
gets out. The console says so in as many words, because it is a different promise from the firewall
lockdown and should not look like the same one.

While that is what is holding your agents you cannot lift the stop, because there is no firewall to
send you a code and we are not going to skip the code quietly. Get the firewall back first. Your
agents stay stopped in the meantime, which is the safe direction.

## It survives reboots

The lockdown lives on your firewall, in a file only that box can read. So:

- a firewall that reboots, or updates itself, puts the stop back seconds later;
- an agent that reboots comes back with its internet already gone, and the firewall stops OpenClaw
  again within the minute, without ControlClaw being involved at all;
- an agent you create while everything is stopped comes up stopped too;
- and if a firewall is rebuilt, or put back from a backup taken before you pressed the button, the
  console notices on its next heartbeat and sends the stop again.

## Who can do it

Owners and admins. Members see the state everywhere it is shown, because an agent that is cut off is
not a detail to hide from the people relying on it, but they cannot work the switch.

---

## How it works

For people changing this code. Everything above is what a customer needs.

### The three layers

| Layer | Where | Can a compromised agent undo it? |
| --- | --- | --- |
| `locked` in the proxy's identity map | the org firewall (`rust/bins/cc-proxy`) | No. Nothing on the agent box is consulted. |
| OpenClaw stopped | the agent box (`POST /kill/apply`, firewall-signed) | It can start it again, which is why the firewall re-applies this every minute. |
| Cloud firewall rules | Hetzner, when the firewall cannot be reached | No. Applied from outside the box. |

The one exception to "nothing gets out" is the code window below.

The proxy refuses a locked VM at all four places a connection can leave: the passthrough hook
(`tls_clienthello`), the layer hook (`next_layer`, which builds residential exits and raw tunnels),
the HTTP hook (`request`) and raw TCP (`tcp_start`). The one exception is the control plane's own
host, because the vm-agent's control channel and the disk-unlock relay ride it. Since 2026-10-28 that
traffic is inspected like everything else, not passed through: the request has to be for the control
plane's host itself, so a `Host:` header (or a passthrough to the same CDN) cannot borrow the
allowance. Backups wait until the agent is released.

The stop is applied above the update window, so a box that was mid-update when somebody pressed Stop
does not keep its allowance to fetch packages.

### The store

`rust/bins/mitm-agent/src/core/kill.rs`, encrypted under the box key like the channel and Tailscale
stores. `org` is a flag rather than a list of ids, which is what makes an agent provisioned during an
org-wide stop come up locked.

The order in `applyEngage` is the safety argument. It writes the store and rebuilds the proxy config
first, so egress is dead before anything that can fail is attempted. `applyRelease` is the mirror,
putting OpenClaw back before the lockdown comes off, so every crash window leaves the organization
stopped rather than open. `onLockedChanged` goes through `publishKillSwitch`, which falls back to
rewriting the last config when the control plane cannot be reached. A stop must not fail because a
rules fetch did.

### The fallback rules

`killSwitchFirewallRules` in `app/(vm)/lib/hetzner.ts` keeps the two inbound rules the standard
lockdown has, 80 and 443 from the proxy box, so the console and the control plane still reach the
box. Outbound narrows to `tcp/3920` to the firewall's private IP, which is the tang gate and nothing
else. It never opens port 22, whatever `AGENT_SSH_DEBUG` says.

`applyEgressLockdown` runs on every `/ready` and refreshes rules that have drifted, so it asks
`killSwitchRulesFor` what the desired rules are. Without that it would hand a stopped agent its
egress back the moment it rebooted.

### The code window

`KillCodeWindow` in `kill-store.ts`, `code_until` in the identity map, `CHANNEL_HOSTS` and
the code-window check in `rust/bins/cc-proxy/src/http/policy.rs`. It exists because the round on a real pair proved the switch was
otherwise **one-way**: with every agent stopped, `kill.release` answered "Could not reach you on any
connected channel (The agent is not running)", and there was no way back.

`release()` sorts the code routes so an agent that is NOT stopped is tried first, and opens a window
only when every route's agent is locked. It opens egress before starting OpenClaw, because the box
dials its channel as it comes up. `confirm` clears it before `applyRelease` (which starts everything
anyway); a wrong code keeps it until the tries are gone; `cancel` and a fresh `engage` shut it.

The trade is stated rather than hidden: ten minutes, one agent, the channel providers' own hosts.
The alternative is a switch an owner cannot undo, which is worse.

### Why releasing is refused rather than waved through

`releaseNeedsCode` reads `vm.codeRecipients`, the firewall's own mirrored list of who it can send a
code to. With no firewall and somebody approved there is no way to take consent, and the one thing
this feature must not do is skip consent because the thing that takes consent is broken. With nobody
approved there is no consent to take, so it applies, under the same trust-on-first-use rule as
everywhere else.

### Shipping it

The vm-agent and the proxy both changed, so it needed a Rust release after merge (root `CLAUDE.md`, "Shipping agent changes"). Until that is done no real box has
`POST /kill/apply` or the proxy's `locked` check. The control plane's own `stopVm` and the
cloud-firewall fallback still work, but the firewall lockdown does not.
