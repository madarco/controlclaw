# Activity: decisions, network, tools, runs and findings

The Activity page (`/dashboard/activity`) has five views, switched with the control next to the
search box.

- **Decisions** is the log of things that happened in ControlClaw: agents created, started and
  stopped, secrets stored, channels enabled, and every permission request with its outcome
  (allowed, asked, blocked) and who or which rule decided it.
- **Network** is every outbound request your agents made through the org proxy, one row per
  request: method and host, the path, the HTTP status the upstream returned, the egress rule
  that decided it, and which agent made it.
- **Tools** is every tool OpenClaw used on the box, one row per call: the tool name (`web_fetch`,
  `exec`, `browser`, …), whether it is still running, succeeded or failed, which OpenClaw agent
  profile made it, and the box. A call shows up as _running_ within seconds and flips to its
  outcome when it finishes.
- **Runs** is one row per agent run (a turn the agent worked on), with the same status words.
- **Findings** is what the firewall's AI review flagged, one row per finding, with the pills
  reading Low / Medium / High. Owners and admins can press **False alarm** on a finding that names
  one host; see [ai-firewall-review.md](ai-firewall-review.md#false-alarms).

Two red badges mean different things. **block** (filled) is a refusal: an egress rule, the firewall,
a rule or a person said no. **failed** (outlined, with a warning sign) is something of ours that did
not work: a model or channel change that did not apply, a box that did not answer, a firewall
command that failed, a tool call that errored or timed out. A tool a rule blocked is still a block.
The filter pills only know allowed, asked and blocked; failed rows are under _All_ (and, on Tools and
Runs, under _Failed_). Every badge is on `/demo/activity`.

All views share the filter pills, the search box, and the Export button (CSV of the current page,
with `status_code` and `rule` columns for network rows and a `status` column for tools and runs).
On Tools and Runs the pills read Succeeded / Running / Failed instead of Allowed / Asked / Blocked;
_Failed_ collects failed, timed out, cancelled and blocked calls.

## What a network row is

Your agents run behind an org proxy (the "secured" topology, on by default). Every HTTP(S) call
an agent makes leaves through that proxy, which applies your egress rules and, for allowed calls,
swaps credential placeholders for the real secrets. The proxy writes one record per request and
ships it to ControlClaw a few seconds later.

| Verdict | Meaning |
| --- | --- |
| allow | The request went through. The pill shows the upstream status (2xx grey, 4xx amber, 5xx red). A request that never got an answer shows the error in parentheses instead. |
| block | An egress rule blocked it (the agent received a 403). The rule name is shown before the arrow. |
| ask | An egress rule required approval (the agent received a 451). The matching permission request is in Permission requests. |

The "source" slot before the arrow is the rule that matched, or `proxy` when no rule matched and
the default policy applied.

## Routine traffic

Most requests an agent makes are its own model calls and its channels polling for messages
(Telegram's `getUpdates` every few seconds). They are let through by the rules ControlClaw adds for
the providers and channels you set up ([Internet access](internet-access.md#rules-for-your-providers-and-channels)),
and they would bury the requests worth reading.

On **Network**, a request is routine, and left out of the list and its tab counts, when all of these
are true: one of those rules let it through (`managed` on the row), it carried your own key or token,
which the firewall put in (`swapped`), and it was answered without an error (no error, no model
refusal, status under 400). These are exactly the requests AI Log Review does not read, so none of
them can carry a finding.

- **Show routine traffic**, next to the search, puts them back. It is kept in this browser, and says how
  many it hides.
- A search shows them too: searching for a site or a rule is how you look at one.
- Anything blocked, held or asked, failed, or sent with a key the firewall did not put in (someone
  else's bot or account on the same host) is never hidden.
- A Telegram or Slack bot's calls are routine only where the firewall holds the bot's token and
  puts it in: Telegram on every firewall from the release after 1.5.0, Slack on a standalone
  firewall or with `CHANNELS_PLACEHOLDER_SWAP=1`. Where the agent holds the real token (Slack on
  ControlClaw's own firewalls, or a firewall not updated yet), `swapped` is empty and the bot's
  calls stay in the list.
- They still count everywhere else: the Overview, the Firewall page, and each rule's counts on Security
  rules.
- The MCP tool `activity_list` hides them the same way; pass `routine: true` to get them.
- Routine requests are kept 3 days, other rows 30. The counts keep all of them, but **Show routine
  traffic** and a search only find the last 3 days of them.

The box's own calls to ControlClaw (its disk report, its activity upload) and to its backups are not
shown at all, not even with **Show routine traffic**, and are not counted anywhere. A refused one is
still shown.

## What a tool or run row is

OpenClaw keeps a metadata-only ledger of what it does (`openclaw audit`): tool call started and
finished, run finished, with the tool name, a call id, the run and session ids and the outcome.
The vm-agent on the box reads that ledger over the local gateway socket every few seconds and
ships new entries to ControlClaw. A started and a finished entry for the same call update one row.
The ledger holds no arguments and no output, so neither does the row. The command an `exec` call
ran is not in Activity; when asking is on it is on the request card in
[requests.md](requests.md), and the full transcript is only in the agent's own log.

A row cannot link to the request that gated it: OpenClaw's ledger does not carry the approval id.

## What is never recorded

Network rows are metadata only. ControlClaw stores the host, method, path without its query
string, status, timing and sizes. It never stores request or response bodies, header values,
query strings, or the secrets the proxy swapped in (only the placeholder names). The proxy on
your mitm box is the single writer of that log, and the log file itself never contains a secret.

## Retention

Network rows are kept for 30 days and pruned nightly. Decisions are kept indefinitely. Export
what you need to keep longer.

## The Overview feed

"Recent activity" on the Overview mixes the latest decisions with the latest network requests,
tool calls and runs, newest first, seven rows. A network row reads `GET host/path → status` in
mono with the verdict pill; a tool row reads `web_fetch · succeeded`. The full lists are on the
Activity page.

## When the firewall is not active

The sidebar card and the Overview notice reflect whether the org actually has a proxy box
(`app/(mitm)/lib/firewall-state.server.ts`): **active** (mitm box running), **starting**
(provisioning with the first secured agent), **not active** (agents exist but none is behind
the proxy, which only happens with dev-only unsecured agents), or no agents yet. When it is not
active the usage bar is replaced by an amber card, so nobody reads "Firewall is active" over a
box that logs nothing.

## Counts on the Overview and in the sidebar

"Requests today", "Blocked today" and the sidebar's requests this month all count both logs: permission
decisions plus network requests. A request that a rule sent for approval appears once in each
(as an asked decision and as an asked network row), so those few are counted twice. Network
traffic dominates the number; the overlap is small and stated here rather than hidden.

## Gotchas

- **Nothing in Network?** The agent is unsecured (dev only, `ALLOW_UNSECURED_AGENTS`), or the
  org's mitm box has not finished booting. Rows start a few seconds after the first request
  through the proxy.
- **Delay**: the mitm box ships records every 5 seconds. If ControlClaw is unreachable it keeps
  them on disk and retries; nothing is lost while the box is up. The log is capped at 8 MB on the
  box; a burst that overflows that while ControlClaw is unreachable drops the oldest records.
- **Same request, several rows**: a call that hit an "ask" rule produces one asked row per
  retry until it is approved. Each row links the same permission id in its detail.
- **Agent name missing** (shown as "—"): the record belonged to an agent that has since been
  deleted.
- **Unknown host, port only** (`host:25` style): a raw TCP connection that was not HTTP or TLS
  and not an allowed tunnel. The proxy drops those.

## How it is built

- Proxy: cc-proxy (`rust/bins/cc-proxy/src/log/record.rs`) writes one JSON line per request (`flow_id`, `ts`,
  `vm_id`, `host`, `method`, `path`, `effect`, `rule`, `status`, `duration_ms`, `bytes_in/out`,
  `swapped`) to `/opt/controlclaw/mitm/logs/traffic.jsonl`, rotating it to `.1` past
  `MITM_LOG_MAX_BYTES`. Allowed requests are logged at `response()` or `error()`, once.
- Shipper: `rust/bins/mitm-agent/src/core/activity.rs` reads from a persisted `{inode, offset}`
  cursor, posts batches of 200 to `POST /api/vm-agent/activity` with the box JWT, and only
  advances the cursor on 2xx. At-least-once; the server dedupes on `egress:<flow_id>`.
- Ingest: `app/(vm)/api/vm-agent/activity/route.ts` (mitm boxes only, zod-validated, 500
  records / 512 KB per call) inserts into `agent_activity` (`lib/db/schema/activity.ts`) with
  `onConflictDoNothing` on `(organization_id, dedupe_key)`. `occurred_at` comes from the box
  clock, clamped to the retention window.
- Each record is validated on its own. A record the schema refuses is skipped and the rest of the
  batch is kept; the response carries `skipped` and the first `issue` (`{ path, code }`, never a
  value), and the route logs the same line. Only an empty envelope, or a batch where nothing is
  valid, gets a 400, and the shipper drops a batch it gets a 400 for. Free-text fields the box
  fills from data we do not control (`rule`, `error`, `method`, the `swapped` entries) are cut to
  their cap rather than refused: a ChatGPT sign-in's placeholder is a ~150-character JWT and used
  to cost every batch it appeared in. The shipper logs the server's reason once per distinct one.
- Page: `app/(activity)/lib/activity.rpc.ts` branches on `source`; network rows are mapped by
  `deriveNetworkRow` in `derive.ts`. Retention: `app/(activity)/lib/retention.server.ts`,
  the `prune-activity` Vercel Cron job (03:00 UTC), then `prune-egress-hourly` (03:15) and
  `prune-stats` (03:45); see [`docs/ops/cron.md`](../../../docs/ops/cron.md). Routine rows are
  pruned after `ROUTINE_ACTIVITY_RETENTION_DAYS` (3), on the partial index
  `agent_activity_routine_occurred_idx`. The rollups were counted at ingest, and the nightly
  reconcile of `egress_hourly` only recounts the last 2 days, whose routine rows are all still
  stored, so the counts do not drop.
- Tests: `npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/activity.e2e.test.ts"`,
  `rust/conformance/proxy/w1/smoke/run.sh` (the old smoke rigs, A8–A10, on cc-proxy),
  `cargo test -p mitm-agent activity` in `rust/`.

Design: `docs/plans/permission-requests-and-observability.md`.
