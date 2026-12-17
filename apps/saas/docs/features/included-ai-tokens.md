# Included AI tokens

Every plan comes with AI usage. A new agent can answer straight away: nothing to sign up for, no
API key to paste, no separate bill. You see how much is left on **Settings → Model providers**,
on the Overview, on Billing and in the usage card at the bottom of the sidebar. The bars there turn
amber at 80% and red when the tokens are used up. When your agents run on your own keys instead, the
sidebar and Billing leave the bar out.

| Plan | Included each month |
| --- | --- |
| Starter | 5,000,000 tokens |
| Team | 30,000,000 tokens |

## What a token is worth

Models cost very different amounts, so the tokens are **weighted**: one token of the allowance is
what the cheapest work costs, and a pricier model spends it faster. The card shows the weight next
to each model. The number is what one token the model writes takes from your allowance.

Roughly: a reply from Kimi costs about 4, from Claude Sonnet about 10. So 5M included tokens is
around 1.2M words of Kimi output, or about half that on Sonnet. What you read in (your messages,
files the agent opens) counts too, at a much lower weight.

## The models you can use

The included tokens cover a short list of fast, cheap models:

- Kimi K2.6 (the default)
- GPT-5.4 mini
- Claude Haiku 4.5
- Claude Sonnet 5

An agent picks one on its **Model** page, the same way it picks any other provider. The bigger
models (Claude Opus, for instance) are not included. For those, add your own provider key. If an
agent asks for a model that is not on the list, the request is stopped before it leaves your
firewall and the agent is told which models it can use.

[Agent memory](agent-memory.md) also runs on them, so your agents search what they have written by
meaning and not only by keyword. **Every agent, once the tokens are on, whatever model it answers with** — the searching and
the answering are separate credentials, so an agent on a ChatGPT subscription searches by meaning on
this allowance while its conversation stays on the subscription. It is not a model you pick; it is an
embedding model, and it is cheap enough not to matter: indexing an agent's whole history costs about
**20 tokens per thousand words**, against roughly **4,000** for a thousand words of Kimi.

### How the allowance is shared

