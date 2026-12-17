# Agent stats on the Home tab

The Home tab of an agent's page (`/dashboard/agents/<id>`) opens with the agent's screen and
**Doing now**, then a row of four cards, a timeline of the last 12 hours, and **Last actions**
further down. The Machine section has its **Uptime**. Plan:
[`docs/plans/agent-stats.md`](../../../../docs/plans/agent-stats.md) (steps 1 to 5).

Above all of it, for owners and admins, is the **setup wizard**: the agent's next setup step, while
one is left that was not skipped. It is the Overview's banner in a smaller size, built from the
same steps; see [overview.md](overview.md#setup-wizard). Marking a to-do on the Template tab moves
it on without a reload. The model and channel steps are read when the page loads, so after setting
one up on the Model or Channels tab the wizard moves on at the next load.

## Doing now

Next to the screen tile (Watch opens the agent's browser in a new tab), what the agent is working
on: the request, who asked and on which channel ("Asked by Marco · Telegram"), how long ago, and
the steps so far, the newest marked while it runs. There is no list of steps to come: OpenClaw does
not plan ahead in a form that can be read.

- **Waiting for you**: an approval is open in the run's session. The link opens Permission requests.
- **Stuck**: a step has been going for 15 minutes (the health check's threshold), with no approval
  open.
- **Idle**: nothing going. **Not answering**: the agent did not answer within 4 seconds.
  An agent from before this says to update it.
- **Tell \<agent\> something** opens web chat in a new tab.

Only owners and admins see the request's text and the run titles (on the timeline, the Agents list
and the Overview cards). Members see that the agent is working, for how long and its steps, with
"Working on a request" in place of the text; the console leaves the text out of what it sends them.

The page asks the agent every 5 seconds while the tab is visible (`GET /activity/now` on the box).
The answer is not stored anywhere. Heartbeats, scheduled jobs and other runs OpenClaw starts for
itself are not shown. A run that was already going when the agent's software restarted shows again
from its next step.

## Last actions

The agent's newest tool calls and requests, merged by time, seven rows, with its open permission
requests on top and a Review button. A tool call shows what it did ("Used the browser") and how it
went; a request shows its method, host and the firewall's verdict. Long-polls (Telegram's
`getUpdates`) and the generic `tool_call` wrapper are left out. Read every 30 seconds from the
console's own activity log.

## Uptime

In the Machine section: how long the server has been up, plus OpenClaw's own uptime when it
started more than 5 minutes after the server ("2 d 4 h · OpenClaw 11 min"), or "OpenClaw stopped".
From the same reading as the meters; an agent from before this shows "–".

## What the cards show

- **Requests today**: every request the agent made to the internet through its firewall since
  midnight in your time zone. The line shows the last 24 hours, one point per hour; hover it for
  an hour's count. The badge compares with yesterday up to the same time of day. There is no badge
  when yesterday had none.
- **Blocked today**: the requests the firewall refused, the same way, with one bar per hour in
  place of the line. An increase is red.
- **CPU** and **Memory**: the agent's last 24 hours, one point per 15 minutes (the average of the
  minutes in it); hover the line to read a time. The number is the agent's newest sample while it is
  under 3 minutes old, otherwise what the meters under the cards read now (every 20 seconds while the
  page is open). Memory is in GB, in the meters' units. An agent from before the history (older
  software) has no line: its cards show the live figure only. See "CPU and memory history" below.

The counts come from the firewall's traffic log, which the console already keeps for the Activity
page. They work for an agent that is off.

## The timeline

One bar per thing the agent did, coloured by kind:

| Kind | What makes it |
| --- | --- |
| Meeting | A meeting the agent was in, from joining to leaving, and a task it ran during one (Full agent). |
| Call | A phone call, from the answer to the hang-up. |
| Email | A run started by an email to its AgentMail inbox. |
| Browsing | A run in which the agent used its browser, searched the web or fetched a web page. |
| Chat | Any other run: Telegram, Slack, web chat, Team chat, a webhook. |

