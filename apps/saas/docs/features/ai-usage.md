# AI usage and cost

**Usage and cost** (`/dashboard/ai-usage`, "AI usage" in the sidebar) shows every token your agents
and your firewall used in a month: by agent, by model, by the key or subscription that paid for it,
and by day. This month also has a forecast to its end. It is also where an owner or admin tops up AI
credit when the included AI tokens run short. Plan: [`docs/plans/ai-usage.md`](../../../../docs/plans/ai-usage.md).

The page is linked from the Overview's "AI usage this month" card and from the included tokens card
on Settings → Model providers.

## What the page shows

- **The month picker** shows this month or an earlier one (see [Earlier months](#earlier-months)).
- **The agent picker** filters the whole page. Search, select all, clear, or **Only** next to one
  agent. **Include firewall usage** adds or takes away the firewall's own AI checks. The choice stays
  while you open an agent's page and come back.
- **Four numbers**: tokens this month, **Billed so far** (what went through keys paid per use, at the
  providers' list prices), **Covered by plans** (what the rest would have cost at list prices) and
  **Forecast for the month** (in an earlier month, the number of model calls).
- **Daily usage**: a bar a day, by source (agents, firewall) or by agent (the top five, the rest
  together), in tokens or in cost at API prices. Days after today are the forecast, hatched.
- **Monthly need**: the month-end forecast with a range, the monthly need at the current pace (the
  last 7 days × 30), what you will be billed, what it would cost without plans, and the **Included AI
  tokens** card: used of what you have (plan and top-ups), its own forecast, the day it runs out, and
  **Top up AI credit**.
- **Agents**: highest first. Open a row for its models and keys; **Details** opens the agent's page.
- **Firewall**: the tokens the firewall spends on its own AI checks (AI review of requests, AI log
  review, the content rules on messages, email, meetings, websites and apps), with the number of
  checks and the cost per 1,000. These never count against an agent.
- **By key**: each key or subscription with a badge (**Subscription**, **Included**, **Pay per use**),
  who used it, billed, at API prices and its forecast.
- **Export CSV**: one line per day, agent, key, model and activity.

An agent's page (`/dashboard/ai-usage/<agent>`, with the same month picker) has the same numbers for that agent, its daily
usage by model, **By model and key**, **By activity** (chat conversations, heartbeats, scheduled tasks,
email, meetings, phone calls, sub-agents and other) and **Most expensive runs**.

Heartbeats are OpenClaw's periodic check-ins. By default they run in the agent's main session, as
direct messages do, so the agent tells them apart by what started each run; a heartbeat set to run
in its own session is told by the session's name. The Home tab counts heartbeats among scheduled
runs; this page shows them on their own. On an idle agent they are
most of its use: on the dev pair, about 21K tokens every 30 minutes with Kimi K2.6.

Members see tokens. Dollars, key hints, run titles and top-ups are for owners and admins, as on
the billing page.

### Earlier months

Pick a month in the month picker (or open `?month=2026-10`). The list has this month and every
earlier month with usage, up to 12 months back. An earlier month is over, so it has no forecast, no
"Monthly need" and no top-up. What it shows depends on how long each record is kept:

| What | Kept | In an earlier month |
| ---- | ---- | ------------------- |
| Tokens by agent, model, key, activity and day; firewall checks; billed and at API prices | 13 months | All of it |
| Most expensive runs, and the run counts in By activity | 35 days | Only the days still kept. The page says which days are gone, or that all are; By activity then counts model calls |
| Included AI tokens used and available (the gateway's hourly samples) | 62 days | The month's total while kept, then a line saying it is gone |

The page's tables still count each agent's use of the included tokens after the samples are gone.

## Where the numbers come from

Counts and costs only. No prompt, reply, tool argument or session key leaves a box for this.

- **The agent** reads what OpenClaw records for each model call (the assistant message's provider,
  model and usage: input, output, cache read, cache write) from its own database, adds it to hourly
  totals per model and kind of session, and sends the totals every 5 minutes. A total replaces the
  console's row, so nothing is counted twice when a batch is sent again.
- **The firewall** counts the model calls it makes itself, per hour, model and check, the same way.
  It never counts the agents' calls it forwards: each call is counted by the box that made it.
- **The included tokens' total** comes from the AI Gateway, read every 15 minutes, as before. It
  counts every call on the organization's key, so it also has what the boxes do not report one by
  one: memory search (embeddings) and Doctor sessions on the included tokens. The included tokens
  card says how much of the month that is.

Which key paid: an organization has one credential per provider, so the provider names it, except
for OpenAI. OpenClaw has one `openai` provider for both the OpenAI key and the ChatGPT sign-in, and it
records both the same way (`openai-responses`). So an agent's `openai` calls go to the OpenAI
credential the agent is bound to (its main model's, when it is bound to both), else to the
organization's only OpenAI credential. `anthropic` with a subscription token is the Claude subscription. The firewall
sends the console's own names (`openai_codex` for ChatGPT), so its rows need none of this. Who paid
is decided when the usage arrives and kept, so replacing a key later does not rewrite history.

### Prices

One table, `app/(llm)/lib/ai-prices.data.json`, taken from the AI Gateway's public model list
(`scripts/gen-ai-prices.ts`, run it to refresh; the page says the date). The gateway's list price is
what the included tokens are charged at, and for the providers' own models it is their API list
price. Costs are computed when the page is read, so a new table re-prices the month. A model with no
price shows its tokens and "no price", and a total that includes one is marked as a floor (≥).

### Forecast

For each agent and the firewall: the average of its last 7 full days (fewer early in the month; on
the 1st, today so far scaled to a day), carried to the end of the month. The range is the forecast
at the slowest and the busiest of those days. The included tokens card forecasts from the gateway's
hourly samples instead, over the same 7 days, so it includes memory search and Doctor too. Both
are estimates and say so.

## Top-ups

An **AI credit top-up** is $10, $25 or $50 of AI usage, bought once with Stripe Checkout. $10 buys
$10 of usage at the providers' prices, passed through with no markup, and is added to the included
tokens at their rate (a million weighted tokens a dollar), so the card's numbers simply go up.

- The plan's allowance is spent first, then the top-up.
- What is left on the 1st carries over. It never expires. On a plan whose tokens are given once
  (Solo) there is no 1st: the top-up simply adds to what is left.
- Agents that had run out answer again within a minute of paying: the payment raises the gateway
  key's limit at once, with no confirmation code.
- A firewall with no key (the month was used up when its key was made again: a rebuilt firewall, a
  key it lost) gets a new one on its next heartbeat. Like every model key change on the firewall,
  that new key waits for the owner's confirmation code, which arrives on the approved channel and is
  entered on AI models. The page says so while it waits.
- Only owners and admins can buy. The included tokens must be on.
- The 80% and 100% emails say how much the month will need at the current pace, the day the tokens
  run out, and which top-up covers it, with a link that opens this page with it picked.

## MCP

- `ai_usage_get` (WebMCP and the public MCP): a month's totals by agent, firewall check and key, and
  the included tokens. This month by default, with the forecast; `month` (`2026-10`) for an earlier
  one, with no forecast and a `notKept` line when its runs or included samples are gone. Dollars for
  owners and admins.
- `ai_topup_buy` (WebMCP and the public MCP): needs `confirm: true`; returns the Stripe checkout page
  for a person to pay on and charges nothing by itself.
- `ai_usage` on the agents' MCP: the same in tokens, no dollars, also with `month`. Agents cannot buy; the
  `controlclaw` skill tells them to send the person to this page.

## Worth knowing

- **Agents and firewalls report usage from the Rust release that has this** (the vm-agent and
  mitm-agent). Before it, the page has only the included tokens' total, and says so.
- **The month is UTC**, like the included tokens' reset.
- **"Billed" is an estimate** at list prices of what went through pay-per-use keys. Your provider's
  bill is the real one, with its own discounts, regions and taxes.
- **Most expensive runs** need the agent's OpenClaw to name the run each model call belongs to. When
  it does not, the page says so instead of an empty table.
- **The firewall's AI log review explanations** (the sentence under a finding) are counted as calls
  without tokens: the model client does not return their usage.
- **Doctor on your own key** is not counted: its coding agent's usage is not read.
- **Voice in meetings and calls** on the included tokens is in the gateway's total (the "other" line),
  not per agent.
- Kept: hourly rows 13 months, run rows 35 days, the forecast's samples 62 days (see
  [Earlier months](#earlier-months)).
- **ChatGPT usage before 16 November 2026 was shown as pay per use.** From 13 November, when agents
  began reporting usage, an agent signed in to ChatGPT had its tokens shown under "OpenAI API key ·
  Pay per use" and counted in Billed. Migration `0144_usage-chatgpt-subscription` moved those rows to
  the ChatGPT subscription.
- **The standalone panel** has no usage page yet: a standalone firewall's agents do not report their
  usage to it.

## Where the code is

- Page: `app/(llm)/components/AiUsageView.tsx`, `AiUsageAgentView.tsx`, `UsageDailyChart.tsx`,
  `usage-ui.tsx`; arithmetic `app/(llm)/lib/usage-calc.ts`; data `app/(llm)/lib/ai-usage.server.ts`.
- Demo with every state: `/demo/ai-usage`.
- Ingest: `app/(llm)/lib/llm-usage.sink.ts` (`llm_usage`, `llm_run_usage`) into `llm_usage_hourly` and
  `llm_run_usage`.
- Top-ups: `app/(llm)/lib/ai-topup.server.ts`, `creditTopup` in `included-ai.server.ts`, the Stripe
  webhook; the product in `infra/stripe/main.tf` (`ai_topup`) and the $1 price in `catalogue.tf`, found by
  its lookup key `cc_once_ai_topup_usd`. A Stripe account without that price hides Top up.
- On the boxes: `rust/bins/vm-agent/src/platform/llm_usage.rs`,
  `rust/bins/mitm-agent/src/channels/ai/usage.rs`.
