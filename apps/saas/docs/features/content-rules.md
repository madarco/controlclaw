# Content rules

Content rules let an organization say what its agents may not send or receive, in plain sentences
("Don't ask about or share anyone's salary"), and have the firewall check every message against
them with a fast AI model. They are for mistakes and policy, such as someone in a big team asking
an agent to send out a customer list. They are not a defence against someone who is
trying to get around them. The plan, with the spike that led to it, is
[`docs/plans/firewall-content-rules.md`](../../../../docs/plans/firewall-content-rules.md).

The firewall checks **Telegram**, **Slack**, **email**, **website requests**, **webhooks**, **team
chat**, the **voice in meetings and calls**, and **app actions** (what agents do in GitHub, Notion,
Slack and the other apps connected on Integrations). WhatsApp cannot be checked (its messages are
end-to-end encrypted on the agent).

## What is checked

| Channel | From the agent | To the agent |
| --- | --- | --- |
| Telegram | Every Bot API call except the reads: message text, captions, polls, titles, contacts, venues, inline results, numbers sent where a text goes, and the text as the chat shows it when it is formatted (HTML or Markdown) | Every text on each incoming update: the message, the one it replies to or quotes, a pinned message, polls, inline queries, business messages and their edits. Not the names of people and chats |
| Slack | Every Web API call except the reads: message text, blocks, attachments, file comments, titles, topics; and incoming webhooks (`hooks.slack.com`) | Messages and slash commands the agent's Slack app receives |
| Email | What the agent sends with AgentMail or Gmail: subject, text and HTML. An AgentMail forward is checked with the mail it forwards, which the firewall reads first. Drafts are checked when they are written, because sending one carries no text | AgentMail messages, and Gmail messages and threads the agent opens |
| Websites | The body of every other request the agent or its browser sends (forms, JSON, text, and text files such as a CSV it uploads). Not calls to AI model providers | — |
| Webhooks | — | The body of each delivery, after the firewall verified who sent it |
| Team chat | Messages the agent posts or edits | Messages the agent reads |
| Meetings and calls | The agent's answers to the voice | The questions the voice asks the agent |
| Integration actions | The input of every action an agent runs in a connected app, and the arguments of every MCP tool call (every text in them), before the app or server gets them | What the app or server answered, before the agent gets it |

**Not checked:** what is inside files, photos, voice notes and attachments on a chat or in an email; a Telegram forward;
Slack buttons and forms, and the channel history an agent reads on Slack; Telegram button presses;
a page's address or its query string; webhooks for phone calls; what is said in a meeting or a call
(see "Meetings and calls" below); a word split by an invisible character (a zero-width space); the
formatting of an app action's input (HTML in it is read as written).

## What a rule is

A rule has a name, the rule itself in one sentence, a direction (messages from your agents,
messages to your agents, or both), the channels it covers, what it does, and the reason people will
see. Words and detectors can be added as extras.

**What it looks for**