A bar still going blinks. Hover or tap a bar to see what it was asked ("Find flights Milan →
Lisbon"), how long it took and when; a meeting, a call, or a run with no title shows its kind
instead.

**Run titles.** OpenClaw keeps no title per run. When the agent ships a run, it reads the prompt
that run was given from OpenClaw's own database (the `prompt.submitted` event in
`trajectory_runtime_events`), takes off what OpenClaw put around the person's words (its metadata
blocks, the queued-message marker, delivery hints, the timestamp), and sends the first line, cut to
80 characters. It does not use "the newest message": after a restart that is OpenClaw's own
"[System] …" note. Heartbeats, scheduled jobs and OpenClaw's system prompts get no title. A run's
start is shipped before OpenClaw writes its prompt, so the start carries the first line of the
message that was sent within the minute before it, and the end the prompt's; the Overview card can
then say what the agent is working on from the first seconds. If the run turns out to be a
heartbeat or a scheduled job, the console drops that title when the end arrives.

**Busy N% of the time** is the share of the 12 hours with at least one bar; two things at once count once.
**Tasks done** counts the runs that finished without an error; a run cancelled by a restart and
retried counts once. Neither counts Scheduled runs.

**Scheduled** (faint grey, thinner): heartbeats and scheduled jobs, the runs OpenClaw starts on its
own. They are drawn so a regular heartbeat is visible, but they count neither in Busy nor in tasks
done. How a run is known to be one:

