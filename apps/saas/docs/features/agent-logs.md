# Agent logs

Each agent's settings page has a **Logs** button that opens `/dashboard/agents/<id>/logs`. That
page has one button, **Open logs**, which opens the OpenClaw gateway log in a new tab on the agent
itself (`https://<agent>/__cc/logs`), read live from the box, with the agent's own header and
sidebar ([Agent pages](agent-pages.md)). It is the first place to look when an agent is not answering.

The log can hold what people wrote to the agent and what its tools fetched, so it never passes
through ControlClaw. Opening it works like opening the agent: the firewall checks that this browser
is enrolled (or asks for a code) before the agent lets it in. See [Devices](devices.md).

## What the page shows

- **Service.** Whether OpenClaw is running on the box, since when, how many times systemd
  restarted it, and the exit code when it crashed. When it is not running the page says so and
  shows the last lines it wrote plus the service journal, so the reason is visible without SSH.
- **Chart and counts.** Lines per five minutes over the last hour, stacked by level (errors red,
  warnings amber), and the number of errors and warnings. Press a count to show only those lines;
  press it again for all. Both are worked out from the lines the page holds (up to 2,000), so on a
  busy agent they may not reach back a full hour: the note then reads "since 14:05" and the older
  bars are drawn as dashed outlines. An agent that wrote nothing in the last hour (stopped,
  crashed) gets the hour before its newest line.
- **The log.** Newest first, the same as the firewall's Logs page: the last 300 lines on open,
  then a live tail, each new line at the top. Lines are ordered by their time, so systemd's lines
  that arrive late (after a restart the page reads the log again) go in where they belong, not at
  the top. A stack trace reads bottom to top, like the rest. Each line has the time (your local
  time zone), the level as a small badge (an icon for warnings and errors), the OpenClaw subsystem
  (`gateway/ws`, `agents/agent-command`, …) in its own colour, and the message. On a phone the
  time, level and subsystem are on one row (a long subsystem wraps in its own column) and the
  message on the rows under it; on a wider screen a long subsystem is cut short, and hovering it
  shows it whole. Warnings and errors have a coloured left border.
  Lines from systemd (`Started openclaw.service`, `Main process exited`) are shown inline with a
  power icon and the subsystem `systemd`, so a gap in the log has an explanation next to it.
- **Controls.** Level filter (All / Warnings and errors / Errors), search on message and
  subsystem, **Since restart** (hides lines older than the current process), **Pause** (new lines
  are held and counted, then go in at the top on Resume), clear, and refresh. At the top of the
  list new lines show as they come in. Scroll down to read and the lines you are reading stay where
  they are while new ones go in above; a "Jump to latest" chip at the top brings you back. When
  nothing matches, the page says which filters are on and **Show everything** clears them.

systemd's lines obey the level filter too. They carry no level of their own, so the page reads
one from the message: a crash (`status=1/FAILURE`, `code=killed`, `Failed with result`, the OOM
killer) is an error, an automatic restart or a timeout a warning, anything else (Started, Stopped)
info. **Since restart** always keeps them, since they explain the restart.

The **Live** chip next to Pause is green while the tail is connected. It turns amber while the
browser reconnects; that happens on its own every five minutes (the stream has a maximum length)
and after a network blip, and the lines seen twice are dropped.

## What is redacted

The box masks, before anything leaves it: the gateway token and the box's own secrets, any
`token=`, `key=`, `secret=`, `password=`, `code_challenge=` style value, and bearer values. OpenClaw
already keeps credentials out of its log; this is a second net.

The service journal is filtered on the box to systemd's own lines and crash-looking output (stack
traces, `Error:` lines). OpenClaw's stdout also carries tool output and fetched web pages, and those
stay on the box. `journalctl -u openclaw` over SSH remains the full view for operators.

## Gotchas

- **"Update this agent to open it" / "Update your firewall to open this".** The agent or its
  firewall is on a build from before the log moved onto the agent. Press **Update** on the Agents or
  Firewall page; there is no older way to read the log from the console.
