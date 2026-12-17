# Agent memory

Your agent keeps notes for itself. Tell it something once — how you like reports laid out, which
server is the staging one, that the Tuesday call moved — and it can bring that back weeks later
without you repeating it.

The notes are plain Markdown files in the agent's own home directory, so nothing is hidden from
you. Open **Agents → your agent → [Files](files.md)** to read them, edit them, or delete the ones
you would rather it forgot.

## What it writes, and where

Everything lives in the agent's workspace (`.openclaw/workspace`, which is where the Files page
opens):

| File | What is in it |
| --- | --- |
| `MEMORY.md` | The durable list: facts and decisions worth keeping. Short on purpose. |
| `USER.md` | Who you are — your preferences, how you like to be written to. |
| `memory/YYYY-MM-DD.md` | The working notes, one file a day. Most of what it writes lands here. |
| `DREAMS.md` | A diary of its own tidying-up, when that is switched on (see below). |

The agent writes these itself, as it goes and before a long conversation gets summarized. You can
edit any of them by hand; the next search picks up what you changed.

## How it finds things again

Two ways, and it uses both at once:

- **By keyword.** Always on, always free, needs nothing set up. It matches the words you used.
- **By meaning.** "The thing we decided about billing" finds a note that says "switched the
  invoices to monthly", with no word in common. This needs an embedding model, which costs money,
  so it is only on when something is paying for it.

**Your plan's [included AI tokens](included-ai-tokens.md) pay for it, for every agent.** It does
not matter which model the agent answers with: ChatGPT, Claude, Gemini, OpenRouter, the included
tokens themselves, or no model at all. Searching costs a rounding error against a month's
allowance, so there is nothing to weigh up.

Most organisations have the tokens already — they arrive by themselves when your firewall comes up
— and then this is simply on. If you set up your own provider key before ControlClaw ever offered
them, you have a **Turn on included tokens** button on **Settings → Model providers** instead, and
pressing it gives every one of your agents search by meaning within the hour without changing what
any of them answers with. Each agent's **Model** page says so while it is off, and links you there.

An agent on your own **OpenAI key** is the one case we leave alone. It already searches by meaning,
billed to your OpenAI account, because OpenClaw reaches for OpenAI embeddings by itself when it has
a key for them — and putting ours on top would rebuild the index for the same result.

The agent's **Model** page says which it is using, under the line about its model: paid by your
included AI tokens, billed to your own OpenAI key, or off.

It works because the two are separate things. OpenClaw keeps a credential for embeddings of its own,
apart from the one the agent answers with, so the searching can run on your allowance while the
answering runs on your ChatGPT subscription. Nothing about the agent changes: same model, same model
list, same bill for the conversation.

### What it costs

Almost nothing. Reading the whole of an agent's memory to index it costs about **20 of your
included tokens per thousand words** — a busy agent's entire history is a rounding error against a
month's allowance, and each search afterwards costs less again. The models an agent *answers*
with cost between forty and two hundred times more per word.

## Nightly tidying ("dreaming")

OpenClaw can run a sweep once a night that reads the day's notes and promotes what looks durable
into `MEMORY.md`, keeping a short diary of what it did in `DREAMS.md`.

The sweep is not a search: it is several model calls every night, on the **model the agent answers
with**, so who pays for the answering decides whether it runs.

**On an agent answering on the included AI tokens it is off.** Measured: one of those calls costs
about **8,000 tokens**, so a nightly sweep runs to roughly **a fifth of a Starter plan's month**,
and more as the agent's notes grow. Nothing is lost: the agent still writes its daily notes and
still searches all of them. What is off is the part that rewrites `MEMORY.md` overnight by itself.

**On your own provider key or subscription it is on**, which is OpenClaw's own default — those
calls are billed to you, and the tidying is worth having. Giving that agent search by meaning on
the included tokens does not change this: the searching is ours to pay for, the sweep is not.

Either way the agent can be asked to tidy up directly, in a conversation.

## Turning it off

There is no switch in the console, on purpose: an agent that cannot keep notes is a worse agent,
and the files are yours to read and delete. To make it forget one thing, delete those lines from
`MEMORY.md` or from the daily file on the [Files](files.md) page.

To stop the searching altogether, set `memory.search.enabled: false` in the agent's own OpenClaw
config (`Files → .openclaw/openclaw.json`). It keeps writing its notes; it just stops indexing
them. Nothing in ControlClaw writes that setting, so it stays where you put it.

## Gotchas

- **Moving an agent between the included tokens and your own OpenAI key rebuilds the index once.**
  Both routes use the same embedding model, `text-embedding-3-small`, so the vectors themselves are
  identical — but OpenClaw ties a built index to the model *and* to which of its embedding backends
  made it, and those differ between the two routes. The rebuild happens by itself in the
  background, costs about what the first index cost (pennies), and search by keyword keeps working
  the whole time. Changing where the requests go is free: the address is not part of what OpenClaw
  compares.
- **Included tokens running out stops search by meaning, and nothing else.** An agent answering on
  your own key or subscription carries on answering exactly as before; it just goes back to
  matching your words. It comes back on the 1st with the allowance, within a minute or so.
- **An agent with no model at all** still writes notes, and still searches them by meaning.
- **A new agent has it from the start**, as long as the tokens are already on. It arrives with the
  agent's first model rather than being added afterwards.
- **Turning the tokens on reaches agents already running within the hour.** A sweep checks the
  fleet every hour and gives the setting to the boxes that should have it, twenty at a time. It
  asks nobody for anything: no confirmation code, no restart, and nothing about the model an agent
  answers with changes.
- **Cancelling your plan** takes search by meaning away with the allowance. Your own keys, and what
  your agents answer with, are untouched.
- **Deleting a memory file** removes it from search within a minute or so, not instantly.