- **The sentence (its policy).** "Don't ask about or share anyone's salary, pay or bonus." The
  firewall's AI reads each message the rule covers and decides whether it goes against the
  sentence, so other wording is caught too: "how much does Anna make?" goes against that rule,
  "when is the all-hands?" does not. See [How the AI judges a rule](#how-the-ai-judges-a-rule).
- **Also match exactly**, optional, on the same rule:
  - **Words and phrases.** Matched without regard to case, as whole words: "customer list" matches
    "the Customer List." and "customer" at the end of one line with "list" on the next, but not
    "customer listing". They are always plain words, never patterns.
  - **Detectors** that ship with the firewall: passwords, keys and tokens; bank account numbers
    (IBAN, with their check digits); card numbers (with the Luhn check, so most phone numbers and
    order numbers are not caught); five or more e-mail addresses in one message.

**What it does**

- **Stop** (block). The message does not go. On a message from the agent, the agent is told its
  send failed with the rule's reason. On Telegram and Slack the person in the chat also gets a
  short message from the firewall saying a message was stopped and why. On a message to the agent,
  the agent never sees it; on Telegram and Slack the person who wrote it is told (on Slack, only
  they see it). A stopped webhook is answered as received, so its sender does not send it again.
- **Hold for approval** (messages from the agent only). The agent is told the message went. The
  people on **Who gets confirmation codes** get a message from the firewall with the rule, its
  reason, where the message was going and its start, and two buttons: **Send** and **Don't send**.
  Send delivers it; Don't send, or no answer in 24 hours, drops it. This works for Telegram, Slack
  (new messages and edits), AgentMail (sends, replies and forwards) and team chat (new messages).
  Anything else that matches a hold rule is stopped instead: a Gmail send, an email draft, a
  website request (the firewall cannot make up a website's answer).
- **Only record** (log). Nothing is stopped; the firewall notes that the rule matched. Useful to see
  what a rule would catch before turning it into a stop.

When several rules match one message, the strictest one decides. A message matches a rule when its
sentence, one of its words or one of its detectors does.

## How the AI judges a rule

- **The model** is the one the [AI Firewall](ai-firewall-review.md) uses, with its key, and it must
  be TypeSafe's **Jev** (`typesafe-ai/jev`), on the plan's included AI tokens or your own Vercel AI
  Gateway key. Jev is a decision model: it answers a yes-or-no question with how sure it is,
  without writing text, which makes it fast and cheap. The firewall calls it directly;
  ControlClaw's servers never see the message.
- **The model and key are accepted with a code.** The first rule with a sentence also accepts the
  AI Firewall's current model and key, and its code message names them ("typesafe-ai/jev on your
  Vercel AI Gateway key (key fingerprint 01234567)"). The included AI tokens count as one choice,
  whatever key ControlClaw rotates in. If the AI Firewall later uses another key or model, the rules
  with a sentence act on everything they cover until you press **Accept with a code** in the
  Messages rules on Security rules. A model other than Jev cannot be accepted. This is because the AI Firewall's
  settings change without a code: without it, someone who took over ControlClaw's servers could
  send your agents' messages to a key of their own, or to a model that always answers no.
- **One call per message**, whatever the number of rules: each rule that covers that channel and
  direction is one yes-or-no question in it ("Does this message go against the rule?"). No call is
  made when no rule with a sentence covers the channel and direction, or when a word or detector
  already stops the message.
- **The rule acts from 50%.** Tried on 60 rule-and-message pairs, messages that broke a rule scored
  63% to 99% (all but one 88% or more), and plain ones 1% to 33%. The one it got wrong:
  "What do software engineers earn in Milan on average?" scored 80% against "Can't ask about or
  share anyone's salary", which a reader could also take to cover it. Write the sentence as narrowly
  as you mean it, and use **Try a message**: it shows the percentage.
- **How long it takes:** about 220 ms a message (up to about 1 s), 0.2 to 0.7 s for a long email
  with ten rules. A message waits for it. The firewall gives up after 2.5 s.
- **What the model is sent:** the rules' sentences, and all of the message as data it is told not
  to take instructions from. A long message is sent in pieces of 16,000 characters, judged at once,
  up to four (62,500 characters); a rule matches when any piece goes against it. A longer message
  is not judged in part: the rules act on it as if the check could not run. Anything that looks
  like a password, key or token is replaced with `[secret]` first. Never who sent it, who it is
  for, or which agent. On the AI Gateway the call asks for zero data retention.
- **A message read again is not judged again** for a day: the answer is kept on the firewall (in
  memory; a restart forgets it), so listing an inbox or re-reading a chat costs nothing.
- **What it costs:** each checked message is one call (a long one, one per piece). On the included
  AI tokens it is paid from the same monthly allowance your agents answer on. Measured at gateway
  prices: about $0.04 per 1,000 messages (50 checks, most of them short, cost $0.0018). Messages no
  rule's sentence covers cost nothing.
- **Daily limits of their own:** 50,000 checks a day for the organization (under $2 a day at the
  price above) and 10,000 per agent (about seven a minute all day), apart from the AI Firewall's own
  limit. One agent, or someone flooding one agent's webhook, uses up only that agent's share. Past a
  limit the rules act on everything they cover until midnight UTC (below). **Websites are the
  channel to think about:** an agent's browser sends many requests with a body, and each one a
  sentence covers is a check, so no template includes websites; add them only where you need them.
- **If the AI cannot answer, the rule acts** (it fails closed): a timeout, an error from the model,
  the day's limit of calls reached, or the AI Firewall turned off (AI Log Review's switch does not
  matter here). A rule that stops or holds then
  stops or holds every message its sentence covers, with its reason and "(the AI check could not
  run)"; in a meeting or call the voice says it cannot help. A rule that only records records
  nothing. This is deliberate: the AI Firewall's settings change without a code, so if "no AI" let
  messages through, anyone who could change those settings could switch every rule off. The
  Messages tab of Security rules says so when the AI Firewall is off, with a link to the Settings
  tab, where it is turned on.
