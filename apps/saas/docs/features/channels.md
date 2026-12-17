# Channels: Telegram, WhatsApp and Slack

An agent starts with web chat only. From the console you connect the messaging channels people will
use to talk to it: **Telegram**, **WhatsApp** and **Slack** (iMessage comes later, it needs a Mac
running BlueBubbles).

A channel is **connected once for the organization** and then **put on an agent**. The
**Channels** page in the sidebar (`/dashboard/inbound`) is where connections live; each agent's own
**Channels** page (`/dashboard/agents/<id>/channels`, the speech-bubble button on the agent card)
shows what that agent answers on and lets you enable one of the spare connections.

## Team chat, the automatic channel

When an owner or admin turns on [Team chat](team-chat.md), every agent joins it on its own. Each
agent's Channels page then shows a read-only row, **Team chat · automatic**, with that agent's
status (joining, connecting, connected, failed or removing). Nobody connects it and it has no token
to manage, so it does not appear on the organization's Channels page. It goes away when Team chat
is turned off.

## One agent at a time

A connection answers on **one agent**, and you can move it to another whenever you like. That is
not a product choice, it is what the protocols allow:

- Telegram takes a single `getUpdates` poller per bot token. A second one gets `409 Conflict`.
- Slack's Socket Mode hands each event to one of the app's open connections, unpredictably.
- A WhatsApp session is bound to one linked device.

Moving a connection takes it off the old agent **first**, then puts it on the new one, so the two
never poll at once. Approved senders belong to the connection and travel with it: the people who
could talk to the bot on the old agent talk to it on the new one, with nothing to re-approve.

**WhatsApp is the exception to a clean move.** Its session lives on the agent's box, so moving the
number to another agent means scanning the QR code again from your phone. The page says so before
you do it.

A connection that is on no agent waits in the organization. It keeps its token and its approved
senders, and nobody is answering on it.

## Where the tokens go

A bot token is typed in the console **once** and handed straight to your organisation's
**firewall** (the proxy box every secured agent sits behind). The firewall keeps it in an encrypted
file under its own key and pushes the channel configuration to the agent box, signed with the
firewall's key, which the agent box pinned when it was created. ControlClaw's database keeps only
the last four characters of the token, so you can tell which bot is connected.

Concretely, the token lives for a few seconds in an encrypted command queue while the firewall
picks it up (the firewall polls the control plane every 5 seconds; it has no open port), then only
on the firewall. A **compromised control plane cannot push a channel to your agents**: the agent box
accepts channel changes only with the firewall's signature.

A **Telegram** bot's token does not go to the agent box at all. The agent gets a stand-in shaped like
a token (the bot's id, then `:__cc_telegram_bot_…`), and the firewall puts the real token in only on
requests to `api.telegram.org`. A compromised agent has nothing it can use elsewhere. The connection
shows **proxy-held** (after a change made from the console). A **Slack** app's tokens still go to the
agent box. This needs a firewall from the release after 1.5.0.

An agent that had Telegram before this was turned on keeps working on the real token until the
firewall's next minute check, which gives it the stand-in. The agent box then replaces the token in
OpenClaw's own config backups (`openclaw.json.bak*`, `.last-good`) with the stand-in too. Such an
agent did see the real token, and the token still works: to make sure a compromised agent cannot use
it, revoke it in @BotFather (`/revoke`) and put the new one in with **Replace token**.

WhatsApp has no token. The agent box links to the number as a companion device by QR code, and the
session stays on the agent box. The QR code is shown only on a page of the agent itself, which opens
through your firewall like the agent does, so ControlClaw never sees it.

## Who can talk to it

Every channel starts in **pairing** mode: the first time someone messages the bot, OpenClaw answers
with a pairing code and does nothing else. The person shows up under **Who can talk to it**
on the agent's page (and on the connection's card on the Channels page), with their code; you click
**Approve** and the agent starts answering them. Nobody else gets through. (With WhatsApp on your
own number, only you are allowed, from the chat with yourself.)

Approvals are per connection, so they survive a move.

### Names

A request shows the person's name next to their id, as the channel gives it:

- **Telegram**: first and last name and username, e.g. "Ada Lovelace (@ada)". A person with no
  username shows as "Ada Lovelace", one with only a username as "@ada".
- **Slack**: the person's Slack name.
- **WhatsApp**: the name the person set in WhatsApp.

When the channel gives no name, the id is all there is. The agent builds the name, so it reaches
existing agents with a release of the agent software. Until an agent has it, a Telegram request
shows only the username (without the @), or only the number when the person has no username.

