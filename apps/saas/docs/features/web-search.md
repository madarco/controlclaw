# Web search

Your agent can search the web. Ask it something it cannot know, like today's news, a version
number, what a company announced this morning, and it runs a search and answers from the results.
There is nothing to set up and no API key to paste.

**New agents have it from their first minute. Agents you already have need one update.** The
search provider is installed while a box is being built, and a box is built once. An agent created
before this shipped keeps answering "web_search is disabled or no provider is available" until you
press **Update** on its page, which takes a few minutes and is the same update button described in
[agent-updates.md](agent-updates.md).

## What it searches with

Searches go through **Parallel**, a search index built for AI agents rather than for people
clicking links. It returns a few dense excerpts per result instead of a page of blue links, which
is what the agent actually reads.

Two things follow from that.

**Answers are as fresh as the index.** A story from this morning usually comes back. Something
published in the last few minutes may not.

**A search is not a visit.** The agent gets excerpts. When it needs the whole page it opens the
URL, either by fetching it or in its [browser](agent-browser.md), which is also what it uses for
anything behind a login.

## Its limits

ControlClaw uses Parallel's **free tier**. No key, no account, no bill, and these limits.

**It is rate limited, but not tightly.** Parallel's paid API buys higher limits, so the free tier
has some. We have not found it: sixteen searches fired back to back from one box all came back in
about a second each, with no throttling. Treat a burst as fine and a runaway research loop as the
thing that might get told to slow down. When that happens the agent sees the error and normally
retries or works with what it already has.

**There is no quota to top up.** No dial in the console raises it, because there is no account
behind it to raise it on.

**There are no filters.** Country, language and date filters belong to the paid search providers.
The agent can still say "news from this week" in the query. Nothing enforces it.

If your agents search heavily enough to hit the limit, the fix is a key of your own. See below.

## Switching to something else

The provider is one setting on the box, `tools.web.search.provider` in OpenClaw's config, and your
agent can change it for you. Ask it to set the web search provider to `duckduckgo` and it will.
DuckDuckGo is installed on every agent alongside Parallel, so switching costs nothing and needs no
key. It is the fallback worth knowing about when Parallel is rate limiting you.

DuckDuckGo has its own catch. It reads DuckDuckGo's plain HTML pages rather than an official API,
so under heavy use it can start serving bot checks instead of results. Parallel gives better
results, which is why it is the default.

**Anything you set, we keep.** ControlClaw only chooses a provider when nothing has chosen one. If
you or your agent set one, re-provisioning or updating the box leaves your choice alone. Turning
web search off entirely counts as a choice too: an agent with search switched off stays that way
through an update. One case to know about: if you *clear* the provider to go back to OpenClaw's
automatic pick, the next update puts Parallel back, because an empty setting is how the box
recognises a fresh agent.

## Your own search key

If the free tier is not enough, give the whole organisation a paid one. **Settings → Model
providers** has a **Web search** card under the model providers, and it takes a key for either of:

| Provider | What you give | What it is |
| --- | --- | --- |
| Tavily | an API key (`tvly-…`) from [app.tavily.com](https://app.tavily.com/home) | search built for agents, billed per search |
| Brave Search | a Search plan key (`BSA…`) from [brave.com/search/api](https://brave.com/search/api/) | Brave's own index, with filters and a free tier of its own |

One key, every agent. There is nothing to choose per agent, because the provider is one setting on
the box. Remove the key and every agent goes back to Parallel; they never stop being able to
search, the results just get thinner again.

**The key goes where a model key goes.** You type it in the console once and it is handed straight
to your organisation's firewall, where it lives in an encrypted file under the firewall's own key.
ControlClaw's database keeps the last four characters and nothing else. The agent boxes get a
**placeholder** that looks like a key (`tvly-cc-…`, `BSAcc…`), and the firewall's proxy swaps it
for the real one on the way to `api.tavily.com` or `api.search.brave.com`. A placeholder is useless
anywhere else: it only works on that provider's host, from one of your agents, through your proxy.
So a search key is exactly as safe as a [model provider key](llm-providers.md), and for the same
reasons.

**And it needs the same confirmation.** Whoever holds the key sees every query your agents run, so
once anyone is approved to talk to any of your agents, adding, replacing or removing it needs a
6-digit code the firewall sends them over their channel, with a one-line summary it writes itself
("Use Tavily for web search (key …a1b2)"). Before anyone is approved, changes apply at once. Ten
minutes, five tries, one web search change at a time.

Switching provider later is one step: click the other provider's button and paste its key. The old
key is deleted from your firewall, and on every box the old plugin is switched off and its settings
cleared. That restarts OpenClaw on each box for a few seconds, because a plugin is only loaded or
unloaded on a restart; rotating the key of the provider you already use costs no downtime.

**Only the provider you use is switched on.** Tavily and Brave are installed on every agent so that
adding a key needs no download, but each one is off until it is the provider in use. A search
plugin that is on offers the agent its own tools (Tavily has `tavily_search` and `tavily_extract`)
whether or not it has a key, and an agent that calls one without a key tells you "Tavily is
unavailable". Parallel stays on throughout: it needs no key, adds no tools of its own, and is what
the agents go back to. Agents built before this heal by themselves the next time their box agent
starts, which an **Update** does, with one restart of OpenClaw. It waits for a meeting or a phone
call to end first.

A few things worth knowing:

- **A provider you set by hand is left alone.** If you or your agent pointed a box at DuckDuckGo,
  removing your key does not take that off. Only the provider ControlClaw installed is removed.
  The same goes for a Tavily or Brave key you put on a box yourself: that plugin stays on. A Tavily
  or Brave plugin with no key is switched off whatever the provider is.
- **A rebuilt agent gets it back** as soon as the box reports ready. A rebuilt *firewall* does not:
  its key file goes with it, and you paste the key again.
- **An old box will refuse it** with "This box does not have the tavily search plugin". The plugin
  is installed while the box is built, like Parallel and DuckDuckGo; press **Update** on the agent's
  page. Nothing is downloaded mid-change — a config write should not depend on npm being up.
- **A search key is not a model key.** Which models your agents answer with is the card above it.

The card turns red with the reason if the firewall could not apply the key, each agent line says
*not applied* with the box's own message, and **Recent web search changes** below the card and the
[Activity](activity.md) page keep the history.

## What it means for a secured agent

Searches leave through your firewall like everything else. They are ordinary HTTPS, so your
firewall inspects and logs them, and they show up on your [Activity](activity.md) page the way the
agent's other web traffic does: `search.parallel.ai` for Parallel, `html.duckduckgo.com` for
DuckDuckGo. No egress rule is needed to make search work, and an egress rule blocking those hosts
switches it off.

Parallel's free search is an MCP server, so your firewall's Integrations rules read each search as
a tool call on `search.parallel.ai`. The firewall knows that `web_search` there only reads, so the
default rule **Ask before destructive integration actions** lets it through, and a search needs no
approval. Parallel's `web_fetch` is not on that list: Parallel fetches any address for it, outside
your Internet access rules, so it still counts as deleting something and asks. OpenClaw does not
use it.

To ask before searches anyway, add an Integrations rule for the MCP server `search.parallel.ai` set
to **Ask** (all its tools, or the tool `web_search`). The built-in knowledge only stops the default
rule from asking; a rule of yours that names the server still applies. Approve the request once and
the agent's retry runs. The firewall ignores the random session id that OpenClaw adds to every
search, so the retry counts as the same call. Firewalls before this fix asked about every search,
and each retry made a new request. DuckDuckGo, Tavily and Brave are not MCP, so they never had this
problem.

What comes back is treated as untrusted text. A page telling your agent to ignore its instructions
is just words in a search result. The agent is told where the text came from, and a search result
never carries the authority of something you said.

## Why this needed doing at all

OpenClaw picks a search provider by itself, but only from providers that already hold an API key.
ControlClaw's models do not bring one. The included AI tokens run through a gateway, and your own
provider key is a model key, not a search key. So nothing was ever selected and `web_search`
answered "web_search is disabled or no provider is available" on every agent. Naming a key-free
provider fixes that, and it has to be named explicitly, because OpenClaw will not quietly fall back
to a key-free provider on its own.

## Related

- [Included AI tokens](included-ai-tokens.md), the models your agent answers on
- [Model providers](llm-providers.md), adding a key of your own
- [The agent's browser](agent-browser.md), for pages a search cannot reach
- [Activity](activity.md), where searches show up in your traffic log

## For developers

- One row per organisation in `web_search_credential` (`lib/db/schema/web-search.ts`), with its
  history in `web_search_change` and what each box last reported in `web_search_agent_state`.
  Deliberately **not** a row in `llm_credential`: that table holds model providers, each with a
  default flag, per-agent bindings with a main/fallback slot, a model ref and an OpenClaw auth
  profile. A search key has none of those, and putting it there would mean adding `tavily` and
  `brave` to the `llm_provider` enum and then excluding them again from every query that means "a
  provider an agent can answer with".
- Control plane: `app/(web-search)/lib/web-search.server.ts` (proposals, results),
  `web-search.rpc.ts`, `web-search.schema.ts` (the catalog: OpenClaw plugin ids and packages, base
  URLs, swap hosts and headers, key formats); commands `search.propose|confirm|cancel|push|forget`
  on the firewall queue.
- Firewall: `rust/bins/mitm-agent/src/core/search.rs` (`SearchFirewall`), `search-store.ts`
  (`/opt/controlclaw/state/search.enc`), `consent-codes.ts` (shared with channels and models).
  `LLM_PLAIN_KEYS=1` pushes the real key instead of a placeholder, as it does for model keys.
- Agent box: `rust/bins/vm-agent/src/platform/search.rs`, `routes/search.ts`. `POST /search/apply` is
  firewall-signed with its own `purpose: "search"` — a token minted to set a model cannot set the
  search provider — and writes `plugins.entries.<id>.config.webSearch.{apiKey,baseUrl,…}` plus
  `tools.web.search.provider` in one `config.patch`. On an unset it puts the provider back to the
  one named in the body (`parallel-free`), and if this box cannot serve that it unsets the provider
  rather than failing the whole write. `GET /search/status` is a read.
- Which plugins are on: `SEARCH_PLUGINS` in `search.ts`. Every apply, and `heal()` once per
  vm-agent start, writes `plugins.entries.<id>.enabled = false` (and `config: null`) for `tavily`
  and `brave` when they are not the provider in use and hold no key somebody put there by hand.
  Removing the entry is not enough: OpenClaw 2026.9.7 loads an installed plugin that has no entry,
  and warns on a disabled entry that still has a config. `parallel` is never switched off, only back
  on when the provider is `parallel` or `parallel-free`: `openclaw config validate` accepts
  `parallel-free` with the plugin disabled, so nothing would catch a box left without search.
  `duckduckgo` is not managed. A change of `enabled` restarts OpenClaw once; the heal skips that
  while a meeting, a phone call or an Update is running and looks again five minutes later.
- Provisioning: `openclaw_search_plugins` in `roles/controlclaw/defaults/main.yml`
  (`controlclaw-ansible`) is the single pinned list, installed by `tasks/openclaw-search.yml`. The
  control plane sends only the plugin id and package name, so a version bump is an Ansible change
  alone. That same task is what will not overwrite a provider the firewall has set.
- Local development: `scripts/dev-fake-mitm-box.ts` simulates the `search.*` commands and prints
  the codes; `/demo/web-search` shows every state.