- The agent sends what started each run (`trigger`: `heartbeat`, `cron`, `user`...), read from
  OpenClaw's own record of it. When that record is not there yet, a run whose prompt is OpenClaw's
  heartbeat prompt ("Read HEARTBEAT.md if it exists…", "Follow the heartbeat monitor scratch
  context…") is sent as a heartbeat too.
- A run in a scheduled job's session (`:cron:`), including the run an agent does after a meeting and
  one started by a Gmail push: OpenClaw runs a hook turn as a one-off scheduled job.
- An agent from before 2026-10-23 sends no trigger and no title. For it, runs in the main session
  with neither are strung into chains, each next run the one starting closest to 30 minutes after
  the last (OpenClaw's default heartbeat interval, ±3 minutes). A chain of three or more is taken
  for heartbeats, on the timeline and on the Overview card (such an agent is Idle, not Working).
  A message a few minutes off a heartbeat stays a chat; one that lands closer to the beat than the
  heartbeat itself is taken for one. Update the agent and it is told apart properly.

Left out entirely: sub-agents, probes and other internal sessions.

A run that was still going when its agent's gateway went away (a restart, a crash) never reports
its end. After an hour with no new step it is drawn as ended at its last step. A meeting or call
the agent never reported as over is cut at four hours.

## What reaches ControlClaw, and for how long

- Runs and tool calls: their status, start and end time, session key and tool names, as before.
  The console also keeps when each run started, and what started it (`heartbeat`, `user`...).
- **Run titles**: the first line of what a person asked the agent, up to 80 characters, stored with
  the run. This is text a person wrote, and it is stored in ControlClaw (owner decision,
  2026-10-23). Nothing else of the conversation is: no replies, no tool arguments, no file contents.
- **Doing now**: the request the agent is working on (up to 300 characters), who asked and on which
  channel, and the names of its steps. Read live from the agent while somebody has the Home tab
  open; ControlClaw does not store it.
- Meetings and calls: the kind, an id, when it started and when it ended. No title, no names, no
  transcript, no phone number.
- CPU and memory: one sample a minute from the agent (CPU, memory and disk percentages, which disk,
  load), kept as described under "CPU and memory history".
- Uptime: read live, not stored.

The cards and the timeline are read again once a minute while the page is visible.

Nothing here needs a confirmation code. Runs, meetings and calls are kept 30 days, like the rest of
the activity log, and pruned by the same nightly job.

## Gotchas

- The stats are per agent machine. An agent deleted and created again under the same name starts
  from nothing.
- Times come from the agent's clock, clamped to the console's (a box whose clock has drifted lands
  a few seconds off).
- Meetings and calls appear only on agents updated after 2026-10-23: the agent sends them
  (`rust/bins/vm-agent/src/platform/session_shipper.rs`, once a minute). Older agents show their runs only.
- A meeting Google did not let the agent into is not drawn.
- Titles, Doing now and uptime need the agent's software from after 2026-10-23. Older agents show
  runs without titles, "Update the agent…" in Doing now and "–" for uptime.
- A title is the first line of the request. A message that starts with a greeting gets the greeting.

## CPU and memory history

The agent measures itself once a minute and sends the sample to ControlClaw with its activity log,
signed with its own key: the time, the CPU, memory and disk percentages, which disk the percentage
is for (the server's disk or the agent's own storage), and the load. The console keeps one row per
agent per minute (`agent_metric`). The cards read it when the Home tab opens and every minute while
the page is visible.

When ControlClaw cannot be reached, the agent keeps up to a day of samples in memory and sends them
all once it can, so a short outage leaves no gap. If the agent's software restarts during the
outage, the samples it held are lost.

A gap in the line means the agent sent nothing for that time: it was off, its software was
restarting, or it was not updated yet. A gap is never drawn as zero.

Kept: minute rows for 48 hours. Each night, minute rows older than that become one row per hour
(the average CPU and memory, the highest disk share); hour rows are kept 90 days. Nothing reads the
hour rows yet; they are for a later 7-day or 30-day view. Rows stay after an agent is deleted until
they age out.

- **Agents from before this change send no samples.** Their cards show the live figure with no line
  until the owner presses Update.
- **The sample's time is the agent's clock.** A clock up to 5 minutes ahead of ControlClaw's is
  kept as it is; further ahead, the sample lands at ControlClaw's minute. An agent whose clock has
  drifted far behind (no NTP, see T-138) files its samples at the wrong time, and a sample more than
  47 hours old is dropped.
- **Only agents send samples.** The firewall and the brain do not; the ingest refuses `metric`
  records from them.

## Tool calls in Activity (T-163)

OpenClaw runs every tool through a generic `tool_call` tool, so its audit log has two records for
each call: `tool_call` and the real tool (`browser`, `web_fetch`). Agents updated after T-163 send
only the real tool's record. A `tool_call` record that failed or was blocked is still sent: the
wrapper can fail before it runs the real tool, and then it is the only record of the attempt. Rows
named `tool_call` from older agents stay until the 30-day activity retention removes them, and the
Tools view on the Activity page leaves out the ones that succeeded.

## Where the code is

- Cards and timeline: `app/(health)/components/AgentHomeStats.tsx`, `StatCards.tsx`,
  `SessionTimeline.tsx`; queries in `app/(health)/lib/agent-stats.server.ts`.
- Run kinds, busy share, abandoned runs: `app/(activity)/lib/sessions.ts`.
- Meetings and calls: `session` records into `agent_session` through the activity sink
  `app/(health)/lib/session-sink.ts`.
- CPU and memory history: the agent's sampler `rust/bins/vm-agent/src/platform/metrics.rs`; the `metric` sink
  `app/(health)/lib/metric-sink.ts` into `agent_metric`; the nightly rollup and prune
  `app/(health)/lib/metric-retention.ts`; the cards `app/(health)/components/ResourceHistoryCards.tsx`.
- Demo with every state: `/demo/agent-stats`; the CPU and Memory cards in every state:
  `/demo/agent-resource-history`.
- Setup wizard: `app/(agents)/components/SetupWizard.tsx`, `app/(agents)/lib/setup-wizard.ts`.
- Doing now, Last actions: `app/(agents)/components/AgentHomeNow.tsx`; RPCs `agentStats.now` and
  `agentStats.lastActions` in `app/(health)/lib/agent-now.server.ts`. Uptime: `AgentUptime.tsx`.
- On the box: `rust/bins/vm-agent/src/platform/run_titles.rs` (titles, the request, who asked) and
  `activity-now.ts` (`GET /activity/now`); `uptimeS` and `openclawSince` on `/health/summary`.
- Doing now, Last actions, titles, Scheduled bars and uptime in every state: `/demo/agent-now`.