The name is only on the request, and the request goes away once it is approved. So the name you
see when you press **Approve** is the one kept: the console sends it with the approval and the
firewall stores it in its list of approved people, for as long as that person stays approved. The
console keeps no copy of its own. Someone approved without a name (before this change, or by the
agent itself in the chat) keeps showing their id.

### Approved people

Under the waiting requests, the agent's Channels page lists the people approved on its channels.
The list is the firewall's, the same one the Firewall page shows under **Confirmation codes**
("Who gets confirmation codes"), and it arrives with the firewall's heartbeat, so a new approval
shows up within a few seconds. The console does not read it from the agent or from OpenClaw.

People marked **Allowed by the agent** were approved by the agent itself, when someone pasted their
pairing code into the chat. They can talk to the agent but get no confirmation codes; you add them
on the Firewall page (see "Allowed by the agent, not confirmed by you" below). On a firewall too old
to report its list, the page says where approved people are listed instead.

### Approving yourself in the connect dialog

When you connect a new Telegram bot, Slack app or WhatsApp number and put it on an agent, the dialog
does not close. On the Channels page, the dialog's **Enable it on** starts on your agent when the
organization has only one, so a new channel goes on it and pairing follows. With several agents it
starts on "Not yet: keep it in the organization", and you pick one. A channel kept in the
organization skips pairing until you put it on an agent. After that, the dialog moves on to two steps:

1. **Message the bot** (or the app, or the number). The dialog shows where: a link to
   `t.me/<bot>` for Telegram, a link that opens a direct message with the app in Slack, and the
   linked number for WhatsApp (with a `wa.me` link). Send it any message.
2. **Approve your request.** The page asks the agent every few seconds who is waiting. When your
   message arrives, you show up with your name and pairing code and an **Approve** button. Anyone
   who messages the bot shows up here too, so check that it is you.

When the approval lands, the dialog closes and a green line at the top of the Channels page says you
are connected, and that other people are approved on that page when they message the agent.

Some things can happen on the way:

- **You close the dialog.** Nothing is lost: your request shows on the channel's card when you
  message the bot, with the same Approve button.
- **No message after 3 minutes.** The dialog says what to check (the right bot, the agent running;
  the agent can take a minute to restart after a new channel) and has a **Keep waiting** button.
- **The agent does not say who is waiting** (it does not answer, or it runs an older version that
  cannot list requests). After 45 seconds the dialog says so and that the request will show on the
  card. It keeps asking, so a request that arrives later still shows in the dialog.
- **The approval needs a code.** The first approval in an organization applies at once (see below).
  If somebody already gets codes, the code dialog opens over the pairing step. Cancel the code and
  the pairing step comes back; confirm it and the dialog closes with the green line.

The bot's name and link come from Telegram and Slack themselves: when you press **Connect**, the
browser asks Telegram (`getMe`) or Slack (`auth.test`) about the token, straight from your browser.
A token they refuse stops there with an error, before it goes to the firewall. If they cannot be
reached, the connection goes ahead and the dialog tells you to open the bot you just made, without a link. When you leave the
name empty, the connection is named after the bot (`@username`) or the Slack workspace.

WhatsApp on **your own number** has no pairing step (only you are allowed, from the chat with
yourself), so that dialog closes when the number is linked, as before. Moving a connection to
another agent or linking WhatsApp again skips the step too: the people approved on it stay approved.

Every step is on `/demo/channel-pairing`.

## Confirmation codes

The first changes of an organization apply at once: nobody can be asked yet. That includes the first
approval, which is how the first person can get codes at all: the firewall applies it on first use
(trust on first use) because there is nobody to send a code to. From the moment one
person is approved on a connection that is on an agent, **every later change needs a code**:

1. You start the change in the console (replace a token, approve another person, move a connection
   to another agent, disable one, remove one, link WhatsApp).
2. The firewall writes a one-line summary of the change and a 6-digit code, and has the **agent
   send both** to the first approved person over their channel. On Telegram the firewall sends the
   message itself, with buttons (see "Approving with a button" below).
3. You read the message. It says exactly what is being confirmed — "Move Telegram @marco_example_bot to Ops
   Runner", say. If it does not match what you asked for, do not enter the code.
4. You type the code in the console, or on Telegram tap the number the console shows. The firewall
   checks it and applies the change.

