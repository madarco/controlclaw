# Firewall logs

The Firewall page has a **Logs** button that opens `/dashboard/firewall/logs`. That page has one
button, **Open logs**, which opens the firewall's own Logs page in a new tab
(`https://<firewall>/__cc/doctor/logs/`). It shows what each service on the firewall wrote and the
output of its last update, without SSH. The health check links to it ("Firewall logs") when the
firewall is up but something on it is wrong: the proxy stopped, or an agent cannot use its DNS or
proxy, or the firewall did not answer a check.

Only owners and admins can open it, as with the rest of the Firewall page.

## Zero trust

The logs never pass through ControlClaw. They can name the sites your agents reach, so they are read
on the firewall and served from there, the same way an agent's Logs are read on the agent. The
console signs a 60 s open intent with the firewall row's key. The firewall checks that intent and
that this browser is already enrolled (it never enrolls a new one here; open a working agent first),
then gives the tab a two-hour cookie scoped to the Logs page. Revoking the browser on the Devices
page, or the emergency stop, ends it.

The console learns one thing: whether the firewall can serve the page (`open_fw_logs` on its
heartbeat, stored as `vm.access.firewallLogs`).

## What the page shows

- **Summary.** At the top: how many services are running (or which are failing), the optional
  ones that are off, since when the firewall agent has been up, a chart of the lines in the range by
  level, and the number of errors and warnings. Pressing a count filters the journal to that level.
- **A failing service** is named in a red banner over everything, with its restarts and exit code,
  **Show its lines**, and **Repair with Doctor** (the sidebar's Doctor link; not on a standalone
  firewall, which has no Doctor). A failed last update gets its own banner the same way.
- **Services.** A list beside the journal (above it on a phone), one row per service with a dot and
  its state: green running, red failed or crash-looping, amber stopped or starting, grey off (Team
  chat and Tailscale are off unless the organization uses them). Pick one to see only its lines,
  with what it does, since when it has been in that state, its restart count and its exit code.

  | Row | Unit | What it does |
  | --- | --- | --- |
  | Firewall agent | `controlclaw-mitm-agent` | Rules, sync with the console, this page |
  | Proxy | `controlclaw-mitmproxy` | Every request the agents make |
  | Caddy | `caddy` | HTTPS for the firewall and the agents' addresses |
  | DNS | `dnsmasq` | Name lookups for the agents |
  | Tang | `tangd.socket`, and its per-connection `tangd@…` instances (read through `system-tangd.slice`) | Unlocks the agents' encrypted disks |
  | Disk encryption | `cc-secure` | The firewall's own encrypted disk |
  | Team chat | `clickclack` | ClickClack, when Team chat is on |
  | Clock | `chrony` | Time for the firewall and the agents |
  | Tailscale | `tailscaled` | Only listed when installed |
  | Updates | `cc-reprovision` | Progress messages of an in-place update |

- **Last update run.** The output of the most recent update (or, on a firewall that was never
  updated, its first setup), as ansible wrote it, oldest line first, with failures in red. The head
  says how the last update ended and shows the counts from ansible's PLAY RECAP line (ok, changed,
  failed, skipped). The row in the list shows the version, or Failed.
- **The journal.** Newest first. Time (your local time zone), service, level and message. systemd's
  own lines (Started, Stopped, Failed with result …) are marked `sys` and pass every level filter.
  Errors and warnings are tinted red and amber. On 24 h each line has its date.
- **Controls.** Search, level (All, Warnings and errors, Errors), time range (15 min, 1 h, 24 h),
  refresh, and **Pause**. The page reads again every 10 seconds while the tab is visible, but only
  once the previous read has answered: a slow firewall is waited for, not asked again. **Pause**
  stops those reads (the pill says Paused instead of Live); a new range, service or refresh still
  reads.
- **When a read fails.** The page says why and offers **Try again**: the firewall did not answer
  within 45 seconds, it could not be reached, it answered with an error, or access has expired. If
  an earlier read worked, its lines stay on screen under an amber banner that says when they were
  read.
- **A firewall too old for the page** says so instead of an empty journal, with a link to the
  Firewall page, where Update is.

The demo at `/demo/firewall-logs` has every state (`?s=healthy`, `service`, `dns`, `crashloop`,
`run`, `update-failed`, `capped`, `stale`, `loading`, `old`, `empty`, `error`, `slow`, `hang`), in
the firewall's own frame.

## What is removed

