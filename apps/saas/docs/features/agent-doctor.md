# Agent Doctor

Doctor repairs an agent that stopped answering. Open the agent page and choose the **Doctor** tab.
Choose Claude Code, Codex or Pi, and select a provider credential or your included AI tokens.
After confirming access, choose **Open chat** and describe the problem on your firewall.
The old Doctor page redirects to the agent page's `#doctor` tab. Doctor runs on your organization's firewall and connects to the agent over its private
network. OpenClaw and the agent's management service can both be stopped. The tab offers Doctor
when the agent reports it, or when the firewall reports that the agent's Doctor access is
installed, so an agent whose management service died still gets it.

**Doctor on your firewall** opens Doctor's own page on your firewall instead, with this agent
already selected. Choose the coding agent, credential and model, describe the problem and enter the
code there. The description never passes through ControlClaw; the console only learns that a repair
is running. It works even when the agent's management service is down. When a repair exists, the
same entry has **Open the repair chat on your firewall**.

## Where to find it

Doctor's pages are served by your **firewall**, not by the agent:

- `https://<firewall>/__cc/doctor/start/` starts a repair;
- `https://<firewall>/__cc/doctor/chat/` is the repair chat and transcript.

They only open through a one-time link the console signs, in a browser your firewall has already
enrolled. The ways in:

- **The agent's Doctor tab** in the console: **Doctor on your firewall**, then **Open**.
- **The agent's own pages** (`https://<agent>.ccl.bot/__cc/...`, Files, Logs and the rest): the
  **Doctor** entry in the sidebar. Typing `https://<agent>.ccl.bot/__cc/doctor/...` on the agent
  goes to the same place instead of an error.
- **The firewall's own pages** (Logs, Website logins): **Doctor** in the sidebar.
- **The firewall's Doctor page address**, typed or bookmarked without access: it sends you through
  the console and back.

All of these go through the console address `/dashboard/doctor/firewall?vm=<agent id>`, because only
the console can sign the firewall's link. For an owner or admin it goes straight on to the firewall's
Doctor page with that agent selected. Otherwise (a member, a firewall that is not answering or needs
an update, no provider credential, or not signed in to that organization) it lands on the Doctor tab
with the entry highlighted, and pressing **Open** there says why.

The agent-box sidebar entry, its redirect and the firewall's Logs button are in the vm-agent and
mitm-agent: they reach existing boxes only after those bundles are restaged and the boxes updated.

Above Doctor, the same tab shows a health check: what works, what doesn't, and a fix for each
problem, with a **Check** button for the longer tests. See [health-check.md](health-check.md).

Doctor access must have been installed before the agent broke. Update existing agents while they
still work. If the page says the agent is too old, use Shell access instead. The firewall itself
must be running for an agent repair. To repair the firewall, see the next section.

## Starting from a finding