Codes expire after 10 minutes and allow 5 tries. **One change at a time for the whole organization**
(a connection is org-level, so a change on one agent and a change on another are the same queue);
both pages show the one in flight and let you cancel it. Because the summary comes from the firewall
and the code travels through the connection's own channel, someone who took over ControlClaw could
propose a change but could neither confirm it nor disguise it.

The dialog you typed the token into closes as soon as the code dialog opens, and closes on its own
when the change lands. While a change is waiting for its code, the only thing that cancels it is the
**Cancel change** button in front of you.

After you press **Confirm** the code dialog is busy: the code and the buttons are locked, and the
button reads "Confirming…" while the firewall checks the code, then "Applying…" while the page
catches up. It closes only when the change is on the page. A wrong code keeps it open with the error
and lets you type again; a change that failed or expired keeps it open with the reason and a
**Close** button. A change that runs for minutes (a firewall or agent update, Update everything)
closes it once the firewall has taken the code, and the page shows the progress from there. Every
code dialog in the console works this way; the states are on `/demo/code-dialog`.

The code needs the agent running: it is the agent's own channel that delivers it. A stopped agent
means "Could not reach you on any connected channel"; start it and try again.

### Approving with a button (Telegram)

When the code goes to someone on Telegram, your firewall sends the message itself, with the bot you
connected, and adds three number buttons and **Cancel**. The code dialog in the console shows a
two-digit number. Tap the button with that number and the dialog confirms the change by itself;
the message then says "Approved" and, once the change is through, "Confirmed".

- Only the number in the dialog works. If you tap another one, it counts as a wrong code and the
  buttons stop working for that change. The code in the message still works: type it in the
  dialog.
- **Cancel** in Telegram cancels the change, and the dialog closes.
- If you did not start a change, you have no number to match. Tap Cancel, or ignore the message.
- Keep the code dialog open: the console confirms the change after the tap. If you closed it, open
  the page again within the 10 minutes.
- Your agent is not handed this message, the code in it, or your tap: the firewall reads the tap
  on its way to the agent and takes it out. If you reply to the message, though, your reply carries
  its text to the agent, code included, as any reply does.
- If a tap does nothing (no "Approved", the number stays in the console), the firewall did not get
  it: the agent is stopped, or it is set up in a way the firewall cannot read taps from. Type the
  code from the message instead; it always works.
- WhatsApp and Slack still use the typed code. So do website logins, email rules, firewall
  secrets, guest Meet, and changes an app asked for over MCP.

If Telegram will not take the message from your firewall (for example you have never written to the
bot), the agent sends the plain code as before. Design and decisions:
[`docs/plans/channel-approval-buttons.md`](../../../../docs/plans/channel-approval-buttons.md).

## Who gets confirmation codes

The Firewall page has a card, **Who gets confirmation codes**, listing everyone your firewall will
send one to, and whose taps on a Telegram approval button it accepts: the channel, the connection they talk to (`@atlas_example_bot`), their name where your
assistant knows it, their id, the agent, and since when. If that list is empty, changes that
always need a code cannot be done at all (support access, for example), and the card says so. Most
other changes, firewall updates and automatic updates among them, apply without a code while the list
is empty: that is first use.

### Allowed by the agent, not confirmed by you

Under that list you may see a second one. These are people your assistant will already talk to but
whom nobody has confirmed as a code recipient.

That happens more easily than it sounds. Someone messages the bot, the bot replies with a pairing
code, and instead of approving them in the console they paste the code into the chat and ask the
assistant to approve it. The assistant can, and does — so they can now talk to the agent, while your
firewall has never heard of them. There is nothing left in the console to approve either: the
request is gone. Before this card, an organization in that state had no way back.

Each one has an **Add** button. Adding is a firewall change like any other: if somebody already gets
the codes, a code goes to them first; if nobody does, it applies at once, exactly as the first
approval of a new organization does.

**Your firewall does not take the agent's word for it.** The second list is a suggestion and nothing
more. An agent box is the part of your setup most exposed to the outside world, so if one were taken
over it could add a name to its own list — which is why that name cannot receive a confirmation code
until you say so. When you press Add, the firewall asks the agent again, right then, and refuses if
the person is no longer there.

### Taking somebody off

**Remove** stops the codes. It does not stop them talking to your assistant — that is the Channels
page — and it needs a code of its own while anyone else is still on the list. Removing the **last**
person puts the organization back to where a new one starts: the next change that would need a code
applies without one. The dialog says so before it asks.

## With no channel at all