- **"Your firewall isn't answering."** Opening the log needs the firewall, the same as opening the
  agent. A log tab that is already open keeps working.
- **"Your session on this agent has expired."** The tab's sign-in on the agent ran out. Press
  **Open logs** again.
- **A stopped agent still has logs.** The file log is read directly, so the last lines before a
  stop or crash are always there. The live tail resumes by itself when OpenClaw starts again.
- **Lines you do not see.** OpenClaw logs at `info` by default (`logging.level`). Debug output is
  not in the file, so it is not here either.
- **Log files are daily.** OpenClaw keeps `/tmp/openclaw/openclaw-YYYY-MM-DD.log` and prunes old
  days; the page shows the newest file. Export what you need to keep.
- **Timestamps** are shown in the viewer's local time; the box writes UTC.

## How it is built

- Box, the log itself: `rust/bins/vm-agent/src/boxside/logs.rs`. `handleLogs` reads the tail of the
  newest file in `/tmp/openclaw` (`openclaw logs --json` is the fallback when no file is readable),
  merges `sudo journalctl -u openclaw -o json` filtered to systemd and crash lines, and adds
  `systemctl show openclaw`. `handleLogStream` is SSE: a `service` event on connect and whenever the
  unit state changes (polled every 5s), the last 50 lines, then every line appended to the file
  (polled every 700ms; switches to a newer dated file when one appears). It ends itself after 280s.
  Redaction: `src/redact.ts`. Unit tests: `npx tsx src/redact.test.ts`, `npx tsx src/routes/logs.test.ts`.
- Box, the page: `rust/bins/vm-agent/src/boxside/access.rs`. `GET /__cc/logs` serves the viewer to
  a browser holding the box's `__Host-cc_session` cookie; `/__cc/logs/snapshot?lines=N` and
  `/__cc/logs/stream` answer only the box's own origin and only with that cookie. The viewer is the
  console's `AgentLogs` component, bundled by `scripts/build-box-files.mjs` into
  `dist/files-ui/logs.js` from `app/(agents)/box/logs-main.tsx`.
- Getting there: `orpc.vm.openAgentLogs` → `openLink(..., "logs")` in
  `app/(vm)/lib/open-link.server.ts`, an open intent with `next: "logs"`. The firewall signs the
  box ticket, and the box's `/__cc/login` lands on `/__cc/logs`. The agent must report the
  `logs_page` feature and the firewall `open_logs` on its heartbeat (stored as `vm.access.logs`), or
  the console says which one to update.
- The control plane no longer reads the log. `GET /logs` is not on the vm-agent's control-plane
  allowlist for an OpenClaw box (`CONTROL_PLANE_ROUTES` in `rust/crates/cc-auth/src/console.rs`); a
  GBrain box keeps it until it has a log page of its own.
- UI: `app/(agents)/components/AgentLogs.tsx` (viewer, takes a `LogSource` so the demo and the box
  page can each supply one; `AgentLogsBoxPage` adds the page title), `OpenLogsCard.tsx` (the Open
  logs button), `AgentLogsPage.tsx` (RSC, org-scoped lookup, 404 otherwise), types, the level and
  filter logic and the chart's buckets in `app/(agents)/lib/agent-logs.ts`. Demo: `/demo/logs`, in
  the agent's frame, with `?state=` for every case (crashed, crash-loop, short, quiet, long, odd
  for the row layout on a phone, late for lines that arrive out of order, empty, no-match,
  reconnecting, loading, error, console). Tests: `npx tsx "app/(agents)/lib/agent-logs.test.ts"`,
  `e2e/agent-logs.spec.ts`
  (`CI=true PLAYWRIGHT_BASE_URL=https://controlclaw.localhost npx playwright test e2e/agent-logs.spec.ts --project=agent-logs`),
  `npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/open-agent.e2e.test.ts"`.

Design: `docs/plans/permission-requests-and-observability.md` §4; the move onto the agent is
`docs/plans/browser-enrollment.md` §7.
