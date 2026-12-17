# AI models: OpenAI, ChatGPT, Anthropic, Google, OpenRouter

An agent needs an AI account to answer with. Without one, every message gets "Authentication
failed (provider returned HTTP 401)". Providers are set up **once for the whole organisation** on
**AI models** (`/settings/ai-models`), and each agent picks which of them it
uses on its own **Model** page (`/dashboard/agents/<id>/model`, the sparkle button on the agent
card): one **main model** it answers with, and one optional **fallback** for when the main one is
down or out of quota. One credential can serve any number of agents.

Five providers this round:

| Provider | What you give | What it is |
| --- | --- | --- |
| OpenAI | an API key (`sk-…`) | GPT models billed per token to your OpenAI account |
| ChatGPT | a sign-in at OpenAI | your ChatGPT Plus/Pro/Team subscription through Codex; no key, no per-token bill |
| Anthropic | an API key (`sk-ant-…`) or a `claude setup-token` (`sk-ant-oat01-…`) | Claude models |
| Google Gemini | an API key from AI Studio | Gemini models |
| OpenRouter | an API key (`sk-or-…`) | many vendors behind one key |

Alongside them, every plan comes with [included AI tokens](included-ai-tokens.md): an AI account
ControlClaw provides, already set up, that a new agent uses until you add a key of your own. It has
its own card at the top of the page, covers a short list of cheap models, and cannot be removed
(take it off an agent instead). Adding your first own key makes that key the default for agents you
create afterwards.

The same page also carries the **Web search** card, which is a different thing: not which model an
agent answers with, but which search provider it looks things up with. See
[Web search](web-search.md).

A sixth entry, **Vercel AI Gateway**, is used only by the firewall's own
[AI review](ai-firewall-review.md), for example with TypeSafe's Jev decision model. It goes
through the same confirmation and is stored the same way, but it is never bound to an agent,
never the default, and never pushed to an agent box.

## Where the keys go

Like channel tokens, a key is typed in the console **once** and handed straight to your
organisation's **firewall** (the proxy box every secured agent sits behind). It lives there in an
encrypted file under the firewall's own key. ControlClaw's database keeps the last four characters.

The agent boxes never hold the key. They get a **placeholder** that looks like a key (`sk-cc-…`),
and the firewall's proxy swaps it for the real one on the way to the provider (`api.openai.com`,
`api.anthropic.com`, and so on). A placeholder is useless anywhere else: it only works on that
provider's host, from that agent, through your proxy.

**ChatGPT** works the same way with one more moving part: OpenAI issues short-lived access tokens
and rotates the refresh token every time, so the firewall keeps both and refreshes the access token
itself before it expires. The agent holds a placeholder shaped like the token, the proxy swaps it on
`chatgpt.com`. A sign-in that OpenAI later revokes (password change, sign-out everywhere) shows up
as a failed provider; sign in again.

### One OpenClaw provider, two sign-ins

OpenAI and ChatGPT are two cards here but one provider inside OpenClaw: `openai`. Which of the two
an agent is using is decided by the **auth profile** behind the model, and that is also what picks
where the request goes — an API-key profile goes to the OpenAI platform, a token profile goes to
Codex on `chatgpt.com` with a different set of accepted parameters.

So an organisation can hold both at once, and the model an agent answers with names the profile it
belongs to: `openai/gpt-6.1-sol@openai:controlclaw-chatgpt` is the ChatGPT subscription,
`openai/gpt-6.1-sol@openai:controlclaw` the API key. You never type that — the console stores the
plain model name and adds the profile on the way to the box.

Two consequences worth knowing. Both cards read their model list from the one `openai` provider on
the agent, so the console filters it: the ChatGPT card leaves out the tiers the subscription does
not serve. A model a particular account has no access to can still be offered and then refused when
used. And boxes set up before
2026-09-17 were configured a different way, under a provider name OpenClaw has retired; they are
cleaned up automatically the next time any provider change reaches them.