The Channels page with nothing connected says why a channel is needed: the firewall sends security
codes through the channels, and a code is needed for secure changes to the firewall and agents, like
updates. With no channel, nobody gets a code. An agent's own Channels page says the same when no
agent of the organization is on a channel yet (`orgHasChannelOnAgent` on the agent's view).

## Setting up each channel

**Telegram.** In Telegram, open @BotFather, send `/newbot`, pick a name and a username ending in
`bot`, copy the token (`123456789:AAF…`) and paste it in the dialog. The dialog can put the bot on
an agent straight away, or you can leave it in the organization and enable it later. Then message
your bot: it answers with a pairing code and you approve yourself.

**Slack.** The dialog carries the whole recipe, including the app manifest with a copy button, so
nothing has to be clicked together by hand: at api.slack.com/apps choose **Create New App → From a
manifest** and paste it. That one paste sets Socket Mode, the bot scopes, the events and the App
Home tab. Then **Install to Workspace** and copy the **Bot User OAuth Token** (`xoxb-`), and under
**Basic Information → App-Level Tokens** generate a token with `connections:write` (`xapp-`). Paste
both, then DM the app in Slack and approve yourself.

Slack hands out four things that look like tokens and three of them are wrong, so the dialog reads
back whichever one arrived: a `xoxp-` user token means the scopes went under *User* Token Scopes
instead of *Bot* Token Scopes, and a `xoxe.` token means the app has **token rotation** on. Rotating
tokens expire every 12 hours and [Slack cannot turn rotation off again][rotation] — that app is a
dead end and a new one has to be created from the manifest.

[rotation]: https://docs.slack.dev/authentication/using-token-rotation

The manifest starts from OpenClaw's own "Minimal" Socket Mode manifest, which is what the
`@openclaw/slack` plugin expects, and adds the scopes an agent needs to work in channels rather
than only answer in them: join and create channels, invite people, set a topic, read and leave
emoji reactions — for public channels and for private ones the app has been added to. It still
leaves out files, pins, group DMs and the emoji/usergroup reads.

A workspace with a strict scope policy will look hardest at the channel management scopes
(`channels:manage`, `groups:write`), since they let the app create and archive channels. If an
admin will not approve them, drop those two lines from the manifest before pasting: the agent
still reads and answers, it just cannot create a channel.

**WhatsApp.** Pick the agent first: the session lives on its box. Then choose between a dedicated
number (a second phone or SIM, recommended: other people message it and you approve them) and your
own number (only you, from the chat with yourself). Click **Start linking**, then **Show the
code**: the QR code opens in a new tab on the agent itself, never on ControlClaw, because whoever
scans it gets your WhatsApp. On the phone: WhatsApp → Settings → Linked devices → Link a device,
and scan. The code refreshes on its own for about two minutes.

## The first Slack or WhatsApp connection takes a few minutes

Telegram is built into OpenClaw, but **Slack and WhatsApp are add-ons the agent fetches from npm the
first time you connect one**. The card reads *Setting up Slack on the agent…* while that happens; it
is a real download of about 20 MB plus its dependencies, so on a small agent it runs for a few
minutes rather than seconds. The agent restarts once at the end to pick the add-on up, which
interrupts anything it was doing, and then the channel connects normally. Every connection after the
first is instant.

WhatsApp shows the same wait *before* the QR code rather than after: the code is produced by the
add-on itself, so there is nothing to scan until it has arrived.

If the download fails, the card says why in place of the status — an agent whose egress rules deny
`registry.npmjs.org` and `*.npmjs.org` cannot fetch add-ons, which is the usual cause. Connect the
channel again once the rule is fixed.

An agent that was already using Slack or WhatsApp before this existed repairs itself: it fetches the
missing add-on the next time it starts, without anyone touching the console.

## A channel added while the agent is restarting

A new agent restarts once more, about half a minute, right after its first model arrives: the
memory search settings that come with the model need a restart before OpenClaw uses them. A
channel added during that restart used to fail on the first try. OpenClaw 2026.9.7 saves the change
and answers "a recovery restart is required", and 2026.9.6 dropped the connection. Now the agent
waits for the restart and reports the change applied: a saved change counts as done once OpenClaw
is back, and a change it never took is sent once more. Model, web search and app connection
changes go through the same path, so they ride out the restart the same way. Found on
2026-09-30; the evidence is in PR #211.

## When the agent is slow to switch a channel on

Turning a channel on is not a settings change the agent can make in passing: OpenClaw has to
restart to pick the new channel up, and on the smallest agent size that takes around half a
minute. Your firewall writes the change, waits, and quite often the agent is still working when
the wait runs out.

That is not a failure, and it is no longer reported as one. When the firewall stops hearing, it
asks the agent how the change ended, and settles it from the answer:

- **The agent applied it.** The connection goes active, as if nothing had happened.
- **The agent refused it** — a token the chat service rejected, say. The connection shows that
  reason.
- **The agent still has not said.** The change shows *"Your agent is taking longer than usual to
  finish this. It usually lands within a minute, and this page will show it when it does."* The
  connection stays where it was and the page repairs it as soon as the agent reports the channel.

The last case is the important one. Before this, a slow change was marked failed while the bot was
already running — the console said the connection was broken and the firewall would not send
confirmation codes through it, both untrue. If you are looking at a connection left in that state,
you do not have to do anything: opening the Channels page asks the agent, and a connection the
agent actually has goes active on the spot. **Retry** is also safe at any point — writing the same
channel twice changes nothing the second time.

## When the agent is slow to approve

Approving somebody runs a command on the agent box, and on a busy box that command is slow —
half a minute is not unusual while a token is being applied. Two things follow.

**An approval is never lost.** The agent writes down every person it approved, and your firewall
reads that list back. So if the firewall stops waiting before the agent answers, the approval still
lands: within a minute the page shows it, and **Recent changes** gains a line reading *"…approved on
the agent; recorded now"*. Until then the original line reads **waiting for the agent** — not
failed, because nobody knows yet.

**Do not approve the same person again while that line is showing.** The pairing code is used up
the moment the agent accepts it, so a second attempt has nothing left to approve and reports that
the request is gone. Wait the minute out. If the person still does not appear after that, ask them
to message the bot again for a fresh code.

The same reading-back repairs a firewall that lost an approval in this way before — including one
that had lost its only approved person and was refusing every change that needs a confirmation
code. Nothing has to be done by hand.

**"The agent is busy right now, so who is waiting could not be read."** The list of people waiting
for approval comes from the agent too, and for a few seconds after a channel change the agent is
restarting and cannot answer. The page says so rather than showing an empty list, which would read
as *nobody is waiting* at somebody who is. It clears on its own. A message naming a real error
instead (rather than "busy") is worth reporting.

## What a rebuild keeps

- Rebooting or re-provisioning an **agent** box: the firewall re-applies every connection assigned
  to it as soon as the box reports ready. WhatsApp needs a new scan (its session was on the box).
- Rebuilding or replacing the **firewall**: the tokens go with it. See below.

## When the firewall that held a token is gone

Tokens live on the firewall and nowhere else, so a firewall that is destroyed takes them with it.
This is a normal thing to do by accident: destroying your **last agent** tears the firewall down
with it unless you chose to keep it, and the next agent you create comes with a new one.

The connection's card stays on the Channels page and reads **Its firewall is gone**. It cannot be
put on an agent, its token cannot be replaced, and nobody is answering on it. The one thing left is
**Remove**, which needs no firewall and works even when your organization has none at all. The card
stays rather than vanishing because a bot that stopped answering is worth being told about.

Connect the bot again afterwards and the new firewall holds the new token. The bot itself is
untouched, so the same @BotFather token works. The people who were approved have to message it once
more: who may talk to the agent was kept on the firewall too.

The console works this out from the firewall itself. Every heartbeat says which connections it
holds, and one missing from that list is marked. A firewall **put back from a backup** un-marks the
connections it brings with it, with nothing to do by hand.

## Where to look when something is off

- A card shows what the agent box reports live (connected, configured but not running, or the
  last error from OpenClaw), "Not on any agent yet" for a spare connection, the agent's state when
  the box is off, and "Its firewall is gone" when the box that held its token was destroyed.
- **Recent changes** on both pages and the **Activity** page (Decisions tab) keep the history: what
  was requested, whether it was applied at first use or confirmed with a code, and why it failed.
- "Your firewall has not reported in recently": changes wait for the firewall; see the Firewall
  page.
- "Reading the agent…" under **Who can talk to it** is the live read on its way: the page is
  drawn from the database and the agent box is asked once the page is up. If the box never answers
  it becomes "The agent did not answer, so who is waiting could not be read" with a **Try again** —
  a box asleep or mid-update takes the full 12s to say nothing.
- On the **Channels** page each card on a running agent says "Reading the agent…" until that
  agent's box answers. Every agent is asked at once and each card settles on its own, so an agent
  that is asleep only holds up its own cards: they say the agent did not answer, with a
  **Try again** that asks that one agent again. The status on the card is the last one the box gave.

## For developers

- **The pairing step** is one component and one hook in `packages/console-ui/src/firewall/channels`:
  `PairingStep` (the two steps, the waiting, slow and unreadable states, the request rows) and
  `usePairingSession` (which connection the dialog is pairing, and the green line). Only the "start
  a chat" line differs per channel (`StartChat` in `lib/pairing-step.ts`). Both Channels pages use
  them: the panel arms the session when a Telegram or Slack dialog submits with an agent, an applied
  `add` with that agent begins it, and an applied `approve_pairing` on its connection ends it with
  the green line. A new WhatsApp number begins it once the login says `connected`. While the step
  is open the page polls at the fast interval.
- The requests come from the same box read as the cards (`pairings` from `/channels/status`),
  filtered to the new connection. The WhatsApp number is `self` on the channel's live status: it is
  passed through to the page and never stored.
- `channels.approvePairing` takes an optional `vmId`; when given, the connection must be on that
  agent. The agents' MCP has `request_channels_approve_pairing` (an agent asks for somebody to be
  let in, a person approves), and `agent_settings` lists each channel's `connectionId` for it.
