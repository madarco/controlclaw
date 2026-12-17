# Problems

Agents break quietly. The included AI runs out, a model provider refuses the key, a Telegram token
is revoked, WhatsApp logs out, an app's sign-in expires, the disk fills. The console now finds these
by itself and lists them. Owners and admins get one email about them a day at most.

The plan is in [`docs/plans/problems.md`](../../../../docs/plans/problems.md).

## Where they show

- **Overview.** A list under the page title: one line per problem, worst first, with the agent's
  name and a button that opens the page where it is fixed. Five lines show, then **Show all**.
  Nothing is shown when there is no problem. The red lines for "the firewall is down" and "this
  agent is unreachable" stay above it, because they appear after 90 seconds and the list waits five
  minutes; the list leaves those two out while the red line is showing.
- **Agent cards.** An agent with an open error reads **Needs help**, and counts in "n need your help".
- **Doctor tab.** The quick status adds a line for each of the agent's model, channel and scheduled
  job problems. The firewall, reach, OpenClaw, disk and included AI lines were there already.
- **MCP.** `problems_list` (all of them, or one agent's and the organization's own),
  `problems_email_settings` and `problems_email_settings_update`, on WebMCP and the public MCP. Agents
  read the list over their own MCP as `problems_list`. They cannot change the email setting.

Every member sees the list. The buttons open console pages, which keep their own rules.

## What is checked