One allowance, one number on the card, whatever it is spent on. Three things can draw on it:
**answering** (agents whose model is one of the four above), **searching memory**, and the
[firewall's AI review](ai-firewall-review.md). They are not separate budgets, and there is no split
to configure.

In practice the searching is a rounding error and the other two are not. A token of memory indexing
weighs **0.02** against the allowance; a token out of the cheapest model an agent answers with
weighs about **4**, and the AI review costs about **80 tokens per check**. So a busy agent's entire
memory history indexed from scratch is worth a few hundred words of conversation. If your allowance
runs short, it is not the searching that did it.

If your agents answer on **your own** provider keys, this allowance is effectively there for the
searching alone, and a Starter plan's 5M is far more than an organisation's agents can spend on it.

The [firewall's AI review](ai-firewall-review.md) runs on the included tokens too, unless you give
it a key of its own, and it is on from the moment the tokens are.

**Its calls come out of this same allowance** — the one your agents answer on. It uses Jev, a
decision model that costs about **80 tokens per check**, but the checks are frequent: an agent
making requests every minute costs roughly **3.5M tokens a month**, and the daily limit on the
card allows up to **12M a month** before it pauses. On Starter that is most of the allowance, or
more than all of it. If your agents are running short and you want the review anyway, the fix is
to give it a key of its own — add a **Vercel AI Gateway** key on Model providers and pick it on
it under Settings in AI Log Review (Firewall page) or AI Firewall (Security rules), and its calls stop touching this
allowance. You can also lower the daily limit there, or turn either one off.

## When they run out

Agents on the included tokens stop answering and say so. Search by meaning stops too, for every
agent, and they go back to matching your words — an agent answering on your own key or subscription
keeps answering exactly as before. Nothing else about your agents changes. You have two ways
forward:

- Wait for the reset. The allowance refills on the **1st of each month**, at midnight UTC.
- **Top up AI credit** on [AI usage](ai-usage.md#top-ups) (owners and admins): $10, $25 or $50,
  which buys that much usage at the providers' prices with no markup. It is spent after the plan's
  allowance, what is left carries over, and agents answer again within a minute of paying.
- Add your own provider key on **Settings → Model providers** and switch your agents to it. Your
  own key is billed by that provider (OpenAI, Anthropic, …) and has no ControlClaw limit.

Owners get an email at 80% and again at 100%, once each a month. It says how much the month will
need at the current pace, the day the tokens run out, and the top-up that covers it.

How much each agent, model and key used, and the forecast, are on [AI usage](ai-usage.md).

## When we run out

Different thing, and not your doing. Everyone's included tokens are served from one account
ControlClaw pays for, and if that account runs dry the models stop answering for everybody at once —
whatever your own allowance still says.

While that is happening, the card on **Settings → Model providers** and every affected agent's
**Model** page say so: *Included AI is paused on our side; we have been told.* The Activity page's
Network view gives the same reason on each call that was turned away, rather than a bare error.
Nothing is taken off your allowance for a call that never ran, and your own provider keys are
untouched — an agent with one as its main model or its fallback carries on as if nothing happened.

We hear about it the moment it starts, from the same firewalls that saw the calls refused, and
again from a check that watches the account every fifteen minutes and warns us well before it gets
there. The message clears itself as soon as one of your agents gets an answer again, or at the next
check after we top up, with nothing for you to do.

## Turning them on

You get them automatically as soon as your firewall is up, **unless you already have a provider key
of your own that agents can use**, and the first agent is set to Kimi. Two things that look like a
key of your own do not count: a key your provider refused (an agent on it answers nothing but
"authentication failed") and the Vercel key behind the [firewall's AI review](ai-firewall-review.md),
which is the firewall's own and is never put on an agent. Organisations in either of those
positions get the included tokens too, on the next heartbeat, with nothing to click.

An organisation that does have a live key of its own sees a **Turn on included tokens** button on
the same card instead. We do not hand them over by ourselves there, on purpose: once anyone is
approved to talk to an agent, a change to model providers needs a confirmation code, and we are not
going to send you one for a change you never asked for. Press the button and the code is sent then,
the same way as any key you add yourself.

It is worth pressing even if you never want your agents to *answer* on these tokens, because
[searching memory by meaning](agent-memory.md) runs on them. Once they are on, **every** one of your
agents gets it within the hour, whatever model it answers with, and nobody is asked for anything
again. While it is off, each agent's own Model page says so and points at this button.

Either way, an agent that has no model of its own is bound to the included tokens straight away, so
it can answer. That also covers an agent that came up before the tokens were live: it is put on
them within seconds of them going active, rather than waiting for its next rebuild. Agents already
running on one of your keys are left alone; to put the included tokens on one of those, pick them
as its main model or fallback on the agent's Model page. The card says so while no agent uses them.

None of this overrides you. An agent whose model you deliberately took off is left without one, and
a code you cancel is not retried; a code nobody answers is retried a few times, spaced out, and
then left alone. Turning a provider on for the whole organisation is a fresh decision, though, and
that does put it on every agent that has no model.

## Voice in meetings and phone calls

A meeting or phone call that uses AI Gateway as its speech provider draws on the same allowance. The
gateway charges voice in dollars like everything else, so the speech model's price decides how fast
it goes: the settings show it next to each model. The gpt-realtime models are billed by use (about
$1.50–3 an hour of meeting); models billed per connected second, such as GPT-Live, charge for silence
too. On a Starter plan, an hour of a $3-an-hour model uses 3M of the 5M monthly tokens.

## Worth knowing

- **The reset is a calendar month**, not your billing date. An allowance that runs out on the 28th
  comes back on the 1st, whenever you happen to be billed.
- **Usage is read every 15 minutes**, so the bar can lag a few minutes behind a busy agent. The
  limit itself is enforced live, at the gateway. Each read also keeps an hourly sample, which the
  forecast on [AI usage](ai-usage.md#forecast) reads.
- **A top-up counts in the key's limit.** The key's monthly budget is the plan's allowance plus the
  top-up credit, less what earlier keys of the month spent. On the 1st the top-up credit drops by
  what the last month used above the plan, read from the last 15-minute sample.
- **A month used up with no key** (none is made when nothing is left) gets one again on the 1st, or
  as soon as a top-up makes room. Before top-ups such an organization waited for nothing.
- **A rebuilt firewall gets a new key**, carrying what the month had already spent, so a rebuild
  neither costs nor gains you allowance. If the month was already used up, no new key is issued
  until the reset. The key is sent on the firewall's first report after it is running. If an agent
  still came up before the key arrived, its Model page reads "This provider is not set up on the
  firewall", and ControlClaw asks again by itself ten minutes later, at most three times a day.
  Apply on the agent's Model page does the same thing at once.
- **Deleting your last agent without keeping the firewall** takes the key with the firewall. The
  next firewall is sent a new one on its first report, and your next agent is put on it in the
  same step. If that first attempt goes missing (a brand-new firewall restarts itself once while
  it finishes setting up), it is sent again on the next report. An agent that asked for its model
  before the key arrived is asked again as soon as it lands, not ten minutes later.
- **Changing plan** keeps the same key and moves the allowance to the new plan's size right away.
- **Cancelling** takes the included tokens off your agents, and search by meaning with them. Agents
  with their own provider key keep working, and go back to searching their memory by keyword.
- **A new agent gets search by meaning from the start**, with its first model. One that has been
  running a while picks it up within the hour, from a sweep that settles twenty boxes at a time.

## How it works underneath

Each organisation gets its own [Vercel AI Gateway](https://vercel.com/ai-gateway) key with a
monthly dollar budget, the plan's tokens divided by a million. The control plane creates the key
and hands it straight to the organisation's firewall inside an encrypted command, exactly like a
key you paste yourself ([Model providers](llm-providers.md)). ControlClaw's database keeps only the
gateway's id for it, never the key.

The agent box holds a placeholder and an OpenClaw provider block (`models.providers.controlclaw`)
pointing at the gateway with the four models above. On the way out, the firewall's proxy swaps the
placeholder for the real key, but only for those models, and only for generation requests: a
request for any other model, or for anything else the gateway offers, is answered at the proxy and
never reaches it.

Searching memory uses the same key by a different route. OpenClaw keeps an embeddings credential of
its own (`memory.search.remote`), so the box holds the same placeholder there — no provider block,
no auth profile, nothing added to the models the agent can answer with. The proxy swaps it on that
agent's traffic like any other, with the same allow-list, so the key can be spent on the embedding
model and nothing else. That is why an agent on a ChatGPT subscription can search by meaning: the
embedding request never carries the subscription's token, which an embeddings endpoint would refuse.

**Your prompts never pass through ControlClaw.** They go from your agent box to your firewall and
out to the gateway. The control plane can create, re-budget and delete keys; it cannot read what
your agents say, and a compromise of it would not change that.

Two details follow from the budget living at the gateway: the limit is a soft cap (the request that
crosses it still completes), and the "used up" answer is reworded by your firewall into plain
language before the agent ever sees it.

Your firewall tells the two "no" answers apart. One is your allowance for the month; the other is
ControlClaw's account behind it, which is not your problem and is worded as such — and your
firewall is what tells us it has happened, without sending us anything about the call.

### Prompt caching

Most of what an agent sends with each model call is the same every time: the system prompt and the
tool descriptions (13,000 to 22,000 tokens on a new agent, depending on the model's tokenizer),
then the conversation so far. A provider can keep that prefix from the previous call and read it
back instead of processing it again, at a fraction of the price. Cached input on the gateway costs a
tenth of normal input for Claude and GPT-5.4 mini, and about a sixth for Kimi K2.6. Claude charges
1.25 times the input price to write the cache the first time. The allowance is a dollar budget,
so caching also makes the included tokens last longer.

OpenClaw only asks for this when it knows the endpoint supports it. For the gateway it does not
know, so the provider block tells it, per model (`compat` on each entry of
`models.providers.controlclaw.models`):

- `supportsPromptCacheKey: true` on all four models. OpenClaw then sends a `prompt_cache_key` per
  session, which helps the upstream route one conversation to the machine that has its cache.
- `cacheControlFormat: "anthropic"` on the two Claude models. Claude caches nothing unless the
  request marks where the reusable part ends. OpenClaw then puts Anthropic's `cache_control`
  markers on the tool list, the stable part of the system prompt and the latest message, and the
  gateway's Chat Completions endpoint passes them on to Anthropic.

Measured on a dev agent on 2026-10-15 (OpenClaw 2026.9.33, five turns in one session, averages of
turns 2 to 5):

| Model | Cached tokens without → with | Cost per turn without → with |
| --- | --- | --- |
| Claude Haiku 4.5, 15,600-token prompt | 0 → 15,584 | $0.0158 → $0.0017 |
| Claude Sonnet 5, 21,700-token prompt | 0 → 21,624 | $0.0438 → $0.0048 |
| Claude Haiku 4.5, 52,300-token prompt | 0 → 52,247 | $0.0524 → $0.0054 |
| Claude Sonnet 5, 67,400-token prompt | 0 → 67,328 | $0.1350 → $0.0138 |

GPT-5.4 mini and Kimi K2.6 cached as much without the switches as with them: OpenAI caches on its
own, and Kimi's upstreams do too, with misses now and then that the cache key did not prevent.

What caching does **not** do is make every reply faster. Time to first token went down for Claude
Sonnet 5 with a long prompt (2.9 s to 2.0 s on the agent, and a median of 1.62 s to 1.21 s in
direct calls), and moved by less than the noise for Haiku, GPT-5.4 mini and Kimi K2.6. Latency
through the gateway also varies a lot from one minute to the next, so a single slow reply says
little. The first turn of a session costs a little more on Claude, because writing the cache is
billed at 1.25 times the input price.

The gateway also has a caching switch of its own (`providerOptions.gateway.caching: "auto"`). It
is not used: OpenClaw's markers already cover Claude, and they also keep the conversation cached
as it grows, not only the system prompt.

**How agents get it.** A new agent gets the block with its first model. An agent that was already
running keeps the block its firewall stored when the included tokens were first set up, because a
firewall stores a provider block with the credential. It changes once both boxes are updated:

1. the firewall is updated, and then reports `llm_blocks`: it accepts a `providerBlocks` field on a
   push and replaces the stored block with it (same endpoint only; only the model list and the
   caching switches can change);
2. the agent is updated, and then reports its provider blocks with the caching switches on
   `/llm/status`;
3. the hourly memory sweep (`runReconcileAgentMemory`) compares what the agent reports with the
   current block, and pushes to an agent that is behind. Every push carries the current block.

The sweep leaves an agent alone when its firewall does not report `llm_blocks` or the agent does
not report its blocks, so an older box is not pushed to every hour without effect.

### Key names, and why dev databases do not delete each other's keys

Production, previews and every dev database keep their keys in the same Vercel team. Each key is
named `cc-<namespace>-<organizationId>`, and an hourly sweep deletes keys in its own namespace,
older than an hour, that its database does not hold. So two databases must never share a
namespace.

| Where | Namespace |
| ----- | --------- |
| Production (`VERCEL_ENV=production`) | `AI_GATEWAY_KEY_NAMESPACE` if set, else `production`. Unchanged |
| Previews (`VERCEL_ENV=preview`) | `AI_GATEWAY_KEY_NAMESPACE` if set, else `preview`. Unchanged |
| Anything else: a laptop, an agent box, CI, `vercel dev` | The first 12 characters of `AI_GATEWAY_KEY_NAMESPACE` (else `VERCEL_ENV`, else `local`) without hyphens, then this database's 8-character id, e.g. `devtestab12cd34` |

The id is a random value in the one-row `gateway_key_namespace` table, made the first time it is
needed. Every agent box gets the same dev `.env` (`AI_GATEWAY_KEY_NAMESPACE=devtest`), so before
the id existed one box's sweep deleted another box's live keys, and that box's agent got a 401
from the gateway.

- A dev namespace has no hyphen. The sweep matches the namespace on whole hyphen-separated
  segments, so `devtest` never claims `cc-devtest2-…` or `cc-devtestab12cd34-…`.
- Resetting a dev database (`pnpm db:reset`) gives it a new id. Keys the old one made are then no
  database's, and nothing deletes them. They only cost money if something still uses them; delete
  them in the Vercel dashboard (AI Gateway, API keys) when they pile up.
- Keys made under the old shared `cc-devtest-` name are left alone by every new dev database. The
  database that made one still uses it, since the key is looked up by id, not by name.
- A database copied with its data (a dump restored elsewhere) keeps the id. Delete the
  `gateway_key_namespace` row in the copy so it makes its own.