- **The page never waits for the box.** `runListAgentChannels` takes `readBox: false`
  (`BoxReadOptions` in `app/(vm)/lib/box-read.ts`) and the two pages that render it pass it, so a
  server render is database-only and `live.boxRead` comes back `deferred`. `channels.listAgent` —
  what the panel polls, first ask immediately when the read was deferred — keeps the default and
  does the round trip. Reading the box on the server cost the page up to 12s for data the panel
  asked for again three seconds later anyway.
- **The organization's page reads one box per request.** `/dashboard/inbound` renders
  `runListConnections(…, { readBox: false })`, with `boxReads[vmId]` `deferred` for every running
  agent that carries a connection. The panel then calls `channels.readAgentBox({ vmId })` for each of
  them in parallel and folds every answer in as it lands (`mergeAgentRead` in
  `lib/connections-live.ts`). It polls `channels.listConnections({ readBox: false })` for the
  database side (`mergeDatabaseView` keeps what the boxes already said) and re-reads the boxes on
  the same cadence, never stacking a second read on a box still answering the first. Refresh, and
  the refresh after a change lands, ask again at once and drop the answer to the read already out,
  since it was asked before the change. `mergeAgentRead` also ignores anything about a connection
  the page no longer has on that agent, so a late answer cannot bring back a moved card's pairings.
  Asking every
  box in one request made the page, and every card on it, wait for the slowest box: 12s when one
  box accepted the connection and never answered. `listConnections` without the option still reads
  every box and folds them the same way.