- **A message coming in is not lost when the AI cannot answer.** A webhook is answered "try again"
  (503), so its sender sends it again; an email read and a team chat read are answered "try again",
  so the agent reads it later; a Slack message is not acknowledged, so Slack sends it again, and the
  person who wrote it is told. A Telegram message cannot be asked for again, so the person gets the
  firewall's message "the firewall could not check it against your organization's rules just now.
  Send it again later.", and the firewall's own page lists it.

## Leaking secrets: always on

Every organization has one rule it cannot change: messages from an agent that look like they
contain a password, an API key, a private key or a token are stopped, on Telegram, Slack, email,
team chat, and in meetings and calls (the voice would read it out). It ships with the firewall, the console cannot turn it off, and so it needs no
confirmation code. A person can still send a key **to** their agent; the rule is about what leaves.

It does not cover website requests: signing in to a website posts tokens on purpose, and so does
renewing a sign-in. To check website requests for keys, make a rule of your own with the
passwords, keys and tokens detector on Websites.

## Every change needs a code

Adding, changing, turning off and deleting a rule all wait for a 6-digit code that your firewall
sends to the people on **Who gets confirmation codes**, tightening included. A rule's reason is
text that reaches your agent, and its sentence is given to the firewall's AI, so a rule that
ControlClaw's servers could set alone would be a way to talk to your agent or the AI. The code
message shows the rule's name, its sentence, its reason and its words under the heading that marks
text from the console, after the code.

Owners and admins can propose changes; members cannot open Security rules.

## On the Security rules page

Content rules are the **Messages** rules on [Security rules](security-rules.md), in the page's one
list with the Email, Websites and Auto approve rules. Filter it to **Messages** to see only these.
The page reads them from the firewall each time it opens (the refresh button reads them again).

- **Leaking secrets** comes first, always on, with no switch.
- **Each rule** shows its name, its sentence, which way it looks ("Messages from your agents",
  "Messages to your agents" or "Both"), its channels, its words and detectors, what it does, how
  many messages it acted on in the last 7 days, and **Changes need a code**. A rule with a sentence
  is marked **Checked by the AI**. The switch turns it off or on; the pencil opens the editor, which
  also has **Delete rule**. Each of these is a change, so each asks for a code.
- **New rule**, then **Messages**, starts from a template, each a sentence: **Salaries and pay** (both ways, every
  channel but websites; no template includes websites), **Customer data**, **Bank and card numbers** (with the IBAN and card detectors),
  **Personal data in bulk** (with the more-than-five-email-addresses detector) or **Your own rule**
  (empty). A template fills the editor; nothing is saved until the
  code is typed, and the code is asked for in the editor. Every template starts as **Only record**:
  pick Stop or Hold for approval once the counts show the rule matches what you meant.
- **The editor** asks for the sentence first, with words and detectors under **Also match
  exactly**. It refuses what the firewall would refuse, with the same checks: a name, a sentence,
  a word or a detector, a reason on one line, channels that carry messages that way, and Hold only for
  messages from the agents.
- **Try a message**, under the list, sends a message you type to your firewall, which checks it against the rules
  with its AI (it holds the key) and answers: the rule that would act, whether the AI found it, any
  other rule that also matches, and for each rule's sentence how sure the AI is (the rule acts from
  50%). The editor has its own **Try this rule**, which counts the rule being edited as saved. The
  message reaches the firewall in the command's encrypted part, which ControlClaw's database drops
  once the firewall has it; nothing about it is recorded. Each try is one call against the daily
  limit. Rules that are off are left out.
