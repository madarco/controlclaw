# Apify: let your agents read the web

Some pages will not be read by a plain HTTP request. They are built in the browser, or they sit
behind a cookie wall, or they answer a script with a 403. And some jobs are not one page at all —
"read the whole of this documentation site" is a crawl.

[Apify](https://apify.com) is a platform for exactly that: ready-made scrapers, called **actors**,
that you start with a JSON input and that hand back their results in a dataset. ControlClaw
connects it like any other app, so your agents can run those actors without ever holding your
Apify token.

## Connecting it

On **Integrations** → **Connect an app**, search for Apify. It asks for one thing, an API token,
and the dialog walks you through making one.

Make a **scoped** token. In the Apify console, on Settings → API & Integrations, the "Limit token
permissions" switch turns the token from "everything in this account" into a list of things you
ticked. For agents, two are enough:

- permission to **run actors**, and
- **read** access to the storage of the runs the token starts, which is where the results land.

Apify does not let a scoped token create or change an actor at all. That is worth more than it
sounds: an agent holding this token can run the scrapers that already exist, and cannot write a
new one.

The token itself goes to your organisation's firewall, is checked against Apify before anything is
saved, and stays there. Hand the connection to an agent on its Integrations page.

## What the agent does with it

Every box ships with a **skill** — a short set of instructions OpenClaw loads on its own — that
tells the agent when Apify is the right tool and how to drive it. There is nothing to turn on and
nothing to configure. It is on every box whether or not you connected Apify; the first thing it
tells the agent to do is check whether this agent has an Apify connection, and to say so and stop
if it has not, rather than go looking for a token.

It covers two actors, which between them are most of what people ask for:

| Ask | Actor | What it does |
| --- | --- | --- |
| "Read this page", "search for X and read the top results" | `apify/rag-web-browser` | Runs the search, scrapes the pages it finds, returns Markdown. |
| "Read this whole site", "take everything under /docs" | `apify/website-content-crawler` | Crawls from the URLs you give it and returns a page per item. |

The agent starts a run, waits for it, reads the dataset, and answers with the URLs it used. The
skill also holds the two limits that matter: it always caps a crawl's page count (Apify's own
default is effectively unlimited, and a crawl spends your credits), and it asks for a small number
of results first.

If a page comes back empty, the agent has one thing to change and the skill tells it to: the
`rag-web-browser` default is a plain HTTP fetch, and a page that builds itself in JavaScript needs
the browser tool instead.

## Where the calls go

The agent never makes the Apify call. It asks its firewall over the app connector, the firewall
adds your token, and the call leaves from there. Two things follow.

**Your token is never on the agent's box.** Not in a config file, not in an environment variable,
not in a file the agent could read. A compromised box holds permission to run actors, and you take
that permission back from the console whether or not the box is reachable.

**Every run is on the record.** Activity → Apps has one row per call: which agent, which action
(`apify.run_actor`, `apify.get_run`, `apify.get_dataset_items`), how long it took, whether it
worked. Never the URL scraped and never the content — those are the agent's business, and its own
log and files are where they show up.

Apify's side of the record is in your own Apify console, under the same token: the runs, what they
cost, and the datasets they produced.

## Why not Apify's MCP server

Apify publishes a hosted MCP server at `mcp.apify.com`, and pointing the agent straight at it is
the obvious alternative. We did not, for reasons that are about where the token ends up.

OpenClaw's remote-MCP configuration has no field for a header, so an API token cannot travel in
it; the other way in is an OAuth sign-in performed *on the box*, which puts an Apify credential on
the box and leaves nothing for the console to revoke. It would also be a second credential store
in a product whose whole point is that there is one — no Activity rows, no per-agent grant, no
"take it away" button. The connector already runs actors, polls runs and reads datasets, which is
the entire job. So the connector it is.

## When it does not work

- **The agent says it has no Apify connection.** It was connected for the organisation but not
  given to this agent: its Integrations page has the button.
- **"Insufficient permissions" when a run starts.** The scoped token cannot run that actor. Widen
  it in the Apify console.
- **A run succeeds and the results come back empty or refused.** The scoped token has no access to
  the default storage of the runs it starts. Same place, one switch.
- **It worked and then stopped.** Actor runs spend Apify platform credits; the account's plan ran
  out.

## For developers

- The connector is OpenConnector's `apify` service, API-key auth, five actions:
  `apify.run_actor`, `apify.get_run`, `apify.get_dataset_items`, `apify.get_actor`,
  `apify.get_current_user`. Nothing about Apify is special-cased anywhere in the control plane —
  it is a catalog provider like the other 1,541. See
  [`integrations.md`](integrations.md) for the machinery.
- The setup guide is `apify` in `app/(integrations)/lib/connector-guides.ts`, and the matching
  upstream proposal is in [`docs/upstream/open-connector-client-setup.md`](../../../../docs/upstream/open-connector-client-setup.md).
- The skill is `roles/controlclaw/files/openclaw-skills/apify-scraping/SKILL.md` in
  `controlclaw-ansible`, installed into `~/.openclaw/skills/` by `tasks/openclaw.yml`. That is
  OpenClaw's *managed* skill tier: it survives `npm install -g openclaw@latest`, which the bundled
  tier inside the package does not, and it wins a name collision against a bundled skill. The
  gateway caches its skill set per process, so the task restarts it when a SKILL.md changes. Like
  everything in that repo it reaches boxes only once it is pushed to **both** ansible remotes
  (`origin` and `prod`), and a box picks it up on its next re-provision.
- Actor input defaults worth knowing, read from the actors' own build schemas rather than their
  READMEs: `rag-web-browser` defaults to `maxResults: 3`, `outputFormats: ["markdown"]` and
  `scrapingTool: "raw-http"`; `website-content-crawler` defaults to `crawlerType:
  "playwright:firefox"`, `saveMarkdown: true` and **`maxCrawlPages: 9999999`**. The last one is
  why the skill insists on a page budget.