- A connection whose firewall is gone is `state = "orphaned"` (`AgentChannelState`, a text column,
  so no migration). It is set two ways, both certain: `orphanOrgChannelConnections` runs inside
  `teardownOrgMitmBoxIfIdle` while the box row is still there, and `reconcileChannelInventory` runs
  on every heartbeat against `inventory.channels`, which the firewall already sent for the
  post-restore reconcile. An ABSENT inventory section reconciles nothing (the box could not vouch
  for the list); only an explicitly empty one means "I hold none". Connections that are `pending`,
  or named by a change still in flight, are skipped: they are missing because the write has not
  landed, not because they were lost. A connection that reappears goes back to `active`.
- Every proposal but `remove` is refused on an orphaned connection (`requireUsable`). `remove` takes
  a local path (`removeLocally`): no firewall command, the row is marked `removed` and the removal
  is recorded as its own applied change so the history says what happened. The same path is taken
  when the organization has no firewall box at all.
- Control plane: `app/(channels)/lib/channels.server.ts` (proposals, results), `channels.rpc.ts`,
  tables `agent_channel` (drizzle `channelConnection`: `vm_id` is "assigned to", nullable) and
  `agent_channel_change` (`channelChange`, with `connection_id`) in `lib/db/schema/channels.ts`;
  commands queue in `firewall_command` (`app/(mitm)/lib/firewall-commands.server.ts`) and ride the
  firewall heartbeat (`POST /api/vm-agent/firewall`). Same shape as the model providers
  (`app/(llm)/lib/llm.server.ts`), and the two share `useFirewallChange`.
- Migration `0027_channel_connections` turns every per-agent row into a connection assigned to that
  agent and rewrites its id to `legacy:<vm_id>:<type>`, the id the firewall mints for the same
  channel when it converts its v1 store. Nobody types a token again. It is **not** additive
  (nullable column, dropped unique index, id rewrite): apply it right after the deploy.