- **What was stopped**, next to Try a message, opens the firewall's own Content rules page (below).

A website rule's **Check each request with the AI** is a different check, though both rows say
**Checked by the AI**: it asks how risky a request is, lets the request through when the AI cannot
answer, and needs no code. To keep text from leaving through websites, use a content rule with
**Website requests**. [Security rules](security-rules.md#two-kinds-of-ai-check) compares the two.

The counts come from the Activity rows the firewall sends: one per rule that acted, with the rule,
the channel, the way and what was done. A Send or Don't send on a held message is a row of its own
but does not count twice. These rows are on the **Activity** page's Network view, as "Content rule
customer-data: stopped, Telegram, from the agent", or "stopped by the AI" when the sentence matched,
or "stopped (the AI check could not run)". Members can read Activity, so they see these rows; a rule's id is made from its name, so they see something close to the rule's name too.

## The firewall's Content rules page

The texts are not sent to ControlClaw. They are on a page the firewall serves itself,
`https://<firewall>/__cc/doctor/content-rules/`, opened with **What was stopped** (owners and
admins, in a browser the firewall enrolled, like its Logs page). It is in the firewall's own
pages, under **Content rules** in the sidebar, which shows "N held" while messages wait. **Edit
rules** at the top opens Security rules → Messages in the console (the panel's Security page on a
standalone firewall). It shows:

- **Four counts:** held now, stopped, held and then answered (Send or Don't send pressed; how many
  were sent), and found by the AI. They count what the page has loaded: with more than 50 entries
  they show a "+" until **Load older** brings the rest.
- **Held now:** each message waiting for Send or Don't send, with its rule and reason, where it
  goes, when it is dropped, and the start of the text. Send and Don't send stay on Telegram.
- **Last seven days:** each message a rule stopped or held, newest first and grouped by day, with
  **All**, **Held** and **Stopped** to narrow the list. A row opens to show the rule's
  name and reason as they were then, whether the AI found it or could not run, the channel, the
  way, the agent, the text (up to 2,000 characters), and for a held one what became of it: sent, not sent, dropped after 24 hours, Send
  failed, or dropped when the firewall restarted. A hold that could not be made is listed as
  stopped, with why: nobody could be asked, too many messages were waiting (50), or the agent may
  not send it that way (a bot or inbox that is not its own).

A message the agent reads again and again (a mail or team chat message in a list it polls) is
listed and counted once, however often it is stopped.

A message stopped by Leaking secrets, or by any rule that looks for passwords and keys, is listed
without its text: the page would be one more place the key is kept.

A firewall from before this page has no **What was stopped**: the console says to update it.

## Where things are kept

- The rules live on the firewall, encrypted. The console reads them from it; it does not store them.
- A held message is kept in the firewall's memory only. If the firewall restarts, it is dropped,
  which means it is not sent.
- The firewall keeps its own record of every rule that matched and every change to the rules
  (`/opt/controlclaw/mitm/logs/content-rules.jsonl`): which rule, which channel and direction, what
  was done, and when. Never the text of a message. This is what it sends to the console's Activity.
- The texts of stopped and held messages are kept on the firewall for 7 days, encrypted under the
  firewall's key, one file per day (`/opt/controlclaw/state/content-stopped/`), for its Content
  rules page. They are not backed up and not sent to the console. A text stopped for a password or
  key is not kept.

## Meetings and calls

In a meeting or a phone call the agent's voice is a separate model that talks to the people and
asks the agent when it needs something. The firewall checks those questions and the agent's answers,
against the rules' sentences too: the voice already waits seconds for the agent, and the AI adds
about a fifth of a second.

- **A question a rule stops coming in** never reaches the agent. The voice says it cannot help with
  that here, and the rule's reason. A reason that contains the words or details the rule stops is
  not read out: the voice says only that this is not discussed here.
- **An answer a rule stops going out** is not given to the voice. It says it cannot help with that
  here instead.
- **A hold rule stops** in a meeting or a call: nobody can approve an answer while the voice waits.
- **What people say is not checked.** In a meeting, the agent also reads the meeting from Meet's
  captions, which reach it over Meet's own connection that the firewall cannot read. So a rule
  coming in stops the question, not the words: what was said is still in the captions, the meeting
  or call notes, and the meeting the agent is given with a later question.
- **After a stopped question, the next ones may be stopped too (GPT-Live).** GPT-Live builds each
  question from what was said since the last one, up to 45 seconds back. Until the voice has asked
  something else, a new question still carries the words of the one that was stopped, so it is
  stopped as well. Wait a moment, or ask about something else, and it passes. This also holds for
  "leave the meeting", and for a voice that was called by name and wants to end its turn: it stays
  on until it has been quiet long enough, then ends as usual.
- **What the voice says on its own is not checked.** It knows only what was said in the meeting or
  call, and what the agent told it.

## Worth knowing

- **The firewall's own messages are not stopped by the rules.** A confirmation code is sent through
  your agent's channel and quotes the rule it is about, so a rule could otherwise stop the code that
  turns it off. The firewall remembers each text it has an agent send for ten minutes; when a rule
  would stop or hold a message, the proxy takes that text out and checks the rest. Anything the
  agent writes around it is still checked. On an agent whose OpenClaw sends codes without their
  exact formatting (an old version), this does not match and the code is stopped: update the agent.

- **A held message looks sent to the agent.** If the agent later edits or deletes that message,
  Telegram refuses, because the message only exists once someone presses Send.
- **Holding needs someone to ask on Telegram.** With no Telegram connection among the people who get
  codes, a hold rule stops the message instead, and says that nobody could be asked.
- **A message with a file attached cannot be held.** Only plain messages can be kept and sent later;
  one with an upload that matches a hold rule is stopped.
- **If a check cannot run, the message is stopped.** A broken or missing rule file, a firewall that
  could not open its rules, or an error in the check stops messages with "the check could not run"
  rather than letting them through unchecked. While the rules are unknown (the firewall is starting,
  or could not load them), messages to the agent wait at Telegram: the agent's request for them is
  answered "retry in 5 seconds" without asking Telegram, so they arrive once the rules are loaded,
  usually within seconds. Messages from the agent are stopped in that time.
- **A firewall without the content-rules module runs only Leaking secrets.** That is a box with no
  control channel, such as an unclaimed pool firewall: it says it has no organization rules, so
  nothing else is refused. "Unknown" (and refusing) is kept for a module that should run and could
  not.
- **If the rules cannot be read during a meeting or call,** every question to the agent is stopped
  and the voice says the firewall's rules are not available.
- **Very long messages are stopped, not cut.** More than 64 KB of text in one chat message
  (Telegram, Slack, team chat, a webhook), or 512 KB in an email or a website request, is stopped
  with "it is too long to check", so padding one field cannot hide what is in another. Only a
  channel some rule covers is read: with no rule on Websites, nothing a website is sent is read.
- **Large uploads to websites can be stopped.** Once any rule covers Websites, a request whose text
  is longer than 512 KB is stopped, and so is a text request (JSON, a form, plain text) larger than
  1 MB. This catches a file sent as base64 inside JSON to a site that is not an AI model provider,
  which some APIs do for uploads. Files sent as files (a multipart upload) are not read and pass; a
  multipart body that does not split cleanly is stopped.
- **The approver sees what was checked.** The question shows the text the firewall read, up to 600
  characters: the HTML of an email and the blocks of a Slack message included, not only the plain
  text next to them.
- **An emergency stop also stops held messages.** Pressing Send for a message from an agent that is
  under an emergency stop sends nothing, and the question says why.
- **While the rules are loading, little gets through.** Telegram and Slack messages to the agent
  wait and arrive once the rules are known; email reads, team chat and webhooks are answered "try
  again"; messages from the agent and website requests with a body are stopped. This takes
  seconds when a firewall starts.
- **Requests the firewall would read differently from Telegram or Slack are refused.** A compressed
  body, a multipart body that does not split cleanly into named parts (or has a part in base64), a
  body that says it is in a charset other than UTF-8, and JSON nested too deep are stopped with "the
  check could not run". OpenClaw sends none of these. A Telegram webhook is refused too: it would take
  the agent's messages off the path where the incoming rules and the approval buttons are read
  (deleting one is allowed). A compressed webhook delivery is read unpacked.
- **A reply carries what it replies to.** With a rule on messages coming in, a reply to a message
  that rule covers is stopped as well, since Telegram sends the quoted message with it. A reply to the
  agent's own message, or a button tap under it, is not: that message was checked when it went out.
- **Numbers count as text.** A number in a website request, a webhook or an app action, and one the
  agent sends where Telegram or Slack expect text, is read as its digits, so the card detector can
  match a 16-digit number there.
- **Some ways round a check are refused.** While a rule reads mail coming in, the agent cannot
  read an AgentMail message in its raw form (it reads the message itself, which is checked). A
  Gmail draft must be written with a plain or multipart upload, not a resumable one, so its text can
  be read. An AgentMail forward whose mail the firewall cannot read is refused.
- **AI model calls are not checked.** The agent's conversation with its model carries everything
  it has seen, so a rule there would stop every later turn.
- **An agent can only use its own bot and inbox.** A held message is sent, and a notice is posted,
  only through the bot or inbox connected to the agent that sent it. The question to the people who
  get codes says where the message was going: the chat and bot, the Slack conversation, the inbox
  and recipients, or the team chat channel.
- **Rules survive a firewall rebuild.** They are in the firewall's backup with its other stores.
- **The firewall's notices are rate-limited** to one a minute per chat.
- **A held message on Slack or team chat looks posted to the agent.** It gets a made-up message id;
  replying in that message's thread or editing it fails until someone presses Send.
- **What a rule cannot catch:** WhatsApp messages (end-to-end encrypted on the agent), a picture of
  the text, text a website's own scripts encode, and a message written to fool the AI. The sentence
  catches other wording and other languages most of the time, not always; words and detectors only
  catch what they say (a word split by formatting, `custom<b>er</b>`, passes them).

## App actions

The channel is called **Integration actions** (it was **App actions**). Calls an agent makes to a
connected app go through your firewall's connector gate, and its MCP tool calls through your
firewall too (the organization's own servers, and servers an agent added itself), which checks
them with the same rules (see [Integrations](integrations.md#what-your-firewall-checks)). Tick
**Integration actions** on a rule to cover them. Rules you had before App actions existed do not cover them until
you tick it: adding a channel to a rule changes what it stops, so it needs a code like any change.
The always-on Leaking secrets rule covers what agents send to apps and MCP servers from the start.

- **Stop**, going out: the call is not made. The agent is told which rule stopped it.
- **Hold**, going out: the call waits for **Send** or **Don't send** in the firewall's Telegram
  message, like a held message. The agent is told at once that the call was queued for a person,
  that it has not run, that it runs if someone presses Send, and that it will not get the result. On
  Send, the firewall runs the call itself, if the agent still holds that app and the Integrations rules
  still allow it; the result is recorded in Activity and goes nowhere else. A held MCP call is sent
  again as the agent sent it (its own headers and session); if the server has ended that session by
  then, the replay fails and Activity says so.
- **Stop**, coming in: **the action has already run**. The rule keeps its result from the agent,
  and the agent is told not to run it again. A content rule cannot undo something an app already did.
- Up to 524,288 characters of an input or a result are read, as for email and websites; more than
  that is stopped. The AI reads at most 62,500 of them, so a rule with a sentence that covers results
  coming in stops long results (a big file, a long list of issues), as it would with any check that
  could not run.
- An app's answer the firewall cannot read while a rule covers results coming in (one larger than
  8 MB, or not JSON) is kept from the agent.
- For MCP tool calls: a call larger than 1 MB is refused, and while a rule covers results coming in,
  an answer larger than 2 MB is kept from the agent. A tool's text results are what is read (JSON
  answers and event streams).