## Setting up

**A key.** Click **Add key** on the provider's card, paste it, and it is on its way to the firewall.
The card shows "Waiting for the firewall" for a few seconds, then how many agents use it. Each agent
that gets a new or removed provider restarts its OpenClaw for a few seconds: a running gateway does
not notice a credential added behind its back, so the agent box restarts it unless OpenClaw already
reports the provider.

**ChatGPT.** Click **Sign in with ChatGPT**, then **Sign in at OpenAI**. The dialog shows a short
code and a link to `auth.openai.com/codex/device`. Open the link, sign in with the ChatGPT account
the agents should use, type the code. The console notices within a few seconds and hands the login
to the firewall. You have 15 minutes.

**Anthropic with a Claude subscription.** On your computer run `claude setup-token`, then pick
**Claude subscription token** in the dialog and paste the `sk-ant-oat01-…` token.

The **first provider you add becomes the default** and is enabled at once, as the main model, on
every agent that has none. Later providers are added to the organisation only; you enable them per
agent. Change the default with the star on a card: new agents get it when they come up.

## Per agent: two slots

An agent's Model page has two cards, **Main model** and **Fallback model**. Each is a provider (one
of the organisation's) plus a model, and **Apply** sends the change. The model list comes from the
agent's own OpenClaw (see [Which models are offered](#which-models-are-offered)); picking a
different provider starts on that provider's default model. **Remove fallback** leaves the agent
with its main model only. The line at the top says what the agent box actually answers with right
now.

### Which models are offered

For OpenAI, ChatGPT and Anthropic, the list is the agent's own OpenClaw catalog when the agent
answers, cut down to chat models the credential can use: the ChatGPT card leaves out the Pro and
Nano tiers and the models the Codex route has retired (GPT-5.4, GPT-5.4 mini and older). When the
agent does not answer, the console shows a short list it keeps itself. Google and OpenRouter show
the agent's catalog as it comes.

The default, which a new agent starts on and the list shows first, is **GPT-6.1 Sol** for OpenAI and
ChatGPT and **Claude Opus 5.5** for Anthropic. Changing a default never moves an agent: an agent keeps
the model it has, and its slot keeps showing that model even when the list no longer offers it.

The hand-kept list and the defaults are in `app/(llm)/lib/model-choices.ts`, shared with
[Doctor](agent-doctor.md). Nothing updates them automatically: when OpenClaw ships new models, edit
that file.

Two slots means something has to give when you fill one that is taken:

- Putting the current **fallback** in the main slot swaps the two — an explicit trade, both
  providers stay.
- Putting a **new** provider in the main slot moves the old main model down to the fallback slot,
  if it is free.
- With both slots full, a **third** provider in the main slot replaces the main model. The fallback
  stays, and the change names the provider it replaces ("… as the main model, replacing OpenAI").
- Choosing another **fallback** replaces the one in that slot. The main model is untouched, and the
  change says whose place it takes ("… as the fallback, replacing Anthropic") — in the console and
  in the confirmation message, so nothing is unbound without being named.
- A change that would leave the agent **without a main model** is refused: it could not answer.
- Removing the main model while a fallback is set moves the fallback up: an agent is never left
  with only a fallback.

A change that moves a second provider (a swap, a demotion, a replaced fallback) lands only when the
firewall reports it applied. Until then the console shows the arrangement the agent boxes still
have, and a cancelled or refused change leaves everything where it was.

### When the agent does not answer in time