- Firewall: `rust/bins/mitm-agent/src/channels/mod.rs` (store, code, apply, push), `channel-store.ts`
  (AES-GCM file under the box key at `/opt/controlclaw/state/channels.enc`, v2 keyed by connection
  id), `agent-client.ts` (signed HTTPS to the agent's hostname through the proxy box).
  The firewall keeps the real token at the proxy and pushes a stand-in, which the proxy swaps on
  `api.telegram.org` (URL path) and `slack.com` (Authorization header). The stand-ins are shaped as
  the tokens (`<bot id>:…` for Telegram, `xoxb-…` and `xapp-<n>-<app id>-…` for Slack), since the
  proxy's Telegram check reads the bot's id from the path before the swap and OpenClaw reads it
  too. `CHANNELS_PLACEHOLDER_SWAP` picks the types: unset is Telegram only, `1` is Telegram and
  Slack, `0` is neither, or a list (`telegram,slack`). A standalone firewall always swaps both.
  Telegram's default was turned on on 2026-11-13 after an end-to-end test on a dev pair with
  OpenClaw 2026.9.37: connect, pairing, approve, text, photos and files both ways, code taps,
  content rules, a token change, restarts, and the move of an agent that had the real token.
- The store records what each agent was last given (`appliedAs`: `standIn` or `token`; none is
  `token`). The minute tick re-applies a connection whose agent holds the other form, at most every
  10 minutes each, with no code: only the form of the token changes. So turning the switch on or off
  reaches agents that already have the connection; nothing in the console has to push. The
  vm-agent, after it writes a stand-in and when it starts, puts the stand-in in place of a real
  token in OpenClaw's config backups (`scrub_config_copies`), which OpenClaw rotates on its own.
- Approvals are reconciled, not just applied. The agent box records each approved sender in
  `/opt/controlclaw/state/channels.json` (with the pairing code, so the same approve can be
  replayed) and returns them on `GET /channels/status`. The firewall merges that list into its own
  on every `channels.push` and on a minute timer that asks only the agents that could be missing
  something, and reports what it found as `channels.reconciled:<connectionId>` — a heartbeat result
  with no command behind it, like `llm.refresh:`. `onChannelReconcileReport` turns it into an
  applied `approve_pairing` row. An approve that timed out settles as `unconfirmed`, which is
  final, is not an error, and blocks nothing.
- The approve route gets its own budget in `agent-client.ts` (70 s, over the box's own 8 s lookup
  plus 45 s for the CLI) because 25 s for everything was what lost the approval on production in
  the first place.
- **Timeouts are declared on each side and tested against each other.**
  `rust/bins/mitm-agent/src/core/agent_client.rs` holds what the firewall allows, and its `budgets`
  test reads the console's `firewall.schema.ts` and fails when an inner limit outgrows its caller's.
  The box's own limits are constants in the Rust vm-agent (`rust/bins/vm-agent/src/platform/`); the
  test no longer reads them, since it read the retired TS vm-agent's `budgets.ts`. An inner limit that is
  longer does not make a failure slower, it makes it false: the caller gives up first and reports
  its own guess about a machine that was still working.
- **A channel write is confirmed, not assumed.** `POST /channels/apply` carries an `applyId`; the
  box records how that write ended per channel (`ChannelApplyRecord`, reported on
  `GET /channels/status`) and answers `pending` rather than holding the socket for the whole
  config patch. The firewall reads the record back (`confirmApply`) and settles the change as
  applied, failed, or `unconfirmed` — never failed on silence. Every call in one command shares a
  deadline (`budgets.ts` `deadline()`) so an `assign`, which writes to two boxes, still finishes
  inside the control plane's `FIREWALL_COMMAND_STALE_MS`.
- **The row repairs itself.** `liveRead` in `channels.server.ts` flips a `failed` or `pending`
  connection to active when the box reports that channel configured. That is the way out for rows
  left behind before this shipped, and the backstop for every `unconfirmed` outcome.
- **Pending pairing requests come from OpenClaw's SQLite**, not from `openclaw pairing list`
  (`readPendingPairings` in `openclaw-allow.ts`, same database and failure handling as the allow
  list). The CLI is a ~240 MB Node process per channel per poll; on production three were resident
  at once beside a 1.5 GB gateway and put a 4 GB box 1.08 GB into swap, from where everything
  misses its budget. The CLI remains the fallback for an OpenClaw older than the pairing tables,
  and approving still goes through it. Every repeated CLI call the agent makes is also
  single-flighted and briefly cached (`once.ts`).
- A box that approved somebody before any of this existed still gets repaired: OpenClaw writes the
  first sender approved on a box into `commands.ownerAllowFrom` as `<channel>:<id>`, and the agent
  reads that once (`seed` in `channels.ts`), stamping `seededAt` so a channel removed later cannot
  come back through a key OpenClaw never clears.
- **Worth doing:** OpenClaw 2026.9 added `channels.pairing.approve` / `channels.pairing.list` as
  gateway RPCs. Approving over the open socket would remove most of the 28 s, which is Node
  start-up. Not a drop-in — the RPC is keyed by `requestId` and its listing does not carry the
  pairing code the console shows — so it needs both listings and a real box to prove.
- Agent box: `rust/bins/vm-agent/src/platform/channels.rs` and `routes/channels.ts` — **unchanged by
  connections**: it still takes one channel block per type (`POST /channels/apply` with
  `{type, secrets}` or `{type, remove: true}`). Writes need a token signed by the pinned firewall
  key with `purpose: "channels"`; reads accept the control-plane token. Everything goes through
  OpenClaw's gateway (`config.patch`, `send`, `channels.status`, `web.login.*`) or its CLI
  (`openclaw pairing list --json`, `openclaw pairing approve`; since OpenClaw 2026.9 pending
  pairings live in its SQLite state database, the older `<channel>-pairing.json` files are read as
  a fallback).
- Proxy traffic records redact Telegram's `/bot<id>:<token>/` path (`redact_path` in the addon),
  and the activity ingest redacts it again; the Network view shows `/bot<redacted>/`.
- **Who gets confirmation codes** (T-83) is two lists that never merge. `approved` is the firewall's
  own `approvedSenders`; `allowed` is what each agent box reads out of OpenClaw's DM allow list.
  The firewall reports both on every heartbeat (`code_recipients`, `firewallCodeRecipientsSchema`)
  into `vm.code_recipients`, and `runGetCodeRecipients` renders that column — no call to a box, so
  the card works on a firewall nothing can reach, which is exactly when somebody comes looking.
  Adding or removing is an ordinary channel change (`add_sender` / `remove_sender`), so it inherits
  the consent rule, the single-change slot and `useFirewallChange` whole.
  - **`allowed` is a suggestion and is never trusted.** An agent box is untrusted, so
    `ChannelsFirewall.apply` re-reads that box (`refreshAgentAllowed(true)`) at apply time and
    refuses a sender OpenClaw has dropped since. Reasoning in
    [`../../../../docs/security-design.md`](../../../../docs/security-design.md).
  - **Absent is not empty**, twice over: the beat omits `code_recipients` entirely when the channel
    store would not open, and omits `allowed` until the firewall has actually read a box. `approved:
    []` is the opposite — always sent, because "nobody can confirm anything" is the state the card
    exists to show.
  - The box side is `rust/bins/vm-agent/src/platform/allow.rs`: a read-only `node:sqlite` open of
    `~/.openclaw/state/openclaw.sqlite` (`channel_pairing_allow_entries`, plus
    `channel_pairing_requests` for a name where one still exists), with the config
    `channels.<type>.allowFrom` array kept as the path for an OpenClaw older than that store. A
    locked database is reported `busy`, never as an empty list. The allow list is re-read per agent
    at most every `AGENT_ALLOWED_INTERVAL_MS` (5 min), so a settled organization costs one small GET
    per agent rather than one per beat.
- **The refusal when there is nobody to ask** is `noRecipients` in
  `rust/bins/mitm-agent/src/core/consent.rs`, used by the only two modules that refuse instead of
  applying on trust (`firewall-update.ts`, `ssh.ts`). It names the count so the owner has somewhere
  to go; the console turns it into a link with `isNoRecipients` in `app/(mitm)/lib/no-recipients.ts`,
  an anchor rather than a route because both refusals happen on the Firewall page already.
- Local: `scripts/dev-fake-mitm-box.ts` simulates the firewall, printing confirmation codes to its
  console; `FAKE_MITM_SLOW_APPROVE=20` makes it report an approval `unconfirmed` and then send the
  reconcile report 20 s later. It also seeds an agent allow list, so the Firewall page's second list
  has something in it. `/demo/channels` renders every state of both pages, and
  `/demo/code-recipients` every state of the Firewall page card.