| Problem | How it is found | Opens | Closes |
| --- | --- | --- | --- |
| A model provider refused the agent's key | The firewall marks a provider's 401 on any call with the credential, or a 403 about the key on a model call, as `model_error: auth` on the traffic record | 3 in 10 minutes; 1 on chatgpt.com, where OpenClaw does not retry a refused sign-in | A call to that provider gets through, someone changes the agent's key or model, or 24 h pass with no refusal |
| The provider account has no credit | 402, or the provider's own wording on a 4xx (`insufficient_quota`, "credit balance is too low") | 2 in 10 minutes | As above |
| The provider keeps rate-limiting | 429 that is not about credit | 20 in 10 minutes (warning) | 30 minutes with none |
| Included AI used up | The organization's monthly allowance is spent | At once | It is back (new month or a larger plan) |
| Included AI paused on our side | Our gateway credit ran out | At once | We top it up. Listed, never emailed |
| A model sign-in or key stopped working | OpenAI refused the refresh of a ChatGPT sign-in an agent uses (on the firewall's timed refresh, or its check every 20 minutes and soon after a refusal), or the provider refused a key on that check twice in a row | At once | Someone signs in again or adds a new key, or a later check passes |
| The Google account was signed out | Its token refresh failed | At once | Reconnected |
| An MCP server needs a new sign-in | The firewall marked it signed out, or the newest call to it was refused for its sign-in (after the firewall tried a refresh) | At once | A call works, or it is signed in again |
| An app keeps refusing the agent | Its last 3 runs failed with a sign-in error code (warning) | At once | A run works |
| A channel is not connected | The agent's own report, once a minute: Telegram, Slack or WhatsApp set up from the console, configured but not connected (see the gotchas for Telegram and WhatsApp) | 10 minutes | Connected again |
| An agent's mailbox stopped working | Its AgentMail inbox on the firewall lost its key or its setup failed | At once | The inbox works again |
| The firewall is down | No check-in for 90 seconds | Held 5 minutes | A check-in |
| The firewall cannot reach an agent | The firewall's own reads of the agent (the health check's rule) | Held 5 minutes | Reached |
| An agent cannot reach the internet | The firewall can reach the agent, but the samples the agent sends every minute stopped arriving 5 minutes ago, by the console's clock (they leave the same way as everything else it sends) | Held 10 minutes, longer than a firewall Update | Its samples arrive again |
| OpenClaw keeps crashing or failed, or stopped with nobody stopping it ([stop-reasons.md](stop-reasons.md)); "since the last update" when an Update ended in the 6 hours before | The agent's own report, once a minute | 5 minutes | Running |
| An agent's or the firewall's server stopped unexpectedly | Off at Hetzner and no stop from the console ([stop-reasons.md](stop-reasons.md)) | At once | Started, or heard from again |
| The disk is full | The agent's disk sample: warning from 85%, error from 95% | 3 minutes | Under 80% |
| A scheduled job keeps failing | Its last 3 runs failed (warning) | At once | A run works |
| An agent in Docker is not locked to the firewall (a self-hosted console) | Its way out should be locked, and its Docker host does not answer or Docker would not stop it; not while it is off ([docker-agents.md](docker-agents.md)) | At once | The lock takes |
| The agents' pages port is taken on a Docker server (a self-hosted console) | Another program holds the port the front proxy needs (`127.0.0.1:443` on This machine): found by the server's check or by a sync of the proxy ([docker-agents.md](docker-agents.md#the-agents-pages-port)) | At once | A check or a sync finds it free |

A problem that is seen but not yet past its threshold is kept as "watching", and nobody sees it. A
problem that closes and comes back is a new problem.

A stop someone made on purpose is not a problem: a person, the plan, a suspension, the emergency stop,
a snapshot, Run OpenClaw doctor. The console records each one's reason ([stop-reasons.md](stop-reasons.md)).

## The daily email

- It goes to the organization's owners and admins.
- It goes out when a problem has been open for 30 minutes and is new, or got worse (a warning that
  became an error), since it was last emailed, and the last email was more than 24 hours ago. So the
  first email arrives within about an hour of a problem, and then at most one a day.
- A problem counted from the traffic (a refused key, no credit, a rate limit) is in it only while it
  is still happening: a refusal in the last 10 minutes. A rate limit must also have gone on for half
  an hour; a burst is not worth an email.
- A problem that closed and came back is not news: when the same thing (same agent, kind and
  target) was in an email in the last 7 days, it is not emailed again unless it got worse.
- It names the organization first, because one person can be an owner or admin of several. The
  subject is `Acme: the ChatGPT sign-in accounts@example.com stopped working` for one problem,
  `Acme, ops-test: Telegram is not connected` for one agent's problem, and `Acme: 3 things need your
  attention` for several. The body opens with the organization's name.
- Every line says what it is about. An agent's own problem starts with the agent's name. A sign-in,
  Google account, MCP server or app the organization shares says which agents use it ("Used by
  ops-test and sales."; for an app, the agents that ran it in the last day). The firewall says "Affects
  every agent." A model sign-in names the provider: ChatGPT sign-in, Claude sign-in, OpenAI key.
- Every link opens in that organization: it goes to `/org/<id>?to=<page>`. A reader signed in to that
  organization lands on the page. A reader in another of their organizations is asked first ("This
  link is for Acme", **Switch to Acme** or **Stay in Waldos**): the link itself changes nothing, the
  button does, with the same call as the sidebar's switcher. Someone who is not a member is told so.
- One line per problem: errors first, then warnings, each with a link to fix it. Problems an earlier
  email named that are still open are listed under **Still open**. Problems that closed are not
  mentioned.
- Included AI paused on our side is never in it: it is ours to fix. Included AI used up is not in it
  either: the included AI email already goes out at 80% and 100% of the month.
- **Settings → Organization → Problem emails** turns it off. Owners and admins can change it, and it
  needs no confirmation code: it stops nothing an agent does.
- `SIMULATE_EMAIL=true` logs it instead of sending it, like every other email.

## What reaches the console

Kinds, ids, counts and fixed codes. Never message text, error text or log lines:

- The firewall adds one field to a model call's traffic record: `model_error`, one of `auth`,
  `credit` or `rate_limit`. It reads the first 4 KB of the provider's error to tell credit from a rate
  limit and keeps none of it.
- The agent's minute sample adds OpenClaw's state and, per channel, whether it is configured,
  running and connected, with a reason code (`auth`, `logged_out`, `network`, `other`). The agent
  turns OpenClaw's error text into the code itself, so the text (which can hold a phone number)
  stays on the agent.

No check calls a model, and no check asks a box for anything: the coded checks cost nothing. The
one outside call: for a box that has gone quiet (the firewall cannot reach an agent, or the firewall
stopped checking in), the sweep asks Hetzner whether its server is off.

The firewall checks the model credentials itself, with calls that spend no tokens (the provider's
model list, or ChatGPT's usage read). It sends the console only whether each one works and the
sentence to show. See [llm-providers.md](llm-providers.md#the-firewall-checks-them-by-itself).

## How it is built

- `problem` holds every problem; one live row per `key` (`<vmId or ->:<kind>:<target>`), by a
  partial unique index. `org_problem_settings` holds the email switch and when the last one went.
- `app/(problems)/lib/problem-rules.ts`: the kinds, thresholds, wording and the email's choice, all
  pure and unit-tested.
- `problems.server.ts`: the three writers. The activity ingest calls `recordEgressProblems` with the
  egress rows it really inserted, so a batch shipped twice counts once. The `metric` sink calls
  `recordSampleProblems` with the newest sample. The `problems-sweep` Vercel Cron job
  ([`docs/ops/cron.md`](../../../docs/ops/cron.md)) runs `sweepProblems` every five minutes over what the console already stores, and closes what went
  quiet: refusals that stopped, samples that stopped (15 minutes), watches that never opened.
- `problems-email.server.ts`: `problems-email`, every hour at :17. The day is claimed with one
  conditional upsert on `org_problem_settings.last_email_at` before anything is sent, so two runs
  send one email; if no address took it, the claim is given back. The same function prunes resolved
  rows after 30 days.
- The proxy's `model_error` (`rust/bins/cc-proxy/src/http/swaps.rs`) and the vm-agent's
  `channelReason` (`rust/bins/vm-agent/src/platform/metrics.rs`) ship with the Ansible bundles. Until a box is
  updated, its firewall sends no `model_error` and its agent no channel or OpenClaw state, and those
  checks stay quiet for it. Everything read from stored state works at once.

## Gotchas

- **The sweep runs every five minutes and the email every hour**, so a problem shows within five
  minutes of its threshold and is emailed between 30 and 90 minutes after it opened.
- **Only a model call with the organization's credential counts.** The firewall marks a refusal only
  on a POST it swapped one of the organization's model credentials into, and only a POST that gets
  through closes one. The agent's own browser on chatgpt.com (signed in with a token of its own),
  listing the models with a restricted key, and a key the agent holds in plain are not counted.
- **Only the organization's agents count.** The firewall says which agent made a request; a request
  it puts on an agent of another organization is ignored.
- **A provider the agent stopped calling keeps its refusal for 24 hours.** Nothing else would close
  it: only a call that gets through says the key works again. Fixing the key and sending the agent a
  message closes it at once.
- **Telegram running with a network error is up.** OpenClaw (2026.10) marks Telegram connected and
  clears its error on the next good poll; an older OpenClaw never says connected. So Telegram counts
  as down only when it stopped running, or its error is a sign-in one (a refused token).
- **WhatsApp waiting for its first QR scan is not a problem.** The agent remembers (in
  `channels-seen.json` in its state folder) which channels have connected at least once since they
  were set up. WhatsApp counts as down only after it has connected once, so a number that was
  logged out is reported and a new one waiting for its scan is not.
- **The disk has a margin.** It opens at 85% and closes under 80%, so a disk near the line does not
  open and close all day.
- **A new key or model closes the model problems.** When an agent's model or binding changes, its
  refusals close; when a credential is replaced or removed, every agent's do.
- **Both run on Vercel Cron**, so they run only on the production deployment, and a failed run is
  tried again at the next tick, not sooner. `pnpm cron run problems-sweep` runs one by hand.

## Trying it locally

```bash
SIMULATE_EMAIL=true npx tsx -r ./scripts/server-only-shim.cjs "app/(problems)/lib/problems.e2e.test.ts"
npx tsx --test "app/(problems)/lib/problem-rules.test.ts"
(cd rust && cargo test -p cc-proxy model_error && cargo test -p vm-agent metrics)
```

Every kind as the overview draws it is on `/demo/problems`. `pnpm dev:email` shows the email with
a sample (`PROBLEMS_EMAIL_SAMPLE` in `lib/emails/problems.tsx`), and `/demo/open-in-org` the page
an email link lands on when the reader is in another organization.