Switching a model can take the agent a minute or more: OpenClaw checks each key and may restart.
If the firewall stops waiting before the agent answers, that is not a refusal. The agent may well
have made the switch. The console then shows the new arrangement with **Confirming with the
agent…** under the slot, not an error, and settles it from what the agent itself reports it runs,
usually within half a minute. If the agent still has not switched three minutes later, the slot
says **Applying model…** and the firewall sends the model again, the same retries as a new box
gets (see [What a rebuild keeps](#what-a-rebuild-keeps)). Only an agent that answers and says no
turns the slot red.

### When the agent says no

If the agent answers and refuses a change to one agent (a new main model, a new fallback, a new
model in a slot, or **Remove fallback**), the change is **failed**, not applied. The console shows
the reason in plain words, nothing moves, and the firewall goes back to what the agent still runs,
so later pushes do not try the refused change again. The firewall also sends the agent its old
state once more, in case the agent had already logged a credential out before it refused.

Real case (2026-10-08, agents on release 1.2.0 with OpenClaw 2026.9.9): OpenClaw refuses a
settings write that takes entries out of a list unless the write names that list. The agent did
not name them, so replacing a fallback and **Remove fallback** were refused. The console recorded
them as done, and the fallback was back after a refresh. The agent now names every list a write
shortens (`arrayReplacePaths` in `rust/bins/vm-agent/src/platform/gateway.rs`), but only once the agent is
updated. Until then those changes fail with "Your agent could not remove the old setting, so
nothing changed. Update the agent from its page, then try again."

### When the console and the agent disagree

The agent is the truth for what it answers with. Whenever the console reads an agent's model (its
Model page, a model waiting to be confirmed, and an hourly check of every agent) and the agent
runs a provider and model of yours that the console does not show in that slot, the console
changes to match and the Activity page says so ("The agent is running ChatGPT gpt-5.6-sol, falling
back to Included AI tokens Kimi K2.6. The console now shows the same."). It never does this while
a change for that agent is in progress, and it leaves the slots alone when the agent runs a model
the organisation has no working provider for.

## Confirmation codes

A provider change is a security change: whoever owns the key sees the agent's conversations in
their provider account, and a swapped key would send them to a stranger. So the same rule as
channels applies. While nobody is approved to talk to any of your agents, changes apply at once.
From the moment one person is approved on any agent, **every change needs a code**: the firewall
writes a one-line summary ("Replace the OpenAI key (…a1b2)", "Use ChatGPT gpt-5.6-sol on marcobot
as the main model", "Use Anthropic claude-opus-5 on marcobot as the fallback") and a 6-digit code,
and has an agent send both to an approved person over their channel. Type the code in the console; if the message says something else than what you asked for,
do not. Codes last 10 minutes, 5 tries, one change at a time per organisation.

A new agent coming up with a default provider set is proposed the same way. What happens next
depends on whether that provider is already in use:

- **Another of your agents already answers with it.** The firewall applies it with no code, as part
  of creating the agent. You approved that login or key once already, and the new agent gets the
  same one. Activity says "applied with the agent's creation, no code", and the New agent dialog says
  so before you create it.
- **No agent uses it yet**, or it would replace something, or the agent already has a model, or it
  is on a different provider. An approved person gets a code, as for any other change. Until it is
  confirmed the agent has no model.

The firewall decides which case it is, from what it holds itself: the credential and who uses it,
which channels are on the agent, and when it first saw the agent (within the last 30 minutes, and
not before the firewall's own last restart). Changing the new agent's model later always needs a
code. The reasoning, and what a compromised control plane could and could not do with it, is in
`docs/security-design.md` ("A new agent's first model").

Because the model now applies the moment the agent reports ready, the agent box can still be
unreachable for that one push (its HTTPS certificate may not exist yet). A model change that the
firewall applied and a box did not take is sent again as a push, and from there it is retried like
any push after `/ready`: 30 s, 1 min, 2 min apart, for 30 minutes. Meanwhile the Model page says
"Applying model…".

A code for one of those automatic binds that nobody answers is retried a few times, ten minutes
apart and at most three times a day, and then the agent is left alone. A code you **cancel** is not
retried at all: cancelling is an answer.

## What a rebuild keeps

- Re-provisioning an **agent** box: the firewall re-applies its providers as soon as the box
  reports ready.
- A new box often reports ready before OpenClaw can take a model (its CLI is slow on a cold box),
  so the first push can time out. When the firewall says the box did not take it, the control plane
  sends it again on the firewall's heartbeat: 30 s later, then 1, 2, 4 and 5-minute gaps, for 30
  minutes. Meanwhile the agent card and the Model page say **Applying model…**, not "No model yet",
  and the Activity page gets one line only: when it finally lands ("Model applied once the agent
  answered") or when the 30 minutes run out. After that, **Apply** on the agent's Model page sends
  it again by hand. The firewall waits up to 90 s for a push (25 s for other calls to the box).
- Rebuilding the **firewall**: the provider file is lost with it (a new firewall has a new key). The
  console still lists the providers; add the keys again and sign in to ChatGPT again.

## Checking a key or sign-in

Every provider card on AI models, and each model on an agent's Model tab, has a **Check** button.
It has your firewall try the key or sign-in at the provider now. The line under the button shows
the result: it works, it works but you've reached your usage limit, the provider refused it, the
firewall couldn't verify it, the provider had an error, or the firewall couldn't reach the provider. The key never leaves the
firewall. A check takes a few seconds, because the firewall picks it up on its next
report.

What the firewall does for each:

- **A key or a Claude subscription token**: one request that needs the key and changes nothing (the
  provider's model list; OpenRouter's key endpoint; the AI Gateway's credit endpoint). A 401 is a
  refusal. A 403 is a refusal only when the provider says the key is invalid. Otherwise the line says
  the firewall couldn't verify the key. A key limited to some permissions, or a Google key whose API
  is off, can't list models but can still work for chat. A refusal is shown, but the firewall doesn't
  mark the key failed: the line is the answer, and you decide whether to replace it.
- **ChatGPT**: if the sign-in isn't expired, the firewall tries its current access token with one
  request to ChatGPT that changes nothing (it reads your plan's usage). It doesn't refresh the token.
  It refreshes only when the sign-in is expired or about to expire, is already marked expired, or
  ChatGPT no longer takes the access token. If OpenAI refuses the refresh, the sign-in becomes
  expired (below). If ChatGPT's token endpoint is busy (HTTP 429) or down (5xx), the line shows an
  error and the sign-in stays as it was. A sign-in that was expired and that OpenAI takes again is
  active again, and is the default again if it was. The timed refresh before the access token
  expires follows the same rule: when the endpoint is busy or down, the firewall tries again later
  and doesn't mark the sign-in expired.
- **Any key or sign-in**: a check of the same key or sign-in within a minute shows the same answer
  and asks the provider nothing.

On a firewall older than the check, the line says "Your firewall’s software is too old for this
check".
Members do not see the button: a check can change a sign-in's state.

## The firewall checks them by itself

An agent that is idle, or whose OpenClaw stopped calling after one refusal, does not show that a
sign-in or key stopped working. So the firewall checks each one itself, without spending tokens:

- When: every 20 minutes, on its next pass (within a minute) after you add a key or reconnect a
  sign-in, and within a minute after the proxy sees the provider refuse a call (at most once every
  2 minutes).
- How: it is the same check as **Check**, with the same 60-second answer.
- A key: unlike **Check**, two refusals in a row (90 seconds apart) mark the key failed, show the
  reason on its card, and open the problem at once ([problems.md](problems.md)), which goes in the daily email. A later
  check that passes sets it back to active. A restricted OpenAI key that may not list the models is
  left alone.
- ChatGPT: as **Check** does it. A sign-in whose access token ran out without a refresh is
  refreshed by the next check, and only a refresh OpenAI refuses for good fails it.

The firewall does not check the included AI.

## When a sign-in expires

OpenAI can stop accepting a ChatGPT sign-in, for example after a password change, a sign-out on
all devices, or a revoked session. The next time the firewall tries to refresh it, OpenAI refuses,
and the sign-in shows as failed. Then:

- The provider card on AI models turns red and shows OpenAI's reason. Its button becomes **Sign in
  again**.
- On each agent that uses the sign-in, the Model tab gets a warning dot and a red box at the top,
  "ChatGPT sign-in expired", with **Sign in again** and **Check**. The model that uses the sign-in
  shows the same warning.
- **Sign in again** opens the same dialog as on AI models. It signs in the whole organization, not
  only this agent.

A key that failed the same way shows, for example, "OpenAI key stopped working" and a **Replace
key** button.

Members see the red box without the buttons, with a line asking them to ask an owner or admin.

## Where to look when something is off

- The provider card turns red with the reason (a key the provider refused, a ChatGPT login OpenAI
  revoked), and so does the Model tab of every agent that uses it. **Check** asks the provider again.
  The agent card says why a binding is not applied (agent not reachable, OpenClaw down).
- **Recent changes** on both pages and the **Activity** page keep the history.
- "Your firewall has not reported in recently": changes wait for it; see the Firewall page.
- "Reading the agent…" on the agent's line is the live read on its way: the page comes from the
  database and the box is asked once it is up. If the box never answers the line becomes "The agent
  did not answer, so what it uses right now could not be read" with a **Try again**.

## For developers

- **The page never waits for the box.** `runListAgentLlm` takes `readBox: false`
  (`BoxReadOptions` in `app/(vm)/lib/box-read.ts`) and the agent and settings pages pass it, so a
  server render is database-only and `live.boxRead` comes back `deferred`. `llm.listAgent` — what
  the panel polls, first ask immediately when the read was deferred — keeps the default. It is the
  slowest of the box reads, because `/llm/status` has to come back before `/llm/models` can be
  asked for the providers it named: two round trips, 24s against a box that has gone quiet.
- The two slots are one `agent_llm_binding` row each, with `role` = `primary` | `secondary` and a
  unique index on `(vm_id, role)`. `role` is null on a removed binding — history holds no slot —
  and on a binding whose change is still with the firewall. `planSlot` decides what moves,
  `applySlot` moves it once the change is applied (parking a row on null for one statement, since
  the two slots are a unique index).
- An agent with no model is filled in from two places. `ensureDefaultBinding` runs once per box,
  from its `/ready` report, and proposes the org's default provider. `reconcileAgentBindings` runs
  on every firewall heartbeat and covers what that misses — most often an agent that reported ready
  while the credential was still on its way — but **only when the org's default is the included AI
  tokens**: an organisation on its own keys decides for itself what an agent answers with.
  `shouldAutoBind` (in `llm.schema.ts`, pure) is what reads the agent's `llm_change` history and
  decides whether asking again is welcome.
- A per-agent push that timed out (`timedOut: true` from a current firewall, or the message "did
  not answer in time" from an older one) settles the binding as `pending` with the slots moved,
  since the firewall's store already holds the new arrangement and every later `llm.push` re-applies
  it. `syncAgentLlmFromBox` settles it from the box's `GET /llm/status`: `planBoxSync`
  (`box-sync.ts`, pure, tested in `box-sync.test.ts`) confirms it, fails it after
  `LLM_CONFIRM_GRACE_MS` and queues a push, or moves the rows to what the box runs (`llm.synced` on
  the Activity page). Called from `runListAgentLlm`, from `confirmPendingBindings` on the firewall
  beat (one box read per beat, only while something is pending), and from the hourly memory sweep.
- **The check** is `llm.checkCredential` → `runCheckLlmCredential`: it queues `llm.check
  {credentialId}` and answers `pending` with the command id, and the page asks again with it (as the
  health check does) until the result is in, or says the firewall did not answer after 60 s. The
  firewall side is `check` in `rust/bins/mitm-agent/src/channels/llm/mod.rs` (`check_request` per
  provider host and `classify_check`; a sign-in not due for a refresh is tried with `sign_in_probe`,
  `GET chatgpt.com/backend-api/wham/usage` as OpenClaw reads it; one that is due, failed, or whose
  access token gets a 401 goes through the same `take_refresh` as the timed refresh, which also
  clears `failed` when the provider takes it again). Only `refresh_token_dead` (a 400, 401 or 403
  with an OAuth `error`) marks a sign-in failed, on a check or a timed refresh. Repeats are limited
  twice: the console hands back the check of the same credential queued or answered within
  `LLM_CHECK_REUSE_MS` (60 s) instead of queueing another, and the firewall runs one check at a time
  and keeps each credential's answer for `CHECK_REUSE_MS` (60 s) while its secret and state are
  unchanged. `onLlmCheckLanding` turns a ChatGPT sign-in that works again active and gives it its
  default flag back, called from the firewall beat before the command is settled, so a page that
  sees the check done also sees the credential active; a refused one comes in as the usual
  `llm.refresh:<id>` report. The words are `llmCheckLine` in `packages/console-ui/src/lib/llm-check.ts`,
  shared with the standalone panel, and the button is `CredentialCheck` in the same package. The
  agent's own MCP has `model_check` for the credential its own slot uses. The sign-in and key dialogs
  and their RPC calls are `useProviderSignIn` (`components/ProviderSignIn.tsx`), so **Sign in again**
  is one flow on both pages.
- Control plane: `app/(llm)/lib/llm.server.ts` (proposals, the ChatGPT device login, results),
  `llm.rpc.ts`, `llm.schema.ts` (the catalog: OpenClaw provider ids, default models, swap hosts and
  headers, key formats), `model-choices.ts` (the offered models, the hand-kept list and the
  recommended defaults, shared with Doctor), `codex-device-flow.ts`; tables in `lib/db/schema/llm.ts`; commands
  `llm.propose|confirm|cancel|push` on the firewall queue.
- Firewall: `rust/bins/mitm-agent/src/channels/llm/mod.rs` (`LlmFirewall`), `llm-store.ts`
  (`/opt/controlclaw/state/llm.enc`), `consent-codes.ts` (shared with channels), refresh loop every
  minute, `LLM_PLAIN_KEYS=1` pushes real keys instead of placeholders. A proposal names one
  credential and the slot it should hold; `setBinding` moves whoever held that slot the same way
  the control plane does, and `applyBody` sends `model.primary` plus `model.fallbacks` (the
  fallback, or nothing). Proposals also carry `agents[].isPrimary` for firewalls still running the
  mitm-agent from before the two slots: boxes are not updated in place.
- Agent box: `rust/bins/vm-agent/src/platform/llm.rs`, `routes/llm.ts`: `POST /llm/apply` (firewall-signed,
  `purpose: "llm"`) runs `openclaw models auth paste-api-key|paste-token` with the value on stdin,
  writes the ChatGPT provider as a custom `models.providers.openai-codex` block (OpenClaw reads the
  account id out of the placeholder, which is JWT-shaped for that reason), patches
  `agents.defaults.model`, and restarts the `openclaw` service when `models.authStatus` still does
  not list the applied provider (OpenClaw 2026.9.4 keeps a stale auth snapshot otherwise);
  `GET /llm/status` and `GET /llm/models` are reads.
- Memory search rides along: a credential whose catalog entry has a `memory` block (only the
  included AI tokens today) makes the firewall send `memory` in the same `/llm/apply`, and the box
  writes `memory.search`. See [`agent-memory.md`](agent-memory.md).
- Local development: `scripts/dev-fake-mitm-box.ts` simulates the `llm.*` commands and prints the
  codes; `/demo/llm` shows every state. For the included tokens it has to be run next to
  `scripts/dev-fake-ai-gateway.ts` with `AI_GATEWAY_API_URL` pointed at it, or key management calls
  `api.vercel.com` for real.