Before a line leaves the firewall, it masks every secret value the firewall holds: the keys of its
encrypted stores (provider API keys, channel bot tokens, Google and AgentMail credentials, Twilio
tokens, connector secrets), its key files and the proxy's CA key, the proxy's credentials and the
Team chat tokens. It also masks anything shaped like a credential (`token=`, `key=`, `secret=`,
`password=`, `code_verifier=` and similar, `Bearer` values) and shortens phone numbers to their last
four digits. The patterns are the same as the agent's Logs (`@controlclaw/log-redact`).

## Gotchas

- **"Update your firewall to open its logs."** The firewall is on a build from before this page, or
  it lacks the helper the page reads with. Press **Update** on the Firewall page.
- **The firewall is down.** The page is served by the firewall, so it cannot open then. The Firewall
  page (power on, reboot, rebuild) is the place; the health check sends you there instead.
- **"Only the newest 3000 lines are shown."** A busy proxy fills 24 hours quickly. Pick one service or
  a shorter range.
- **Last update run after the first update to this build** shows the tail of the whole log (up to
  2000 lines), not just that run: the run that installs the new `cc-reprovision` was started by the
  old one, which did not record where it began. Every later update shows only its own run.
- **Tang is read through its slice, not a unit glob.** Tang starts one `tangd@…` unit per
  connection. Until T-tang the disk report connected once a minute, so a firewall up for a week had
  tens of thousands of them in its journal ([why](../../../../docs/ops/t-tang-tangd-instances.md)).
  A box with the fix has a handful.
  `journalctl -u 'tangd@*.service'` turns that into matches for every one (about 17 ms each), and a
  read took minutes: the page stayed on "Loading…" (T-fwlogsfix). The helper now matches
  `_SYSTEMD_SLICE=system-tangd.slice`, plus systemd's "Main process exited" and "Failed with result"
  lines by message id, and the mitm-agent keeps only the lines of the service asked for. The
  instances' "Started" and "Deactivated successfully" lines are no longer read; they were dropped as
  noise anyway.
- **A slow read.** Reading 24 hours of a busy firewall can take several seconds. Two tabs, or a
  refresh while a read is still out, share the read that is running on the firewall rather than
  start another.
- **WireGuard** is not on the firewall. Owner access over Tailscale is, when it is turned on.

## How it is built

- Reading: the mitm-agent runs as `controlclaw` and cannot read other units' journals. One root
  helper, `/usr/local/bin/cc-fw-logs` (controlclaw-ansible `files/cc-fw-logs`, granted by
  `/etc/sudoers.d/controlclaw-fw-logs`), reads them. It takes a service name or `all`, never a unit,
  path or journalctl option, and clamps the numbers. `cc-fw-logs run` prints
  `/var/log/ansible-pull.log` from the offset `cc-reprovision` saves in
  `/opt/controlclaw/state/update-log-start` when a run starts.
- Box, the data: `rust/bins/mitm-agent/src/core/fw_logs.rs` (catalog, journal parsing, `systemctl show`
  states, redaction), types in `fw-logs-types.ts`. Secrets: `firewallSecrets()` in `src/index.ts`,
  shared with Doctor.
- Box, the page: `src/fw-logs-page.ts`. `/__cc/doctor/logs/open` takes the intent (Caddy already
  hands `/__cc/doctor/*` to the mitm-agent, so no Caddyfile change), then `/`, `app.js` and
  `data?range=&service=`; the header, sidebar and stylesheet are the firewall's shared shell
  ([agent-pages.md](agent-pages.md#the-firewalls-pages)). Access: `authorizeFirewallPage` and `firewallDeviceActive`
  in `src/access.ts`.
- The viewer: the console's `FirewallLogs` (`packages/console-ui`), bundled by
  `apps/firewall-panel/scripts/build-fw-files.mjs` from `apps/firewall-panel/fw/fw-logs-main.tsx` and inlined into
  the mitm-agent's single `dist/index.js` through tsup `define` (as Doctor's xterm is), so the
  deploy script and the role still copy one file. Demo: `/demo/firewall-logs`.
- Console: `orpc.firewall.openLogs` → `openFirewallLogs` (`app/(mitm)/lib/firewall-logs.server.ts`)
  → `openLink(..., "firewall-logs")`. Page: `app/(mitm)/components/FirewallLogsPage.tsx`.
- Tests: `cargo test -p mitm-agent fw_logs` in `rust/`,
  `app/(mitm)/lib/firewall-logs.test.ts`, `e2e/firewall-logs.spec.ts` (the demo).