An AI Log Review finding's page has **Ask Doctor** (see
[ai-firewall-review.md](ai-firewall-review.md#a-findings-page)). It opens one dialog:

- **What should Doctor find out?** Optional, at most 1,000 characters. Without a question, Doctor
  starts from the finding as before. With one, your firewall adds it to Doctor's first message after
  its own instructions, as your request; Doctor still asks before changing anything. The firewall
  cleans it once (one line, hidden characters out, normalised as the code message normalises text) and
  uses that same text in both places: the code message shows the whole question, never cut, and Doctor
  gets exactly what it shows, so nothing can be hidden after what you read. A code message that could
  not show all of it (a question of nearly 1,000 `&` or `<`, which Telegram counts several times) is
  not sent, and Doctor does not start. An agent asking for Doctor on its own finding (the agents' MCP)
  is not offered the question or the notes' fingerprint, and a request never carries them.
- **It starts with this finding and the investigation's notes** (their length and fingerprint, the
  same the code message names).
- **Runs with**: the coding agent, the key and the model Doctor picked (see [Which one it picks
  first](#which-one-it-picks-first)). **Change** shows the three pickers, with the same rules as the
  Doctor tab.
- **Send the code**: your firewall sends the code (if it has not sent one after two minutes, the
  dialog gives up, cancels the request and lets you send again; you can close it while it waits); enter it in the next step, which shows the firewall's
  own summary. Once Doctor runs, the firewall's Doctor chat opens in the same tab, signed in with the
  one-time link the console signs. It opens in the same tab because it can take a minute after your
  click, and browsers block a new tab opened that late; the chat has **Back to console**.

Closing the code step cancels the request only while it still waits for the code. Once the code was
accepted Doctor runs, even if the chat could not be opened from the dialog; the finding then offers
**Open Doctor**. While that session waits for its code, the finding shows **Enter the code** (the dialog opens at the
code step, so a closed tab loses nothing) and **Cancel it**. While it runs, **Open Doctor** opens its chat
in a new tab. The code's dialog names the notes' size and fingerprint; if a follow-up changes the notes
before you send, the start is refused and the dialog shows the new ones, so the code message never names
other notes than the dialog did. A request whose code expired (or that never got one within three
minutes) shows as over, not as **Enter the code**. MCP callers read the size and fingerprint with
`ai_finding_doctor_preview` and pass it to `ai_finding_doctor` as `notesFingerprint`. Old links to the Doctor tab with `?finding=<id>` go to the finding's page with the dialog
open.

The question needs the firewall update that has it (`doctor_finding_question`): on an older firewall the
field is greyed out and Doctor starts without it.

## Run OpenClaw doctor

**Run OpenClaw doctor**, on the Doctor tab under the health check, runs OpenClaw's own repair on the
agent: it stops OpenClaw, runs `openclaw doctor --fix --non-interactive`, and starts OpenClaw again.
It is the step an Update runs after a new OpenClaw (the session-store migration of T-107 is one), on
demand. No AI is involved and no credential is used.

- On OpenClaw 2026.9 doctor ends by trying to restart the gateway itself, which it cannot do for a
  system service, and exits 1 ("gateway-restoration failed … system-scope unit"), on a healthy agent
  too. The card says OpenClaw was started again, that this error is expected, and to read the output
  for anything else; the run's result stays doctor's own. Reading the output for "real" failures was
  tried and dropped: a config doctor repaired is reported with the word "invalid". The role runs the
  same command after an upgrade, so its warning there most likely fires every time too (not checked
  on a box).
- It takes about a minute, at most 15. The agent answers nobody meanwhile, and leaves a meeting or a
  call it is in. Its card says "Running OpenClaw doctor".
- The card shows the result (finished and started again, a problem doctor could not fix, or OpenClaw
  not starting again) and the end of what doctor printed. The agent masks its secrets in the output
  as the Logs page does, before it leaves the agent. ControlClaw passes it to your browser and keeps
  none of it.
- Owners and admins run it. Every member reads the last result.
- It needs no confirmation code. It is Restart with OpenClaw's safe migrations in between, and
  Restart needs none: a compromised control plane gains nothing from it. The agent's own user could
  run the same command.
- It is refused while OpenClaw is stopped on purpose (a person's Stop, the emergency stop): it would
  start OpenClaw again. Start it first.
- While it runs, Start, Stop and Restart are refused ("OpenClaw doctor is running"): the agent does
  them one at a time and doctor holds its turn. An emergency stop engaged meanwhile cuts the agent off
  at the firewall at once, as always; the agent stops OpenClaw when doctor ends.
- It needs an agent update with the Rust release that has it: an older agent says its software is
  too old.
- MCP: `agents_openclaw_doctor` starts it and `agents_openclaw_doctor_status` reads the last run, on
  WebMCP and the public MCP. On the agents' own MCP an agent may run it on itself at once (like its
  own Restart); on another agent it is a request a person approves.
- A standalone agent's vm-agent has the same route. The local panel has no button for it yet, as it
  has no Restart for agents.

How it works: the console calls the agent's vm-agent (`POST /openclaw/doctor`, then
`GET /openclaw/doctor` while it runs; `rust/bins/vm-agent/src/platform/openclaw_doctor.rs`). The
vm-agent stops OpenClaw the way it stops it for credential writes, marked as its own stop so its
watchdog leaves it alone, runs doctor with the firewall's CA (`NODE_EXTRA_CA_CERTS`: doctor checks the
plugins against npm), and starts it again. The last run is kept on the agent in
`/opt/controlclaw/state/openclaw-doctor.json`.

## The firewall's Doctor page

`/__cc/doctor/start/` is one card, in the firewall's own frame:

- **What needs repairing?** This firewall (when Firewall Doctor is installed) and each agent. An
  agent without Doctor access is listed greyed out. Opened from an agent's Doctor tab, that agent is
  picked.
- **What's wrong?** A few common problems to start from, and a box for what happened. It stays on
  the firewall. Don't paste passwords.
- **Runs with** names the coding agent, the credential and the model, and what it costs. It starts
  in the console's order: a subscription (ChatGPT, through Codex), then an API key, then the included
  AI, with Claude Code when that credential runs it. **Change** opens the three lists.
- What Doctor may do (root on the agent for up to 2 hours, or only the firewall's repair commands)
  and that the chat stays on the firewall, encrypted, for 7 days.
- **Send the code** sends the confirmation code and opens the box to type it, or the recovery key
  when no agent can send one.

With no agent that has Doctor access and no Firewall Doctor, the page says to update a working agent
and to use Shell access for one that broke before. The demo at `/demo/doctor-start` has every state
(`?s=start`, `firewall`, `recovery`, `included`, `no-agent`, `none`, `no-ai`, `loading`, `error`).

## The chat page

`/__cc/doctor/chat/` is the chat with one session, in the firewall's own frame:

- **The head**: "Doctor on <agent>", a status (Working, Waiting for you, Ended, Failed), and while the
  session runs, the coding agent, the model and the time left (the credential's name is not kept on
  the firewall, so it is not shown); once the session ended, how long the chat is kept.
  **Stop** ends the session; the **…** menu has **Delete the chat**, which asks first.
- A line above the chat says where a session came from: a failed template step ("Repairing step X of
  the template Y") or Save as template. The first message of such a session is the one the firewall
  wrote, labelled "From the template …" or "From Save as template"; long messages are cut to a few
  lines with **Show all**.
- **Doctor's answers** are Markdown, drawn by the page itself: paragraphs, headings, lists, code,
  bold and italic, and links (only `http`, `https` and `mailto`, opened in a new tab). When a link's
  text is not its address, the site follows it in grey, "Re-authorize Google (accounts.google.com)",
  and the full address shows on hover: Doctor chooses the text, and what it read on a broken agent can
  steer it. Nothing in a transcript is ever put on the page as HTML.
- **Tool calls** are one grey line each: the command, or "Read / Edited / Wrote <file>", and how many
  lines came back (or `+N −N` for an edit). Pressing the line opens the output or the change. Three or
  more calls in a row fold into one "N steps" line.
- **Outcome cards**: a template repair ends with **Proposed update** (the files it changed, `+N −N`
  each, a warning when it changed another step's files, **Send to ControlClaw**, **Read the changes
  again**); a capture ends with **Draft template** (whether each step held, the files, **Send the draft
  to ControlClaw**, **Read the draft again**).
- **The box at the bottom**: a message written while Doctor works waits on the page and goes when
  Doctor is done (**Edit** takes it back). If the session ends, fails or runs out of time first, the
  message is not sent: the page keeps it under "Not sent", with **Copy**. Ctrl+Enter (⌘+Enter) sends.
- When the connection to the firewall drops, a line says so with **Reconnect**. Doctor keeps working
  meanwhile.

Members see the chat; only owners and admins see Stop, the box and the … menu. The demo at
`/demo/fw-pages/doctor-chat` has every state (`?state=waiting`, `working`, `finding`, `proposed`,
`draft`, `ended`, `lost`, `delete`).

## Repairing the firewall

The **Doctor** row on the Firewall page repairs the firewall itself. It sits folded just above
**Support access**, with its state on the row (available, needs a firewall update, firewall
offline, waiting for your code, repair running). It opens by itself when the page is opened at
`#doctor` and while a repair is waiting for its code or running. The coding agent runs on the
firewall and can only use a fixed set of repair commands:
- read each service's logs and the last update run;
- check the Caddy and DNS configuration;
- restart the proxy, DNS, Caddy, Tang, disk encryption, Team chat or the clock service;
- free disk space;
- mount the encrypted state;
- run the firewall update again.

It cannot open a shell, edit files or read the firewall's keys. A broken configuration is repaired
by running the update again, once per session: it installs the current release and writes every
configuration fresh. When that update changes the
firewall software, it restarts it, which ends the repair session.

Pick a problem from the list when the firewall's own pages do not load. Doctor starts on it as soon
as you confirm, so the chat is not needed to begin. Otherwise describe the problem in the chat as
for an agent, or use **Doctor on your firewall**.

Confirmation works as for an agent: a code over an approved channel, or the recovery key when no
channel can deliver one, including when the organization has no agents.

Doctor needs the firewall's software running and its internet connection. When neither answers,
the section says so: try **Hard reboot** first (the arrow next to Restart), then rebuild the
firewall and restore it from your backup.

## Confirming a repair

Each new session requires a six-digit code. Your firewall asks the broken agent or another agent
in your organization to send it over an approved channel. Read the repair summary before entering
the code. A wrong code uses an attempt; an expired code requires a new session.

If the agent's management service is not responding and no channel could deliver the code, your
firewall seals the confirmation to your organization's recovery key, however many agents the
organization has. Another agent's channel is still tried first. The dialog lets you open it locally in
your browser or with the recovery CLI. The key itself is never sent to ControlClaw. There is no
first-use bypass. Without an approved sender and a usable confirmation route, Doctor refuses the
session.

The Rust build of the firewall (being rolled out) does not have the recovery-key confirmation yet.
On a firewall that runs it, a Doctor session needs a code over an approved channel: with no channel
that can deliver one, the session is refused.

Owners and admins can start, confirm, message and stop Doctor. Members can read the transcript through an enrolled browser.
Follow-up messages within a confirmed session need no new code. **Stop** asks the firewall to end
it. If the firewall cannot be reached, the session still ends under its own idle timeout and
maximum two-hour window.

## What Doctor can access

Doctor can read and change every file on the selected agent and run commands as root. That includes
configuration, logs and any credentials or personal data stored on the agent. The coding agent is
instructed to explain edits and restarts before doing them. Confirm access only when you are ready
for it to make repairs.

Your provider receives the prompts and command output the coding agent uses. Your firewall stores
the transcript in an encrypted file and removes exact matches for secrets it holds, including provider
and channel keys, before displaying it. Redaction cannot recognize every secret in an arbitrary file. Avoid pasting
secrets into the problem description or follow-up messages. Long tool output is truncated.

Problem descriptions, follow-ups, messages, tool calls and output travel directly between your enrolled
browser and the firewall. They never go through SaaS RPC, Activity, WebMCP or the command queue.
The console keeps session metadata and the firewall-written consent summary. The metadata says
what the session is for (its kind: a repair of an agent, of the firewall, or of one failed step of
an agent's template, a capture session that writes a template of an agent, described in
[agent-templates.md](agent-templates.md#letting-an-ai-write-the-rest-of-a-template), or a look into an
AI Log Review finding, started with **Ask Doctor** on the finding's page and described in
[ai-firewall-review.md](ai-firewall-review.md#the-investigation-as-a-chat)); the firewall keeps the same word in the transcript's record. A repair of a
template step is started from the agent's Template card and is described in
[agent-templates.md](agent-templates.md#repairing-a-failed-step-with-doctor): it is an agent repair
with a first message the firewall writes, one hour instead of two, and a **Proposed update** panel
on the chat page when it ends. The files in that panel go to ControlClaw only when someone presses
**Send to ControlClaw**. An open browser intent
alone cannot read chat: the firewall checks the existing enrollment, consumes the intent once and
issues a session-bound cookie. Every request and stream rechecks enrollment. Members can read;
owners and admins can send messages, stop the session and delete the transcript.

Transcripts expire seven days after creation. **Delete the chat** (the … menu on the firewall chat page) stops
the repair and removes its stored chat. Stopping alone keeps the transcript until expiry. Ended
sessions remain readable during retention, including after a firewall restart. A restart ends any
running repair; it does not resume root access. The store keeps at most 2,000 completed events and
8 MiB of event data per session, dropping the oldest events first. Transcripts are excluded from
firewall backups. CLI working files are removed when the repair stops.

Chat and terminal require an already enrolled browser. To enroll a new browser, open a working
agent first. An unavailable firewall or an expired/deleted transcript cannot be read from the console.

The advanced **Open terminal** button opens the same repair session in an enrolled browser. It
pauses the headless turn and resumes the coding agent interactively. Closing the tab leaves the
session active; return to the firewall chat page to continue, or press Stop to end it.
Terminal output goes directly to your browser and does not pass through transcript redaction.

## Costs and credentials

### Which one it picks first

Every Doctor form starts on the best credential your organization has, in this order: a ChatGPT
subscription (already paid for), then an Anthropic or OpenAI API key, then your own AI Gateway key,
then the included AI tokens (they count against your plan). An AI Gateway key is offered (and picked)
only when the firewall says its Doctor takes one (`doctor_gateway_key`): firewalls before that release
refused every session with a gateway key, so on them it is left out of the pickers, the default pick,
MCP and the template check, and naming it is refused with "Update your firewall first". It picks the coding agent made for that
credential (Codex for ChatGPT and OpenAI, Claude Code for the rest) and that credential's first model.
The Doctor tab, Ask Doctor on a finding, the firewall's own start page and the MCP tools (`doctor_start`
and `ai_finding_doctor` when they leave the choice out) all pick the same way. An agent's request for
Doctor (`request_ai_finding_doctor`) is resolved when it is filed: the card names the coding agent, key
and model, and approving it starts exactly those. Choosing another coding
agent picks the best credential it can run. Before this, every form started on Claude Code and its
first credential, which was often the included tokens even with a ChatGPT subscription connected.

Doctor uses your organization's existing provider credentials. Anthropic and OpenAI API keys are
billed by their provider. AI Gateway keys use your gateway account. Included AI tokens count
against your plan allowance. An existing ChatGPT sign-in uses your subscription and its limits.
Doctor keeps these credentials on the firewall; it does not copy them to the agent being repaired.

Claude Code supports Anthropic and gateway credentials. Codex supports OpenAI API keys, gateway
credentials and an existing ChatGPT subscription. Pi supports both API providers, gateway
credentials and an existing ChatGPT subscription.

For an Anthropic key, an OpenAI key or a ChatGPT subscription, the Model list is the one the agent
Model tab shows (see [Which models are offered](llm-providers.md#which-models-are-offered)): read
from the agent being repaired, or from another running agent when that one does not answer, and the
console's hand-kept list when no agent answers, as for the Firewall Doctor in an organization with
no running agent. The page shows the hand-kept list first and swaps in the agent's list when it
arrives. It starts on GPT-6.1 Sol for OpenAI and ChatGPT and on Claude Opus 5.5 for Anthropic. A
model outside the list is refused, by the console and by the firewall's own start page. An AI
Gateway key offers the included models as a starting point and accepts any gateway model whose
vendor matches the coding agent.

For included tokens, Claude Code offers Claude Sonnet 5 and Claude Haiku 4.5. Codex offers
GPT-5.4 mini. Pi offers every model in the included catalog, including Kimi K2.6. These choices come
from the same included-model list as agent setup. The firewall checks every included-model request,
including model changes made from the terminal, and refuses models outside that list.

## When to use Shell access

Use Shell access when a human needs to investigate, when Doctor access was never installed, or
when an automated repair cannot fix the problem. Shell access is a separate, time-limited support
grant with its own confirmation. Doctor is useful for startup errors, broken OpenClaw
configuration and a stopped management service; it cannot repair a server that is powered off,
a failed disk or a firewall that is unavailable.
