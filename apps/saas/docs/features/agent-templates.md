# Agent templates

A template is a folder with one `template.yaml` that lists what an agent should have: OpenClaw
plugins and config, ControlClaw settings, workspace files, and scripts for the rest. `cc-runbook`
on the agent applies it.

When an agent is created, the template chosen in onboarding or in the New agent dialog is applied
to it once, and the console shows how each step went. Several agents can be created from one
template in one go: see [Creating several agents at once](#creating-several-agents-at-once). Applying a template to an agent that is
already running, and saving an agent as a template, are not built yet; the plan is
[`docs/plans/agent-templates.md`](../../../../docs/plans/agent-templates.md).

## The five templates

| Template | It writes | It sets | Its to-do list |
| --- | --- | --- | --- |
| Personal assistant | `SOUL.md`, `AGENTS.md` (only if missing) | ControlClaw tools: read. Email: ask before anyone new | Connect a channel; add its person on Email rules; turn on Meetings; optionally Google, Meet sign-in, a phone number |
| Software factory | `SOUL.md`, `AGENTS.md` | ControlClaw tools: read. Email: off. Installs `gh`, `uv` and `ripgrep` for the agent's user (pinned releases, checksums verified, optional steps) and checks `make`, git, Node.js and Docker Compose | Add the `GITHUB_TOKEN` secret; name the repositories; connect a channel or Team chat |
| Chief of staff | `SOUL.md`, `AGENTS.md` | ControlClaw tools: read. Email: ask. A morning brief at 08:00, in the time zone the agent was created in, in OpenClaw's own scheduler | Connect Google and a channel; allow its person and the company domain on Email rules; turn on Meetings |
| Support agent | `SOUL.md`, `AGENTS.md`, `knowledge/README.md` | ControlClaw tools: off. Email: only listed recipients | Connect the customers' channel; add knowledge files; allow the company's site on Internet access; let anyone write to it on Email rules |
| Blank | Nothing | Nothing | Nothing |

What a template does not set, and why:

- **Meetings.** Turning them on needs a confirmation code, and a template's confirmation never
  replaces a code. A person turns them on. The templates name this in `needs`, so adding it later is
  one step in the YAML and one tool.
- **Who may email the agent, and whom it may email.** Adding names widens the rules and needs a
  code. The addresses are also not known when the agent is created.
- **Web search and the browser.** There is no switch per agent: they are on for every agent when the
  organization has them.
- **The company's site for the Support agent.** The domain is not known at create.

## The to-do list

Every item with a console page links to it, also once it is done, so it can be changed there.

A template has a `todo:` list: what a person does after it is applied. No code is asked for when
an agent is created, so everything that needs one (Meetings, widening the email rules) is here
rather than in a step.

```yaml
todo:
  - id: meetings
    title: Turn on Meetings
    why: It joins meetings from invites, takes notes and sends reminders.
    go: turn-on-meetings
  - id: github-token
    title: Add your GitHub token as a firewall secret
    why: It opens pull requests with the token but never sees it.
    go: add-secret
    secret: GITHUB_TOKEN
    optional: true
```

- `title` and `why` are one line of plain text each. A link or markup in them is refused.
- `go` names a page of the console from a fixed list: `connect-channel`, `connect-google`,
  `turn-on-meetings`, `meet-sign-in`, `add-secret` (with `secret:`), `add-mailbox`, `phone-number`,
  `company-domain-rule`, `email-rules`, `files`, `connect-app` (the Integrations page). The console
  makes the link from the name, so a template cannot send anyone anywhere else.
- `connect-app` is newer than the others. An agent whose software predates it refuses a template
  that uses it, so an organization's template with `go: connect-app` applies only to updated agents.
- `optional: true` leaves the item out of the count.

A **step** can be optional too (`optional: true` on the step): if it fails, the failure is shown and
the run goes on. The Software factory's three downloads are optional steps.

The list is on the agent's Template card and at the end of the provisioning checklist, as
"3 things left to set up", each item with its link.

- **The console ticks an item off by itself** where it knows: a channel is connected to the agent,
  Google is connected and given to the agent, Meetings are on, the agent has a mailbox.
- **For the rest** (a secret on the firewall, files in the workspace, sign-in to Meet, a phone
  number, a rule for the company's site, the email rules) an owner or admin presses **Mark as
  done**. It can be unmarked.
- A step's own `needs` (see below) is shown in the same list, with no link, and is marked by hand.

## Choosing a template when creating an agent

The dialog and onboarding offer five templates, in this order: Personal assistant, Software
factory, Chief of staff, Support agent, Blank. Next to the template you can write a **note**, one
line of up to 200 characters, such as "for Anna, sales". The template's steps can use the note, for
example in the agent's instructions.

What happens after you press Create:

1. The agent is built as always. A template never slows this down or stops it.
2. Once the agent is running and OpenClaw answers, the agent asks ControlClaw which template it was
   given and applies it with `cc-runbook`, once.
3. The agent reports each step. The checklist in the dialog lists the template's steps and ticks
   them off, and the agent's page has a **Template** card with the steps, when it was applied, and
   **What a person still has to do** (a secret to add, a channel to connect, a setting an owner has
   to confirm). The dialog lists the same to-do items once the agent is running, and so does the last
   screen of onboarding when the agent is running before it hands over to the console; there the
   screen waits for **Show me around** instead of counting down.
4. The **Doctor** tab has a Template line: how many of the steps still hold. The agent checks them
   again a few minutes after applying, after every Update and every six hours. That check covers the
   steps only the agent can see (files, OpenClaw config, scripts); the ControlClaw settings are read
   by the console.

Things to know:

- **Pressing Create is the confirmation** for the template's ControlClaw settings steps, for that
  agent. It covers exactly those steps and lasts two hours, so it outlasts the build. Only owners
  and admins can create agents, so today every creator can confirm. If that ever changes, the
  settings steps of an agent created by someone else are skipped and listed as "an owner has to
  confirm".
- **Buttons on the Template card**, for owners and admins, once the agent has applied its template:
  - **Confirm** for a ControlClaw setting nobody has confirmed yet.
  - **Set it again** for a setting the template made and that is different now. This is a quiet
    link, not a warning: most of the time it was the owner who changed it.
  - **Try again** for another step that failed, for example a download the firewall blocked.

  Each makes the agent run exactly those steps, with the console's own copy of their values. The
  console tells the agent to ask for them, so it takes a couple of minutes at most. An agent with older
  software asks every two minutes by itself. A request nobody picked up is dropped
  after half an hour. Once picked up, the agent's answer is taken for another 45 minutes, which is
  the longest a run may take.
- **The console reads ControlClaw settings itself.** For those steps the card and the Doctor line do
  not use what the agent reports. The console looks at the rule, the mode or the mailbox, and knows
  whether it ever made that change. So an agent cannot make a button appear, or a step look done.
  When the read cannot be done just now (the firewall is restarting) the step says "could not be
  checked" and no button is offered.
- **A page never waits for the firewall.** The mailbox's mode lives on the firewall. The card uses
  the firewall's last answer, as long as no email change went to it since and the answer is under
  an hour old. Otherwise the step says "could not be checked", a new answer is asked for in the
  background, and the card asks again every five seconds until it has one.
- **A mailbox added later.** A confirmed mailbox step waits when the agent has no mailbox. When the
  firewall first reports the mailbox, the console asks it for the rules, and on the answer sends
  the narrowing. Each of these is a command the firewall picks up on its next heartbeat, so the
  mode is set a few heartbeats after the mailbox appears. Nothing waits inside the heartbeat. If
  the rules changed in between so that the change would loosen the mailbox, it is cancelled and no
  code is sent.
- **A template is fixed when the agent is created.** If this release has no files for the template
  that was chosen, nothing is applied, and nothing is applied later either when a release brings
  the files. An agent keeps the setup it was created with.
- **A template or a backup, not both.** The New agent dialog asks which to start from when the
  organization has backups, and shows only that side. An agent created from a backup gets no
  template and no note; the backup brings its own setup.
- **A failed step does not stop the agent.** The steps before it stay, the ones after it are not
  run, and the card says which one failed. Fix it on the agent and run
  `cc-runbook run /opt/controlclaw/agent/templates/<id> --from <step>`.
- **The template is applied once.** An Update does not apply it again; it only checks it.
- **Blank does nothing.**
- **An agent on older software** never asks for its template. Its card says Update is needed.
- **The console learns metadata only**: each step's id, kind and status, and one of a fixed list of
  messages ("holds", "changed", "could not be applied"). Nothing a step printed and no value from
  the agent. Step titles in the console come from the template files in the repository.
- **The time zone** of the browser the agent was created in is kept with the note. The Chief of
  staff's morning brief is scheduled in it, and the card says which zone that is. Without one it is
  UTC, and the card says so. In a file's text it is `{{timeZone}}`; for a script, `CC_AGENT_TIMEZONE`.
- **The note** is put into a file's text (`fill: true`, see below) or into a script's environment.
  It is never part of a command line.

## Creating several agents at once

**Bulk create**, next to **New agent** on the Agents page, makes one agent for each person or
each row of a list, all from one template. Owners and admins only.

1. **Who the agents are for.** Tick members of the organization, or paste or upload a CSV list. A
   member's agent is named after them (`Anna's agent`, `anna-agent`) with the note `for Anna Rossi`.
   A CSV line is `name, note, subdomain`; the note and the subdomain are optional, a header line may
   name the columns in another order, and a missing subdomain is made from the name.
2. **Template, size and location**, chosen once for all of them. The template is one of the five
   or one of your organization's own. For one of your own, the dialog lists what it runs and writes
   on each agent, the same notice as in New agent, to read before you create the agents.
3. **The list.** Every row is shown before anything is created and can be edited or removed. The
   server checks it as you type and says what is wrong next to the row: the subdomain is taken, is
   not a valid subdomain, is in the list twice, the row has no name, or the row is over the number
   of agents the plan includes.
4. **Create N agents** creates the rows that have no problem. That one press is also the
   confirmation for the template's ControlClaw settings, for every agent of the batch.

A batch takes 25 rows at most. The plan's agent limit applies to each row, and each agent is billed
like one made with New agent.

You are taken to the batch's page (`/dashboard/agents/batches/<id>`). It lists every row that was
in the dialog: waiting its turn, being created, created (with the agent's state and its template's),
failed with the reason, or not created with the problem it had in the list. You can leave the page;
the work goes on. The latest batches are listed under the agents on the Agents page ("Agents created
together"), and the batch's row on Activity links to its page. Batches are shown to owners and
admins only.

**Cancel the rest**, on the page of a running batch, skips the rows that have not been started. The
agent being created at that moment is finished first, and agents already created stay.

### What to know

- **The agents are created one after another.** A create only lasts until the machine is ordered,
  a few seconds; the install then runs on all the machines at the same time, each taking about as
  long as an agent made alone (in the test of 2026-10-12, 7 and 11 minutes for two agents behind
  one firewall).
- **A row that fails does not stop the others.** A failed row leaves no agent and is not charged.
  When the batch has finished, **Retry the failed** on its page tries those rows again. Rows that
  were not created because of a problem in the list, or because the batch was cancelled, are not
  retried: start a new batch with them.
- **One batch at a time** for an organization.
- **If the person who confirmed stops being an owner or admin** while the batch runs (or is removed
  from the organization, banned, or their account is deleted), the batch stops: the rows left fail
  and say so. Another owner or admin can retry them, and they are then created as that person.
- **A batch that is interrupted on our side** (a deploy in the middle of it) is ended within half an
  hour. Its page says so, no row is left "being created", and the rows that are left can be retried.
  An agent whose machine was already set up is kept as that row's agent; one that was cut off
  before that is removed, with its machine if one was ordered, so it is not counted or billed. If
  the machine cannot be checked at that moment, the row says so and **Retry the failed** checks it
  again before it creates anything.
- **"Settings to confirm"** next to an agent on the batch page means the template's ControlClaw
  settings were not confirmed for it. Confirm them on the agent's page. This is also what happens
  to the agents created after someone cancels the batch's confirmation: cancelling stops it, and
  no new one is made for the rest.
- **One of your organization's templates is used as it was when you confirmed.** Every agent of
  the batch gets that version. If the template is changed or deleted while the batch runs, the rows
  not yet created fail and say so, and Retry does not create them: start a new batch, which shows
  the template as it is now. A template changed between opening the dialog and pressing Create is
  refused the same way.
- **Certificates.** Let's Encrypt gives a name five certificates a week. A row whose subdomain was
  used that often in the last seven days, by anyone, is marked, and is still created; pick another
  subdomain to be sure of a certificate. The mark is kept on the batch page. A note above the list
  says when many agents were created this week and certificates for the agents' domain may be slow.
- **An organization's first agent is made with New agent**, which saves the recovery key. Create
  several says so and waits until there is one.
- **Who may use which agent** is not something ControlClaw records. A member's name goes into the
  agent's name and note, and nothing else follows from it.

### How it works

The rows are kept in `agent_batch` and `agent_batch_item`, because a row is queued before its agent
exists and a failed create leaves no agent to hang its state on. Confirm writes them and sends one
Inngest event; `create-agent-batch` (one run at a time for an organization, no retries) creates
each queued row in order by calling `runCreateAgent`, the same function New agent calls. The plan's
limit, the name check, provisioning, the `vm.create` event and the Stripe quantity are read and
done again for each row.

For one of the organization's own templates, Confirm reads and checks the template and keeps that
version on the batch (`agent_batch.template_snapshot`: name, hash and steps, not the files). Each
agent is created with it, as New agent does, and the worker creates a row only while the stored
template still has that hash, because an agent is handed the files only of the version kept with it.

The batch has **one apply grant**. The agents do not exist at Confirm, so the grant is made when
the first one does, and each later agent is added to it (`batch-grant.server.ts`). Only the worker
adds an agent, for the row it is creating, after reading the confirmer's role again. An agent joins
only a grant that lists exactly the template's settings steps; adding never changes what the grant
allows. The grant ends two hours after the last agent was added, so each agent has the same time
as one made alone, and never later than 6 hours 10 minutes after it was made (25 rows at 10
minutes each, plus the last agent's two hours). An agent that this bound would leave less than two
hours (a retry long after) gets a new grant. A row retried by another person gets a grant of that
person's. A grant that was cancelled is never replaced.

Each row's agent is found by its id and never by its name. The id is chosen when the worker takes
the row, written on the row, and given to the create: the agent's row is made with it and the
Hetzner server carries it as the label `cc-vm`. An agent that only has the same name (made by hand
at the same moment) is never kept for the row and never removed.

The `agent-batch-sweep` Vercel Cron job ([`docs/ops/cron.md`](../../../docs/ops/cron.md)) runs every ten minutes and ends a batch whose worker has been quiet for
twenty. The worker says it is alive when it starts a row and every minute while it creates one. The
sweep takes the batch first, in one statement that still requires it to be quiet, and touches its
rows only if that took it; a worker that comes back afterwards finds the batch ended and creates
nothing. A row that was being created is then settled from what exists under its id:

- its agent names a server that Hetzner has: the row is created, and the agent joins the grant;
- its agent names no server (the create was cut off before the server's id was written): Hetzner is
  asked for servers with that id on their label, any found is deleted, then the agent's row is
  removed and the row is marked failed. A server ordered after that has no row to belong to, and
  the create deletes it itself;
- Hetzner cannot be asked, or a server cannot be deleted: nothing is removed, the row keeps the id
  and says its machine could not be checked. Retry does this check again first.

Rows not yet started are marked failed. The bill is aligned afterwards. The same check runs when a
create fails after its agent exists.

The "used several times this week" check counts `vm.create` events by name across all
organizations, because the certificate is for the public name. The number is never shown. The
partial index `event_vm_create_name_idx` serves it.

## Applying a template to an agent that already runs

Owners and admins can apply a template to a running agent from the foot of its Template card, on
the agent's Template tab. This works for an agent created before templates existed, for one created as
Blank, and for one that has another template. Members do not see it.

1. **Apply a template** lists the templates. Blank is not there: it has nothing to apply.
2. **See what would change** asks the agent. Nothing is changed. The agent usually answers in a few
   seconds.
3. The preview says "3 of 9 steps would change" and lists every step with what would happen to it:

   | Row | Meaning |
   | --- | --- |
   | Will be written, added, run, set or scheduled | The step would change something |
   | Already in place, Already set, Already scheduled | Nothing to do |
   | Kept as it is | A file the agent writes itself (`SOUL.md`, `AGENTS.md`) is already there, and is never overwritten. Also a scheduled job the agent already has, when it was paused or its time or message was changed |
   | Set when the agent has a mailbox | A mailbox setting, for an agent with no mailbox yet |
   | Checked when applied | A script step of one of your organization's templates. The agent runs none of that template's scripts before you confirm, so the preview cannot say whether it would change |
   | Could not be checked | The agent or the firewall gave no answer for this step |

   Steps that could not be checked are counted in the heading ("2 steps could not be checked").
   Under the steps is what a person would still do afterwards.
4. **Apply this template** asks for a confirmation code. Your firewall sends a 6-digit code over
   your chat channel, with a line that says what is about to be applied, and the console opens
   the dialog to type it into. With the right code the agent makes the changes, and when it
   reports them the card changes to the new template with each step's result. When nothing would
   change and the agent already has that template, there is no Apply button, only Close.
   See [The confirmation code](#the-confirmation-code).

What to know:

- **It adds and corrects, and removes nothing.** What the previous template set stays: its rules,
  its files, its scheduled jobs. The card names the template the agent has now, when it was applied,
  and the one it had before.
- **Files the agent edits are kept.** The instructions a template brings are written only when the
  agent has no such file. OpenClaw writes its own `AGENTS.md` once an agent has been talked to, so
  on most running agents that file is kept and the template's is not written.
- **The agent's template changes when the agent reports the apply**, not when you confirm. Until
  then the card shows what the agent has, with "Asked the agent to apply …" under it.
- **An apply can be cancelled** until the agent reports it. The confirmation ends at once. If the
  agent had already started, what it changed stays, and if it then reports the run, the card shows
  the new template. A report that comes later than a run could take (45 minutes after the cancel,
  or 80 minutes after the confirm) is refused.
- **Nothing waits for ever.**

  | What | How long | Then |
  | --- | --- | --- |
  | A preview the agent does not answer | 5 minutes | "The agent did not answer", and you can ask again |
  | A preview that was answered | 30 minutes | It can no longer be confirmed; ask again |
  | A confirmation code | 10 minutes, 5 tries | "The code expired" or "Too many wrong codes" on the preview; Apply again sends a new one |
  | A confirmed apply the agent has not picked up | 30 minutes | The agent is no longer told to apply it |
  | A confirmed apply with no report | 75 minutes | "… was not applied", the agent keeps what it had, and you can apply again |
  | A new agent that never reported its first template | 2 hours | "gave no report", and a template can be applied to it |

  The confirmation for an apply lasts those same 75 minutes: 30 to pick it up and 45 to run it.
- **The agent has to be running and up to date.** For an agent whose software is older, the button
  is off and says to press Update.
- **One at a time.** While the agent is applying a template, another cannot be asked for; cancel
  the apply first.
- **The to-do list starts again** for another template. Items the console checks itself (a
  channel, Google, Meetings, a mailbox) are ticked at once when they are already done. Applying
  the same template again keeps what was ticked.

How it works, for the curious:

- The console keeps the request and tells the agent to ask for it (`POST /templates/poke` on the
  agent, which carries nothing). The agent then asks the console, with its own key, what is wanted.
  An agent with nothing to do also asks by itself every 15 minutes, in case that message did not
  arrive: 96 small requests a day for each agent. An agent cannot start a preview or an apply by
  itself, and an answer is taken only for the request the console has on record.
- The agent checks only the steps it alone can see, with `cc-runbook run --check`. The ControlClaw
  settings steps are read by the console.
- What the agent answers is shown and nothing more. Apply issues the grant from the console's own
  copy of the template, for exactly the settings steps the preview showed as "will be set" or "set
  when the agent has a mailbox". A settings step that could not be checked is not in the grant; if
  it turns out to need setting, the card shows Confirm for it afterwards.
- The apply takes the preview in one database statement, so two right codes, or two people,
  make one apply and one grant. Earlier confirmations for the same agent end only after the new
  one exists.

Templates can also be reached over MCP: an app you connected can create agents from a template
and apply one with your code, and an agent can ask for either on Permission requests. See
[`mcp.md`](mcp.md#what-the-app-can-do) and [`mcp.md`](mcp.md#agents-and-templates).

### The confirmation code

A template can run scripts on the agent, so applying one to an agent that already runs is confirmed
the way an update is: with a code that travels over your chat channel and is checked by your
firewall, not by ControlClaw.

What you see:

1. You press **Apply this template**. The card says the firewall is being asked to send a code.
2. A message arrives on the channel of somebody who is set to get codes (Firewall page,
   Confirmation codes). It reads, for example:

   ```
   ControlClaw: Apply your organization's template "sales-assistant" (files 9f2c41d07ab3) to atlas (atlas.acme.ccl.bot)
   Code: 424 242
   3 of 7 steps on the agent would change, 2 run a script. It is filled with a name and a note. They are at the end of this message.
   Expires in 10 minutes. If you did not ask for this, ignore it and check your ControlClaw console.

   Text below came from the ControlClaw console, not from your firewall:
   Name in the template's files: Atlas
   Note: for Anna, sales
   ```

   The console's dialog says the same in one sentence. **If the message says
   something else than what you asked for, do not enter the code.**
3. You type the code. A wrong code counts down (5 tries); the code lasts 10 minutes. Cancel drops
   the code and leaves the preview, so you can apply again.

The message has two parts, and their order is what makes it safe to read.

The first line says what is asked and the code is the second line, so you read what you are
confirming before you reach the code, in a notification too. The code line is always within the
first 600 characters, so an agent on older software, which keeps the first 1000 characters of a
message, never loses it. A message longer than that does not say its texts are "at the end": it
says they follow as far as there is room, and to read them in the console's preview.

If your firewall cannot write a message, it sends no code: the change fails as it does when nobody
can be reached (or goes to your recovery key, for the changes that take one), and the reason is in
the firewall's log.

**Everything down to "Expires in 10 minutes" was written by your firewall**, from fixed words and
from facts it holds or the agent counted. Nothing that anybody typed is in it, and the code is in
it.

| In the first part | Where it comes from |
| --- | --- |
| The template's name | The `name` in the template's own `template.yaml`, as the agent holds it: lower-case letters, digits and dashes only. For one of your organization's templates this is not the name you gave it in the console, which can be changed there |
| `files 9f2c41d07ab3` | The start of the hash of the template's files, the same hash the preview shows as its version |
| The agent's name and the host in brackets | Your firewall's own record of that agent: the short name in its address, and the address it reached it at. A name that is not a plain short name is shown as the agent's id |
| The counts | The agent's own check: how many of the steps carried out on the agent would change, and how many run a script. ControlClaw settings steps are not counted here; the preview lists them |
| The Auto approve rules it adds | Where your firewall keeps the Auto approve rules: the template's Allow rules, which the console sends with the apply. The first part says how many, which kinds of request and for which agent; each rule's name and text were typed by somebody and are in the second part. Your firewall adds them once the code is right |

**Everything under "Text below came from the ControlClaw console" is text your firewall did not
write.** It is last in the message, so whatever it says, it says it there: it cannot pass for the
lines above it.

| In the last part | What it is |
| --- | --- |
| `Name in the template's files` | The agent's name as the template writes it and hands it to its scripts, when it is not the short name above. From the agent, which hashed it with the files |
| `Note` | The agent's note as its preview was filled with it. It is written into the template's files and handed to its scripts |
| `Asked through the app (MCP)` | The name an app gave itself, when the change came through a connected app |

Each of these is on one line, as it was typed: letters, marks, digits, punctuation, symbols and
emoji are kept. What is changed, and the line then ends with "(some characters are not shown)":

- Line breaks, characters that turn text around and characters that are not drawn become a space,
  and any run of spaces and such characters is one space, so a text cannot be padded.
- The joiners and variation selectors that Persian, the Indic scripts and emoji are written with
  are kept where they sit between two letters or emoji. One that joins nothing (at the end of a
  word, after a space) is treated as not drawn. An older way of writing a Malayalam final
  consonant ends in such a joiner and loses it.
- Compatibility forms are shown in their plain form (a full-width letter as the ordinary one).

A line shows at most 300 characters of its text and then says "(and N more characters)". With
many agents under one code, lines that do not fit are counted ("and N more lines that did not
fit"), and the first part then says that not all of them are in the message. The message is always
one message.

The message is sent so that you read exactly what was written. On Telegram it arrives as plain
text: `_x_` is `_x_`, not an x in italics. Slack and WhatsApp cannot switch formatting off, so
there the whole message arrives in a code block, in a fixed-width font. On Slack `<` and `>` are
shown as `‹` and `›`: Slack reads `<!channel>` or `<https://…|text>` as a mention or a link even
in a code block.

Which of your firewall's messages are built this way:

| Message | Its first part |
| --- | --- |
| Applying a template | As above |
| Updating an agent, updating everything, Support access | The firewall's sentence, with each agent named from the firewall's own record |
| Doctor | The firewall's sentence, with the agent from its record; how the session is paid for is in the last part |
| A new browser opening an agent | The agent from the firewall's record, its address, and the kind of browser from a fixed list; the email ControlClaw gives for the person is in the last part |
| Updating the firewall, automatic updates, Team chat | A fixed sentence; nothing in these comes from anywhere else |
| Channels, Drive folders, website logins, meetings, the exit, secrets, model providers, the brain, connected apps, Google, Mac devices, email rules, the emergency stop, web search, webhooks, Tailscale, phone | Not split yet. The sentence that says what is asked is the firewall's, but it holds names that came from the console (a connection's label, an agent's name, a site). It is in the first part, as it always was, on one line and cut at 700 characters |

What the message proves, and what it does not, for one of your organization's templates:

- **It proves** which agent (the host), and that the files about to be applied are exactly the ones
  with that version. The version is the first 12 characters of the hash of the template's files.
- **It does not prove what those files do.** The name in the message is the one inside the
  template's own file, which whoever wrote the template chose. So compare the version: the same 12
  characters are on the Templates page, next to the template, and in the preview under "Version",
  where the scripts and files can be read in full. If they differ, do not enter the code.
- For one of ControlClaw's templates there is nothing to compare: its files came with the agent's
  software.

When no code is asked, and the card says so:

- **Nobody is set to get codes on any channel.** The apply goes through without one, as an update
  does, and the card says "No confirmation code was asked" with a link to the Firewall page. So
  does the line on Activity. Add somebody there and the next apply asks. The preview says this
  before you press Apply: the line under the button reads "Nobody in your organization is approved
  on a chat channel, so no confirmation code can be sent", and pressing Apply applies at once.
- **The agent's software does not ask for one yet.** It works as before, and the card says to
  press Update.
- **Creating an agent from a template**, alone or several at once, asks for no code. The one
  Confirm in the dialog is the confirmation, and the agent applies the template only in its first
  hour (below).
- **Confirm, Set it again and Try again** on the card ask for no code. The first two only change
  ControlClaw settings that can be changed by hand in the console without a code; a template
  cannot hold a setting that needs one. Try again runs a step of the template the agent already
  has, from the files it already holds. If the agent no longer holds them and ControlClaw no
  longer has that version (the template was changed or deleted since), nothing runs and the card
  says so: "The agent did not run the step again: the files of the version of this template it
  applied are no longer available." Apply the template again to bring the agent to its current
  version.

The line under Apply says what pressing it will do, from what your firewall last reported. Your
firewall decides again when it is asked, so if somebody was approved a moment ago a code can still
arrive.

| The line says | What Apply does |
| --- | --- |
| Applying asks for a confirmation code | A code is sent |
| Nobody in your organization is approved on a chat channel | Applies at once, with no code |
| Your firewall's software cannot send one yet | Nothing, until the firewall is updated |
| Your firewall is not answering | Nothing, until it answers |

Your firewall sends codes for one agent at most six times in ten minutes. After that, Apply says
"Too many confirmation codes were asked for this agent in a short time" until the ten minutes have
passed. A code that is already waiting stays good.

When it cannot work:

| What | What you see |
| --- | --- |
| The firewall is stopped or not answering | Apply is refused and says so; nothing is sent |
| The code could not be delivered | "Not applied. Could not reach you on any connected channel …" on the preview. There is no recovery-key fallback for this one: fix the channel and apply again |
| The agent was updated and the firewall was not | "Update your firewall first" |
| The firewall was updated and the agent was not | "Update … first: its software is older than your firewall's and cannot say what a code would confirm." |
| The agent has no such preview any more (another one was asked for, or 45 minutes passed) | "… has no preview waiting to be confirmed. Ask for a new preview." |

| Agent | Firewall | Apply |
| --- | --- | --- |
| Updated | Updated | Code asked, and enforced by the agent |
| Updated | Older | Refused: "Update your firewall first" |
| Older | Any | Works as before, with no code; the card says so |

What the code protects, said plainly:

- **It protects this:** a running agent applies a template only after somebody on your
  organization's channel typed a code for that agent, that preview and those exact files. A
  compromised ControlClaw could ask for an apply, but could not confirm one, could not have the
  message describe another template, other files or another host, and could not have other files
  applied than the ones the message was about. This is checked on the agent, so nothing ControlClaw
  sends can switch it off once the agent is updated.
- **It does not protect this:** the agent's display name in the message; the ControlClaw settings
  steps, which the console carries out itself under its grant (they can only narrow); a person who
  types the code without reading the message; an organization with nobody set to get codes; and
  creating a new agent from a template.

How it works, for the curious:

- The console sends the firewall only the agent's id and the id of the preview
  (`apply.propose`, `rust/bins/mitm-agent/src/core/apply.rs`). Where the agent is, and its name, come
  from the firewall's own record of its agents; an agent it does not know is refused. The firewall
  asks the agent what that preview was of (`GET /apply/pending`), and writes the message from the
  answer. The agent
  answers from the template's own files (`cc-runbook facts`, which runs nothing) and from its own
  check; which steps it checks is read from those files too, not taken from the console.
- After the right code the firewall hands the agent a ticket (`POST /apply/ticket`) for that
  preview and that hash. Each route takes only the firewall's token of its own purpose
  (`apply-read`, `apply-ticket`), and each token is for one request: its method, its path, the
  agent's own host, its body, once (`docs/infrastructure.md`, "Firewall tokens"). The read happens
  before any code, so its token must not be able to hand over the ticket, and cannot: not on the
  ticket route, not a second time, not from another host. The agent runs an apply only
  with a ticket for the same preview, template and hash. A ticket is used once, lasts 30 minutes,
  and ends when another preview is asked for. For a system template the hash is of the folder in
  the agent's release as it is when the apply starts, so an Update in between ends it too.
- An apply the agent holds no ticket for is not run. The agent says so, the card shows "… was not
  applied: this agent asks for a confirmation code and none was given", and from then on the
  console asks that agent's firewall for a code whatever the agent's software report says.
- Three more rules on the agent close the other ways the console could have had a script run:
  - The template named for an agent that has none on record is applied by itself only in the
    **first hour** after the agent was given to its organization, by its born stamp
    (`/etc/controlclaw/born`, `docs/infrastructure.md`): written at the first provisioning or, for
    an agent from the ready pool, at the claim. An agent with no stamp, which is every agent created
    before the stamp existed, is not new. After that it needs a ticket like any
    apply. An agent whose template was held back for older software gets it this way: update it,
    and the card then says the template was not applied while the agent was new; apply it from the
    card, with the code.
  - A **preview of one of your organization's templates runs none of its scripts**. Those steps
    show as "Checked when applied". A system template's scripts came with the agent's software, and
    its preview runs their checks as before.
  - Steps are **run again only from the files that were applied**, whatever files the console
    names for that template now.
  - **The note, name and time zone are part of what was confirmed.** A step can write them into a
    file and a script gets them. The agent hashes them together with the hash of the files, and the
    firewall's ticket names that one hash, so a ticket is for those files filled with that note,
    name and time zone and nothing else. The code message has the name and the note in its last
    part, under the heading for text that did not come from the firewall (the agent hands over the
    first 400 characters of a note, and the message says when there is more). The time zone is covered by the hash and is not in the message: the
    agent takes only a zone's name for it (`Europe/Lisbon`), never other text, and falls back to
    UTC.
  - The apply uses the note, name and time zone the preview was made with, not the ones the
    console sends with the apply, and they are kept with the agent's record of the template. Try
    again, Confirm, Set it again and the periodic check use the kept ones, never a later
    preview's: a preview is filled from a file of its own. So changing an agent's note in the
    console does not reach its files until the template is applied again, with a code.
  - An agent that applied its template before this was added has no note kept with its record. It
    takes the note, name and time zone its last run or check used, once, and keeps them. A preview
    made after its software was updated cannot change them.
- An agent with no firewall cannot be handed a ticket, so it works as before. Every agent created
  in production has one.
- One code can cover several agents that hold the same files (the firewall takes a list, up to
  20, and gives each its own ticket). Applying a template uses it for one agent.
- `startTemplateApply` (`app/(templates)/lib/template-code.server.ts`) is the one way to apply a
  template to a running agent. Anything else that does it, such as approving what an agent asked
  for, calls it and so leads to the same code.

### The agent's own instruction files

A template never overwrites a file the agent already has and that the template only writes when it
is missing (`ifMissing: true`): `SOUL.md`, `AGENTS.md` and the like. So an agent that becomes a
Software factory keeps the instructions it had. The preview lists each such file as "Kept as it
is", with a button, **Review and edit on the agent**.

- The button opens the agent's own Files page in a new tab. Above the file list it shows the files
  the previewed template keeps. Opening one puts the agent's text in a box you can edit and the
  template's text beside it, with **Use the template's text** and **Add the template's text below**.
  **Save to the agent** writes what is in the box. An untouched box means the file stays exactly as
  it is.
- **Where the text travels.** Your browser reads and saves the file straight from and to the agent,
  as everything on the Files page does. The template's text comes from the agent as well, which
  has the template. Neither passes through ControlClaw, which is why this is a page of the agent
  and not a box inside the console. A save shows on Activity like any file you edit there:
  `files.write`, the file's path and its size, never what is in it.
- **"The template's text, as kept on this agent."** The panel shows the copy of the template's text
  the agent keeps for it, in a file the agent's own user can write. It is there to compare and to
  copy from, not a verified copy of the template: the template itself is what Apply runs.
- **Back in the console tab**, the preview asks the agent again and says for each file whether it
  was edited since the preview was first shown. It does so each time you come back, not more often
  than every half minute, and **Check again** asks by hand. The agent tells the console only when
  each file was last written and its size, nothing of what is in it, and it runs none of the
  template's scripts for this. The preview stays as it is, and can be confirmed, while that answer
  is on its way. A preview gets six such looks; they are not counted against what the agent may
  report in an hour, so looking again cannot hold up an apply's own report.
- **Confirm does not wait for it.** Applying and editing are two separate things: the template
  leaves these files alone whichever comes first, so you can edit before or after applying. If one
  fails the other is not affected.
- **A file that changed meanwhile is not overwritten unseen.** If the agent (or someone else) wrote
  the file after you opened it, Save says so and saves nothing. What you typed stays in the box and
  the agent's text as it is now is shown under it; then you choose: overwrite it with yours, or
  take the agent's. A file larger than 1 MB cannot be edited there.
- **Unsaved text is kept while the page is open.** Opening the other file, or closing one, does
  not drop what you typed in it, the row says "Not saved", and leaving or reloading the page asks
  first.
- Owners and admins only: a pass that can only read shows both texts and no Save. The review is
  offered while the preview is: Cancel, Confirm, or the preview growing too old ends it, and the
  agent then drops the copy it kept (after 45 minutes at the latest). An agent whose software predates this shows no button,
  and its files are kept as before. Creating a new agent is unchanged.

## Your organization's own templates

Owners and admins can write templates of their own on the **Templates** page (sidebar, under
Configure). The page has three tabs, Templates, Skills and Shared notes; the last two are pages
of their own ([skills](skills.md), [shared notes](shared-notes.md)). Templates are listed after the five system templates in the New agent dialog and in Apply a
template. Members do not see the Templates tab, the list or the templates: for them the sidebar's Templates
entry opens Skills.

- **Writing one.** New template opens an editor with a `template.yaml` and the files its steps use:
  `files/…` for files a step writes, `scripts/…` for the scripts of a `run` step. The format and the
  step kinds are the same as for a system template (below). **Check** asks the server whether the
  files are a valid template; **Save** stores it. Either answers with every problem, in words.
- **A saved template is never changed.** Its files are fixed and it has a version, a hash of every
  file. To change a template, open it and press **Copy to a new template**. Rename changes only the
  name. Delete removes the template and its files; agents that have it keep what it set up and
  show the name it had.
- **Where it is kept.** In ControlClaw's database, where ControlClaw can read it. Not on your
  firewall. ControlClaw hands the files to the agent you choose the template for. The editor says
  this where you save.
- **No secrets.** Every line of every file is checked, and a file that looks like it holds a
  password, token or key is refused, with the file and the line. A step names the secret it needs
  (`needs: [secret:CRM_TOKEN]`, or a to-do item with `go: add-secret`), and the secret itself goes
  under Secrets, on the firewall.
- **Scripts run commands on the agent**, as the agent's own user. Before anyone creates an agent
  from one of your templates or applies one, the console lists everything in it that runs code on
  the agent or writes a file there, with the template's version: every file under `scripts/` in
  full (also one no step names, since a script can use it), each package a plugin step installs,
  every OpenClaw setting a step changes and every plugin's settings with the value in full (every
  one is marked and counted as able to run a command, such as an MCP server, except a short list
  known not to: how the agent thinks and answers, its time limit and the tools it is denied),
  each skill a file step writes into the workspace (`skills/<name>/`), named as instructions the
  agent then follows,
  each skill a step installs (every file of it in full: its instructions, which the agent then
  follows, the files marked to be run, and the rest, which the instructions can point at),
  each MCP server a step adds (a server that runs a command is marked "runs a command on the
  agent", with the whole command line and its environment entries; one with an address is shown
  with the address and its headers),
  each job a step schedules (when it runs and the whole message: the agent does it by itself, with
  nobody asking), and each
  file a step writes in the workspace with its text (for a line step: the file, the
  pattern and the line). This is shown in the New agent
  dialog, and in Apply a template as soon as the template is picked. That is before See what would
  change, because the preview already runs each step's checking script (`verify`) on the agent.
- **Names.** One name per organization, whatever its capitals, and not the name of one of
  ControlClaw's templates.
- **Members** cannot open the Templates page or read a template's files. On an agent's page they do
  see the Template card: the template's name, its steps' titles and its to-do list.
- **Limits.** 40 files, 64 KB each, 256 KB in all, plain text only (no control characters and
  none that reorder or hide text, in a file or in the name), 50 templates and bundles per organization. A
  bundle's files count toward the limits of each template that uses it.
- **ControlClaw settings steps** follow the same rules as in a system template: the same four
  tools, values that only narrow, and they are made only after an owner or admin confirms (Create,
  or Apply this template). A step the console would never confirm is refused when the template is
  saved.
- **Older agents.** An agent whose software predates this cannot take one of your templates. Apply
  a template lists only the system ones for it and says to press Update under Software. A new
  agent created from one of your templates on such software is not told its template: its card
  says to press Update, the template is applied after that, and its ControlClaw settings steps then
  wait on the card for an owner or admin to confirm (the confirmation given by Create is ended, not
  left open).
  Until it is updated such an agent still takes a system template an owner previews or applies.
  The same goes, one release later, for a template of yours that schedules a job or adds an MCP
  server: an agent whose software predates those two kinds is not handed it, Apply a template does
  not list it for that agent, and the card says to press Update. Your other templates still reach
  that agent.
- **Deleting** a template that is being previewed or applied ends that preview or apply and its
  confirmation.

### Save as template

Owners and admins can make a template from an agent that is already set up: **Save as template**,
at the foot of the Template card on the agent's Template tab. Members do not see it.

The same thing starts from the Templates page: **New template** offers **Blank** (the editor) and
**From an agent**. From an agent lists your organization's agents; pick one and its Save as
template runs right there, with the same dialog, the same draft and the same checks. An agent that
is not running, or whose software is too old, says so in the list and cannot be picked; one that is
being read, or has a draft waiting, says that and opens where it stands.

1. A dialog says exactly what is read and that it comes to ControlClaw. **Read the setup** asks the
   agent.
2. The agent reads a few facts about itself (`cc-runbook capture`, which only reads) and sends
   them. ControlClaw builds a draft from them. This usually takes under a minute.
3. **Open the draft** opens it in the template editor. Nothing is a template until you press Save
   template there. A draft nobody saves is removed after an hour, and Discard removes it at once.

**Who decides what is in a draft.** The agent's own machine cannot be trusted to: an agent can be
misled by something it read, and what it sends could be anything. So the agent sends facts and
ControlClaw builds every step itself.

| In the draft | Where it comes from |
| --- | --- |
| The text of `SOUL.md`, `AGENTS.md`, `HEARTBEAT.md` and of the files of the skills in the workspace (up to 12 files a skill) | The agent. Checked for secrets and hidden characters, and for nothing else. The editor lists these files under "From the agent, not checked by ControlClaw": read them before you save. |
| Which plugins someone installed | The agent names them, and none becomes a step: a plugin is a package that runs inside every agent made from the template, and ControlClaw vouches only for the plugins it installs itself, which need no step. The editor lists each one the agent named, with the whole of where the agent says it comes from, in the "From the agent" box, to add by hand if you trust it. |
| How it thinks and answers by default, its time limit, the tools it is denied | The agent gives the values; ControlClaw accepts only these settings, each with a value of the shape that setting takes. A setting the agent's template sets keeps the template's value, and the difference is listed as left out; the tools the agent also denies are added to the template's list. A value that came from the agent is listed in the "From the agent" box. |
| Its scheduled jobs (at most 20) that are a message to the agent on a cron time or an interval, checked on the agent for anything that looks like a key in the name or the message before they are sent, also the ones the agent scheduled for itself in its conversation with its person: the name, the time, the zone, the message, whether the answer is sent, on or paused. Not the chat it answers in: on an agent made from the template the answer goes to that agent's own conversation | The agent. ControlClaw builds an `openclaw.schedule` step from each and holds it to the rules of every template. The message is the agent's text, checked for secrets and hidden characters. Each such step is listed in the "From the agent" box. A job the agent's template schedules keeps the template's step. |
| Its MCP servers: for each its name, its transport, the scheme and host of its address or the name of its command (the first word of it, without its folder), the names of its options (`-y`, `--region`: one letter after one dash, or a word after two; `-pSECRET` is a value and is not a name), the tools filter, on or off, and the **names** of its headers and environment entries | The agent, and nothing more of a server than that. The rest of an address (its path, what follows a "?" or a "#") and the value of every argument are never copied: a key is as often there as in a header. The draft has `FILL_IN` in their place and says so for each server. A header or an environment entry becomes a `${NAME}` reference, is named in the step's `needs`, and gets a to-do item "Add the secret …"; its value is sent only when it is exactly a reference to a secret. On the agent, a name that still looks like a key is dropped before anything is sent, and a server whose host does is not captured. Whatever an agent sends beyond this is not used. Each such step is listed in the "From the agent" box: a server with a command runs that command on every agent made from the template. |
| The agent's own internet and security rules, a narrowed "edit ControlClaw settings", its mailbox's sending mode | ControlClaw's own data; the Auto approve rules from a firewall that keeps them, as it last said. |
| When the agent has a template: its scripts, its line steps, its settings steps, its plugin, setting and skill steps (a skill with every file of it) and its to-do list | ControlClaw's own copy of that template (a system template's files, or your organization's as that agent was given them), byte for byte. Every step that narrows something is kept as the template has it, whether or not it still holds on this agent. |
| Every step's title and order, and `template.yaml` itself | ControlClaw. |

A skill in the workspace is taken only under a skill's name (lowercase letters, digits and dashes),
never under the name of a skill that comes with every agent, never with a file whose name starts
with a dot, and never into the folder of a skill the agent's template carries: that one stays
ControlClaw's copy. The confirm notice of the saved template names each skill written into the
workspace as instructions the agent then follows.

An instruction file the agent has not changed since its template wrote it stays the template's own
text, with `{{name}}` and `{{note}}` still open for the next agent. One that was changed is the
agent's text, and the draft says so: it may name the agent or its person.

**Never read:** what the agent remembers (`MEMORY.md`, the `memory` folder), what it knows about
its person (`USER.md`), its identity (`IDENTITY.md`), its notes on local tools (`TOOLS.md`),
conversations, channel logins, keys, and the settings of its plugins. A file of that kind that an
agent sends anyway is refused by ControlClaw and named. Links in the workspace are not followed.

**Not used, and named in the draft** under "Left out by ControlClaw": anything the agent sends
beyond those facts (steps, settings, a to-do list of its own), a file outside the list, a file
with a line that looks like a secret or with hidden characters, a setting that is not on the list
or whose value has the wrong shape, a value that differs from the one the agent's template sets, an
internet rule a template's rule cannot express, files past a template's limits, a scheduled job
or an MCP server a template cannot hold (and why), and each MCP server whose header or environment
values were not read. What the agent itself says it did not read is shown apart, as the agent's
words: skills installed outside the workspace; a scheduled job that runs a command or a script,
runs once, sends its answer to a web address, was made in another conversation (a group), or was
made by a plugin or another program, which makes it again by itself; an MCP server that signs in
with OAuth (someone signs in again on the new agent), or whose address has a key in its host.

**What was not read has to be written before you save.** A captured MCP server has `FILL_IN` where
the rest of its address or an argument's value was: write the real thing in the editor. A draft can
hold `FILL_IN`; a template cannot, so Save refuses it and names the step, and a step that still had
one would not be applied. Headers and environment entries are in the draft as `${NAME}`, also one
that was no secret, such as a file path: add the secret under Secrets, or write the plain value in
its place. A header such as `Authorization` loses its `Bearer ` in front: write it back as
`Bearer ${NAME}`. When you fill in, write no key: an address or an argument with a part that looks
like one is refused at Save.

An agent on software that predates this names its scheduled jobs and MCP servers as not read, as
before. The dialog lists them as read only for an agent that reads them.

A draft that still does not pass the check every saved template passes is not kept at all, and the
card says why.

**Limits.** An agent can be asked once a minute and six times an hour. A draft that is waiting is
replaced only when you say so. Drafts older than an hour are removed when the agent next asks, when
its card is drawn, and by a pass every quarter of an hour that also covers an agent that is stopped.

**Where the text goes.** The draft holds the agent's own text, and it comes to ControlClaw because
a template is kept by ControlClaw. The dialog says so before anything is read. The agent sends
only when an owner or admin asked; what it sends by itself, or for another request, is refused.

To check a saved template against the agent it came from, pick it under Apply a template on that
agent: the preview should say nothing would change.

### How one reaches an agent

1. When the template is chosen (Create, or See what would change), the console reads it, checks
   it again by the same rules as when it was saved, and keeps its steps and its hash with that
   agent. The agent's card goes by this copy from then on.
2. The agent is told the template's id and hash when it asks. It fetches the files with its own
   key from `GET /api/vm-agent/template/bundle`. The console answers only for the template that
   agent has, is previewing or is applying, only while the organization still has those exact
   files, and checks them once more before sending. An agent cannot read the organization's other
   templates.
3. On the box, `cc-runbook unpack` checks the files by the runner's own rules, compares their hash
   with the one the agent was told, and only then writes them to a folder. Files with another hash
   are never written or run, and the card says the agent gave no report. Whatever goes wrong with
   the files is reported and the agent goes on: it can still take another template.
4. The run is the same as for a system template (`cc-runbook run … --as <id>`). The agent keeps
   its copy, so its periodic check goes on after the template is deleted. Copies of templates it
   no longer has and is not being asked about are removed.

There is no list of trusted versions on the firewall: ControlClaw vouches for the files it hands
out (owner decision, `docs/plans/agent-templates.md`). What that means if ControlClaw itself were
compromised is in `docs/security-design.md`, "Scope & honest caveats".

## Your organization's bundles

A bundle is a small template for one thing: a tool with its settings, an MCP server, a set of
habits. An organization keeps bundles on the Templates page, in a second list under its templates.
A bundle is used in two ways.

- **In a template.** `uses: [bundles/web-research]` in a template's `template.yaml` names a bundle
  by the `name` in the bundle's own file. The bundle's steps run before the template's, and are
  listed under the bundle's name.
- **On an agent that already runs.** Apply a template also offers the organization's bundles.
  Applying one adds it to the agent and leaves the agent's template as it is.

### Writing one

**New bundle** on the Templates page opens the same editor as a template, with the same checks and
the same limits. A bundle has the same files as a template (`template.yaml`, `README.md`, `files/`,
`scripts/`), and its steps can be of any kind. A bundle cannot use other bundles.

A bundle is known by the `name:` in its `template.yaml`: a template uses it by that name, and an
agent keeps one record under it. So an organization has one bundle per name. A new bundle starts
with the name empty, and saving a second bundle under a name another bundle has is refused.

Like a template, a saved bundle is never changed. To change one, open it, choose **Copy to a new
bundle**, and save the copy under another title with the same `name:` line. Only a copy may share
the name, and that makes it a newer version of the same bundle: the newest version is the one a
template gets when it is saved, and the one an agent's card compares against. The copy has to be
made from the newest version. A copy of an older one is refused, and the message names the newest
(its title, who saved it and when), so one person's version is never put over another's unseen.
Check says which bundle the copy becomes the newer version of.

### A template that uses a bundle

- **Pinned when the template is saved.** Check says which version of each bundle the template would
  be saved with: its title, who saved it and when, and the start of its hash. Save takes exactly
  those versions, also when someone saved a newer one in between; after an edit or another Check
  the newest is looked up again. The console copies the bundle's files into the template
  (under `bundles/<name>/`). The template then never
  changes, whatever happens to the bundle. Files a browser sends under `bundles/` are dropped: the
  copy always comes from the organization's own bundle.
- **A newer version.** The template's page lists the bundles it uses. When a bundle was saved again
  since, the page says "A newer version of this bundle exists". To take it, choose **Copy to a new
  template**: the copy is pinned to the newest version when it is saved.
- **Deleting.** A bundle that a template was saved with cannot be deleted while that template
  exists. Delete the template first.
- **Step ids.** A bundle's steps are named `<bundle>/<step>` (`web-research/habits`) on the card and
  in the report. Two steps with the same id, or two to-do items with the same id, are refused when
  the template is saved.
- **The rules hold for the template and its bundles together.** At most 10 scheduled jobs in all,
  the spacing and the rate of all the jobs, and one job and one MCP server under a name: a template
  and its bundle that both add a server called `docs` are refused when the template is saved.
- **The limits count the bundles' files** (40 files, 256 KB in all). When one is passed, the message
  says how much of it comes from the bundles.
- **What is shown before it runs** is the whole template with its bundles: every script, package,
  file and setting, with the bundle each comes from.

### Applying a bundle to an agent that already runs

In **Apply a template or a bundle** on the agent's Template card, bundles are listed after the
templates. The steps are the same as for a template: See what would change, then Apply, with the
same confirmation code. A bundle's ControlClaw settings steps are confirmed by that same code. The
code message says "bundle", and the code is for exactly that: the agent says with its preview that
this is a bundle beside its template, the firewall's ticket covers it, and an apply that asks for
the other thing (the same files as the agent's template, or a template as a bundle) is refused by
the agent with nothing run.

- **The agent keeps its template.** The card's name, steps and to-do list stay. The bundle appears
  under **Bundles** on the card, with its own steps, when it was applied, and how many of its steps
  still hold. The agent checks a bundle when it checks its template.
- **To-do items** of the bundle join the agent's list.
- **A newer version.** When the bundle was saved again since, the card says so. Applying the newer
  one replaces the older one on the card.
- **To run a step again**, apply the bundle again. The card has no Try again or Confirm button for
  a bundle's steps.
- **Nothing is removed.** There is no way to take a bundle off an agent: applying adds and corrects.
  A template applied later leaves the agent's bundles listed, except a bundle that template uses
  itself: that one is the template's from then on, and is listed with the template's steps.
- **Together with what the agent has.** The limit of 10 jobs, the spacing of jobs, and one job and
  one MCP server under a name hold for the bundle together with the agent's template and its other
  bundles. A bundle that would break them is refused when its preview is asked for, and the message
  names the two steps. The agent's own runner makes the same check from the files it has.
- **A bundle the agent's template already uses** cannot be applied beside it. To bring it to a newer
  version, copy the template to a new one, which takes the newest version, and apply that.
- **An apply the agent could not carry out** (it could not get or run the files) leaves what was
  applied before on the card, with a line that says so.
- **At most 20 bundles** are kept on an agent's card. With a twenty-first, the oldest record goes;
  what that bundle set up stays on the agent.
- **A repair of the template stays.** Applying a bundle does not undo what a Doctor repair changed
  in the agent's template.
- **A new agent** is created from a template, not from a bundle. An agent that asks to create one
  from a bundle is told at once. To give a new agent a bundle, use
  it in the template, or apply it once the agent runs.
- **Older agents.** An agent whose software predates bundles is offered neither a bundle nor a
  template that uses one, and the panel says to press Update under Software first. A new agent
  created from a template that uses a bundle, on a box with older software, is told its template
  once it has been updated.

### How it works

- A bundle is a row of `org_template` with `kind = 'bundle'` (migration 0112). A template that uses
  bundles stores which rows it was pinned to in its summary (`bundles`: name, id, hash).
- The agent is handed one set of files with one hash, as for any template. `cc-runbook` reads
  `bundles/<name>/` inside the template's own folder.
- A preview and an apply of a bundle are marked `beside` in what the agent is told. The agent keeps
  that with its preview, reports it to the firewall (`GET /apply/pending`) and puts it in the hash
  the ticket names, so on an agent with a firewall it is the ticket that says "beside", never the
  apply request. The agent then leaves its own
  record (`applied.json`) alone and writes the bundle to `beside.json`, with the hash and the note,
  name and time zone it was applied with. Its periodic check verifies each bundle from the files
  that were applied and reports it under the bundle's id.
- The console keeps the applied bundles in `vm_config.metadata.templateBundles`, each with the
  version that was applied, its run and its last check. `template` and `templateRun` are not touched.
  A bundle's checks are not counted against the agent's 20 reports an hour; each bundle's check is
  stored at most once every two minutes.
- The agent's feature name is `templates_bundles`. It also says so with each ask
  (`?can=…,templates_bundles`), so a box that was just updated is not held up.

## The folder

```
sales-assistant/
  template.yaml
  README.md          # what this agent is for
  files/             # files the steps copy
  scripts/           # only for steps with no kind of their own
```

```yaml
name: sales-assistant
description: Answers sales questions and keeps HubSpot up to date.
uses: [bundles/web-search]        # bundles run first, in order

steps:
  - id: wiki
    openclaw.plugin: { id: memory-wiki, enabled: true }

  - id: thinking
    openclaw.config: { path: agents.defaults.thinkingDefault, value: medium }

  - id: hubspot-access
    controlclaw.setting:
      tool: egress_create_rule
      values: { matchDomain: api.hubspot.com, effect: allow }

  - id: soul
    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }

  - id: house-rule
    line: { file: RULES.md, match: '^Discounts: ', line: 'Discounts: ask a manager first' }

  - id: hubspot-cli
    run: { apply: scripts/hubspot-apply.sh, verify: scripts/hubspot-verify.sh }
    needs: [secret:HUBSPOT_TOKEN]
    restart: openclaw
```

A full example with every kind is in `packages/templates/examples/sample`.

## Step kinds

| Kind | What it makes true | Fields |
| --- | --- | --- |
| `openclaw.plugin` | A plugin is installed, on or off, and configured | `package` or `id`, `enabled` (default true), `config` |
| `openclaw.config` | A value in OpenClaw's config | `path`, `value` |
| `openclaw.skill` | A skill is installed, and on or off | `name`, `from`, `enabled` (default true) |
| `openclaw.notes` | A set of shared notes is in the agent's notes folder | `set`, `from` (`files/notes/<set>`) |
| `openclaw.schedule` | The agent has a scheduled job of this name | `name`, `cron` or `every`, `timeZone`, `message`, `deliver` (`announce` or `none`), `enabled` (default true) |
| `openclaw.mcp` | The agent has this MCP server | `name`; `url`, `transport`, `headers` or `command`, `args`, `env`; `tools`, `timeout`, `enabled` (default true) |
| `controlclaw.setting` | A ControlClaw setting of this agent | `tool`, `values` |
| `file` | A file has the content of a file in the template | `path`, `from`, `ifMissing`, `mode` |
| `line` | A file has one line | `file`, `match`, `line` |
| `run` | Whatever `verify` tests | `apply`, `verify`, `timeout` (seconds, default 300) |

Every step has an `id`. A step can also have:

- `title`: what the step does, in one line for a person. The console's checklist shows it.
- `needs`: what a person still has to provide, such as `secret:HUBSPOT_TOKEN`. The runner only
  lists these in its report. It does not read or store them.
- `restart: openclaw`: OpenClaw is restarted once, at the end of the run, if this step changed
  something.

Details per kind:

- **`openclaw.config`** cannot write in a part of OpenClaw's config that has a step of its own:
  `mcp` (use `openclaw.mcp`), `cron`, `schedule`, `schedules` and `automations` (`openclaw.schedule`), `plugins`
  (`openclaw.plugin`, whose `config` field sets a plugin's settings) and `skills`
  (`openclaw.skill`), whatever the capitals (`MCP.servers.x`). Through
  `openclaw.config` such a value would pass none of that step's rules.
- **`openclaw.plugin`** and **`openclaw.config`** use OpenClaw's own commands (`openclaw plugins`,
  `openclaw config`). OpenClaw checks every value and refuses what its schema does not allow; the
  step then fails with OpenClaw's message. `package` is an npm name, or `clawhub:<name>`. Give `id`
  when the plugin's id is not the last part of the package name, or alone for a plugin that comes
  with OpenClaw.
- **`openclaw.skill`** installs a skill folder the template carries with `openclaw skills install`,
  and switches it on or off in `skills.entries`. The folder is `files/skills/<name>`, and `from`
  must name it (`from: files/skills/house-style`). Its `SKILL.md` must have the step's `name`, and
  the name cannot be one of the skills every agent gets (`apify-scraping`, `google-account`,
  `agentmail`, `controlclaw` and the five `brain-` skills, see [skills.md](skills.md#skills-that-use-the-brain)). A skill is at most 100 files,
  256 KB a file and 1 MB in all, and holds no links and no secrets. In an organization's own template it is part of the
  template's files, under `files/`, and counts in the template's limits. With `enabled: false` and
  no `from`, the step only switches a skill off, also one that came with OpenClaw. A step with only
  a `name` is a skill from the skills directory: the console will add its folder when it applies a
  template, and run by hand the step fails with "needs the console". The agent uses a new skill in
  its next turn; no restart. A skill that was edited on the agent is kept and reported as "changed
  on this agent, kept"; only a skill that is still exactly what was installed is replaced by a newer
  version. See [Skills](skills.md).
- **`openclaw.schedule`** adds a job to OpenClaw's own scheduler: a `message` the agent is given at
  a `cron` time (five fields, in `timeZone`, or in the zone the agent was created in when left out)
  or `every` so often (`30m`, `2h`, `1d`). Neither may run more often than every 5 minutes:
  `*/2 * * * *` is refused like `every: 2m`. The minutes and hours of a `cron` are numbers, lists,
  ranges and steps. A template schedules at most 10 jobs, and all of them together no more often
  than once every 5 minutes: two jobs that each run every 5 minutes are refused. Two jobs also
  cannot keep running less than 5 minutes from each other: ten jobs at 08:00, or one at 08:00 and
  one at 08:01, are refused, and the message names the two steps. What is compared: two `cron`
  jobs when they can fall on the same day (a weekday job and a weekend job never meet, nor do the
  1st and the 15th), in different named time zones too. Two jobs either side of midnight are
  compared by the days they really fall on: Monday 23:58 and Tuesday 00:01 are refused, Monday 23:58
  and Thursday 00:01 pass. Like the check on command lines, this one is a hint and not a guarantee:
  it reads the common forms of a `cron` line, and the limit of 10 jobs and the rate of all of them
  together are what holds in every case. Not compared: a job in the agent's own zone with one
  in a named zone, and `every` jobs, with a `cron` job or with each other (an interval has no time
  of day; for those only the rate of all the jobs together counts). A job added paused
  (`enabled: false`) is not in the way of another, and still counts as one of the 10. With `deliver: announce` the answer goes
  to the agent's own conversation with its person, on the channel that person last wrote on; with
  `none` it goes nowhere. The job runs apart from that conversation and only its answer is sent
  there. With no channel connected the job runs and nothing is delivered. `name` is one line of
  up to 60 characters ("Weekly report").

  ```yaml
  - id: morning-brief
    openclaw.schedule:
      name: morning-brief
      cron: "0 8 * * *"
      message: "Morning brief: today's calendar and what in the inbox needs an answer."
  ```

  The step adds the job when the agent has none of that name. **A job that is there is kept as it
  is**, also when someone paused it or changed its time or its message; the step then reports "kept
  as it is". No second job is ever made. One thing is corrected on a job that is there: a job that
  should send its answer and is tied to no conversation. OpenClaw 2026.9 runs such a job and then
  refuses to deliver it, every time. That is the brief the Chief of staff's scripts made before this
  kind existed, so on those agents the morning brief never arrived. After an Update the Template
  card says the step does not hold, "the morning brief has no conversation to deliver to", and
  **Try again** there (or the next apply of the template) ties the job to the agent's own
  conversation. Nothing else about the job is touched: its time, its message and whether it is
  paused stay as its person has them. The preview of an apply says "Will be corrected" for it.
  While OpenClaw does not answer
  (it restarts in an agent's first minutes) the step waits up to a minute and a half, then reports
  "could not be checked", never "no job". A job cannot carry a command, a script, a webhook, a
  one-off time, a named chat, a model or a tools list: schedule such a job with a `run` step, which
  is shown as a script. No restart. A template has one job under a name, however the name is
  written: "Daily report" and "daily-report" are the same job, and a second step for it is refused.
- **`openclaw.mcp`** adds an MCP server to OpenClaw's config: an address the agent sends requests to
  and takes tools from (`url`, https only, with `transport: streamable-http` or `sse`, and
  `headers`), or a command OpenClaw starts as the agent's own user (`command`, `args`, `env`).
  `tools` has `include` and `exclude` lists of tool names, `timeout` is seconds for one request.
  `managed: true` with only a `name` gives the agent the organization's own server of that name from
  Integrations: no address or key in the template, the firewall gives it and signs in for it. The
  apply's code message names those servers and its code covers them (an apply that needed no code
  covers them too); with no apply from the console (a new agent applying its template by itself), the
  step fails and says to give it on Integrations. See
  [MCP servers](integrations.md#mcp-servers).

  ```yaml
  - id: crm-tools
    openclaw.mcp:
      name: crm
      url: https://mcp.crm.example.com/mcp
      transport: streamable-http
      headers: { Authorization: "Bearer ${CRM_TOKEN}" }
    needs: [secret:CRM_TOKEN]
  ```

  The address is a server on the internet. Refused: this machine (`localhost`, `127.0.0.1`, `::1`),
  private and link-local ranges in IPv4 and IPv6, the same addresses written inside an IPv6 one
  (`::ffff:10.0.0.2`, NAT64 including its local-use prefix `64:ff9b:1::/48`, 6to4), the test and protocol ranges, multicast, and names that end
  in `.local`, `.internal`, `.lan`, `.home.arpa` or have no dot. **Not caught here:** a public name
  that resolves to a private address; the agent's firewall is what stands between an agent and its
  own network. A header or an `env` value may refer to a secret as `${NAME}`; an address and an
  argument may not. `NAME` is a secret of yours, in capitals. A variable the agent has by itself
  (`OPENCLAW_…`, `CC_…`, `CONTROLCLAW_…`, `AGENTMAIL_…`, `NODE_…`, `HOME`, `PATH`, `ENV`,
  `BASH_ENV` and the like: the names a secret itself cannot have) is refused, so a template cannot
  send the agent's own keys anywhere. **When you save**, ControlClaw asks your firewall which
  secrets you have, and refuses a name that is none of them: add the secret under Secrets first.
  If the firewall does not answer within twelve seconds (two of its beats), the template is not
  saved; try again.
  A secret can be deleted after the save, so the same is asked again:
  - **at a preview**, while the agent looks. The step's row then says "Cannot be applied: you have
    no secret called …";
  - **when you press Apply**, before any code is sent. A missing secret refuses the apply by name.
    If the firewall is silent at that moment, the answer it gave for the preview is taken; with
    neither, Apply says so and nothing is applied. Each of the two waits twelve seconds at most;
  - **when you create an agent** from the template. The dialog names the missing secret. The agent
    is created all the same: its MCP server does not start until the secret is there, and its
    to-do list has "Add the secret …". For an organization's first agent there is no firewall yet,
    and the dialog says the secrets are checked once it exists.
  The step must then name it in
  `needs` (`secret:NAME`), and the secret itself goes under Secrets with that address as its host:
  the agent holds a placeholder, and the firewall puts the value in the header. A value that looks
  like a secret is refused. Only the fields the step names are compared and written; what else the
  server's definition has stays. The step reads the definition from OpenClaw's config file, because
  OpenClaw's own commands print a `${NAME}` already filled in or hide the value. It writes only its
  own fields, as a merge OpenClaw checks (`openclaw config patch`, on standard input): what it read
  is never written back, so a key someone typed into a header is never on a command line. A part
  of an address or an argument that looks like a key is refused (`/s/<key>/mcp`). So is the value of
  an option that takes a credential, however short it is: `--password=x`, `--pw x`, `--auth abc`,
  `--token abc`, `--api-key abc`, a user with a password after `-u`, `--user` or `--login`
  (`--user anna:tiger`), and a header written out with one (`-H 'Authorization: Bearer abc'`). After
  the short options `-p`, `-P`, `-k` and `-t`, which programs use for a password as often as for
  something else, a value is refused unless it is one plain lower-case word that does not name a
  secret: `-P hunter2`, `-p Pa55`, `-p secret` and `-psecret` are refused, `-p prod`, `-t mytable` and
  `-k insecure` pass. What is plainly no
  credential always passes: a number (`-p 8080`, `-p8080`), a path, an address, a word such as
  `stdio`, `none` or `oauth`, and options of their own such as `-print`. **This check is a hint, not
  a guarantee.** It cannot know what a program does with an argument, so a password that is one
  plain word (`-p tiger`) passes. Whoever saves the template reads the command line, and it is shown
  again before a template is applied. A program that needs a credential takes it from
  its environment: `env: { CRM_TOKEN: "${CRM_TOKEN}" }`. OpenClaw checks the definition and refuses a wrong one. The server
  is not started or called while the template is applied. Signing in with OAuth, switching off
  certificate checks and client certificates cannot be set from a template. The agent has the
  server's tools in its next turn; no restart. The name cannot start with `controlclaw-`.

  OpenClaw starts a command server with a cleaned environment. An agent sits behind its firewall, so
  a program that fetches something first, such as `npx -y <package>`, would not trust the firewall's
  certificate there and would hang until OpenClaw gives up on the server (30 seconds, and the agent
  then has none of its tools). The step therefore adds `NODE_EXTRA_CA_CERTS`, the place of that
  certificate, to a command server's `env` on such an agent. Save as template does not capture that
  entry. A server someone added by hand with `openclaw mcp set` does not get it.
- **`file`** and **`line`** write in the agent's workspace, and nowhere else: a plain relative path
  such as `SOUL.md` or `notes/plan.md`. `~/…`, an absolute path, and a path with `..`, `.` or an
  empty part are refused, in every template, and so is a link inside the workspace that leads out
  of it (checked when the step runs). The reason is that the home folder is full of files
  something runs or trusts by itself (`~/.profile`, `~/.bashrc`, `~/.config/systemd`, `~/.npmrc`,
  `~/.gitconfig`, `~/.local/bin`, OpenClaw's own files), and no list of forbidden ones stays
  complete. Anything outside the workspace is a `run` step, which the owner reads as a script.
  Software factory puts `~/.local/bin` on the PATH with such a script.
- **`file`** with `fill: true` replaces `{{note}}`, `{{name}}` and `{{timeZone}}` in the file's text.
  `{{note|the person who set you up}}` gives the words to use when the note is empty. Scripts of a
  `run` step get the same values as `CC_AGENT_NOTE`, `CC_AGENT_NAME` and `CC_AGENT_TIMEZONE`.
- **`file`**: with `ifMissing: true` an existing file is never overwritten. Use it for files the
  agent edits itself, such as `SOUL.md` and `AGENTS.md`. `mode` is written as `644` or `0755`.
  Without it, a source file that can be run stays runnable.
- **`line`**: every line that matches `match` becomes `line`. With no match, `line` is added at the
  end.
- **`run`**: `verify` exits 0 when the outcome is there. If it does not, `apply` runs and `verify`
  runs again. Write `verify` to test the outcome (the tool answers, the file is there), not to
  repeat the command. Scripts run in the template folder with `CC_TEMPLATE_DIR` and `CC_WORKSPACE`
  set. A `verify` that times out or cannot start is a failure; `apply` does not run then.
- **`controlclaw.setting`**: see the next section.

## ControlClaw settings in a template

A `controlclaw.setting` step names a console tool (the names the ControlClaw MCP server uses) and
its values. Four tools can be used:

| Tool | Makes true | Values |
| --- | --- | --- |
| `egress_create_rule` | The agent has an internet access rule | `matchDomain`, `effect` (`allow`, `block` or `ask`; default `allow`), and optionally `matchPath`, `matchMethod`, `priority`, `name` |
| `security_create_rule` | The agent has a security rule | `effect`, `kinds`, and optionally `titleLike`, `titleMatch`, `description`, `priority`, `name` |
| `agent_tools_set_mode` | The agent may do at most this with its own ControlClaw tools | `mode`: `read` or `off`. It can only narrow: an agent that is already narrower is left as it is |
| `email_set_agent_outbound` | The agent's own mailbox sends at most this freely | `mode`: `listed`, `ask` or `block`. Narrowing only: a mailbox that is already as strict or stricter holds, and nothing looser is ever proposed, so no code is sent. With no mailbox the step says "no mailbox yet"; when the agent gets one, the console applies the mode then, if the step was confirmed |

A rule made from a template is on and goes out through the firewall. Other values (a residential
exit, AI review, a tunnel rule) cannot be set from a template; make those in the console. A step
holds when the agent has a rule of its own that matches these values. A rule a person renamed still
counts; one that is switched off, limited to a port or sent through another exit does not.

Where the firewall keeps the Auto approve rules ([Security rules](security-rules.md#auto-approve-rules)),
a `security_create_rule` step is made on the firewall, and its `priority` is not compared (the
firewall's list has an order, no priorities). An Ask or Block rule only narrows and is made at once.
An Allow rule lets more through, so the firewall wants its code: when you apply the template to a
running agent, the apply's code covers it, its message lists the rule, and the firewall adds it once
the code is right. When there is no apply code (an agent created from the template, **Set it again**),
the step waits and says it needs your firewall's code, which you type on Security rules, under Auto
approve.

The setting is always the agent's own. A step cannot name another agent or the whole organization
(`vmId` is refused).

The agent has no key for the console. The read and the change go through the agent's firewall, the
way the agent's own ControlClaw tools do.

- **Reading** (`--check`, `verify`, and the first half of `run`) works when **Agents can edit
  ControlClaw settings** is on Read or above for that agent, or while an apply is confirmed.
  Otherwise the step reports that it cannot be read. One exception: an agent can always read the
  settings steps of the template it was created with, exactly as the template has them. Its regular
  check needs that after the confirmation has ended, and it tells the agent only whether its own
  rule is there.
- **Changing** needs an apply that an owner or admin confirmed. One confirmation covers the whole
  template and every agent it is applied to. It lists each settings step with its values, so the
  agent can make those changes and no others. It lasts 30 minutes (75 for an apply to a running agent: 30 to pick it up and 45 to run it), ends for an agent when its run
  finishes, and stops working if the person who confirmed is removed or is no longer an owner or
  admin. Without one, the step fails with "this change needs an owner to confirm the apply in the
  console. Nothing was changed." and the run stops there.
- **A change is made once per confirmation.** If the rule is deleted, switched off or changed
  after the agent made it, the agent cannot bring it back under the same confirmation. The card
  then says "Changed since the template set it", and an owner or admin can press Set it again.
- **A confirmed apply never replaces a confirmation code.** Tools that need a code cannot be used in
  a template.
- **There is no Apply dialog in the console yet.** Until there is, an apply is confirmed with the
  `templates.confirmApply` procedure; on a dev organization,
  `scripts/dev-template-grant.ts <org> <template> <steps.json>` does it and prints the run id to
  pass as `cc-runbook run <folder> --run-id <id>`.

The runner may make 60 calls a minute to ControlClaw per agent, counted apart from the agent's own
tool calls. Refused calls count too. A changed step takes three. Past the limit the runner waits 20
seconds and asks again, so a template with many settings steps is slow, not broken.

Every call the runner makes is a row on **Activity → MCP** (calls past the limit are not). Confirming an apply, and each setting
it changed, are rows under **Decisions**.

## Running it

On the agent, as the `controlclaw` user:

```bash
cc-runbook run --check <folder>      # what would change; changes nothing
cc-runbook run <folder>              # apply
cc-runbook run <folder> --from <id>  # continue from a step, after a failure
cc-runbook verify <folder>           # check every step; changes nothing
```

For each step the runner reads what is there. If the step already holds, it is `ok`. If not, the
runner applies it and reads again: `changed` if it now holds, `failed` if not. The run stops at the
first failed step and prints the last lines that step wrote, and the command to continue with.

```
changed      house-rule  RULES.md has the line
ok           thinking    agents.defaults.thinkingDefault is set
FAILED       hubspot-cli scripts/hubspot-apply.sh failed: no token

Stopped at step "hubspot-cli". Fix it, then continue with: cc-runbook run . --from hubspot-cli
```

Three more options exist for the run the agent starts by itself, and work by hand too: `--vars
<file>` (a JSON file with the agent's `note` and `name`), `--skip-unconfirmed` (go on past a
ControlClaw setting nobody confirmed and report it as waiting), and `--public` with `--json` (print
only what the console is told).

Exit codes: 0 done, 1 a step failed, 2 `--check` found changes, 64 the template or the command is
wrong, 130 stopped by a signal. `--json` prints the report as JSON.

With `--from`, the steps before it are not run. The report keeps what the last run said about them,
marked as carried, and the result and the count are about this run only.

If the run is stopped (Ctrl-C, a closed SSH session), the runner stops the script in flight with
everything it started, records that step as failed and writes the state file before it exits.

The whole template, and every bundle, is checked before any step runs. A mistake is reported with
the step and the field, and nothing is run:

```
The template has a problem. Nothing was run.
  template: step "thinking": unknown field "valeu" in openclaw.config
```

One step by hand, with the same kinds:

```bash
cc-ensure openclaw.config path=agents.defaults.thinkingDefault value=medium
cc-ensure line file=RULES.md match='^Discounts: ' line='Discounts: ask a manager first'
cc-ensure file path=SOUL.md from=files/SOUL.md ifMissing=true --dir ./sales-assistant
cc-ensure skill name=house-style from=files/skills/house-style --dir ./sales-assistant
cc-ensure skill name=weather enabled=false
cc-ensure schedule name=morning-brief cron='0 8 * * *' message='Morning brief: today, in short.'
cc-ensure mcp name=docs url=https://mcp.example.com/mcp transport=streamable-http
```

## Bundles

A bundle is a template folder that other templates use. `uses: [bundles/web-search]` runs the steps
of `bundles/web-search/template.yaml` before the template's own. The path starts at the template's
own folder when it has a `bundles/` folder (which is how one of an organization's templates
arrives), otherwise at the folder the template folder is in, or at `--bundles <dir>`. A bundle that
several others use runs once. In the report, a bundle's steps are named `<bundle name>/<step id>`.
How an organization keeps bundles in the console is under "Your organization's bundles" above.

## What to know

- **Apply only adds and corrects.** It never removes a plugin, a skill, a config value, a file or a
  line the template does not mention, and it never overwrites a skill the agent changed. For a group
  of config values, only the keys the step names are compared and written.
- **No secrets in a template.** Two checks, on step values and on every line of a file or script.
  First, a known shape anywhere: `sk-…`, a Stripe, AWS, Google, GitHub or Slack key, a signed token
  (JWT), a private key, `Bearer …`, an address with a password in it (`postgres://user:pass@…`,
  `redis://:pass@…`), `curl -u user:pass`, `sshpass -p …`, `--password=…` or `--token …` given to a
  command, and `PGPASSWORD=…`, `MYSQL_PWD=…` or `…_PAT=…`. Second, a name that is about a credential
  (key, secret, token, password, pass, pwd, credential as one of its words) with a value that looks
  like one: at least 12 characters with letters and digits, or long and random-looking. A name
  alone is not enough, so `token: true`, `tokens: 4000`, `credentials: include`, `key: value` and
  data keys such as `primaryKey` or `cacheKey` pass. So does a reference: `${HUBSPOT_TOKEN}`, a
  script's `$HUBSPOT_TOKEN` or `$(cat …)`, and `secret:HUBSPOT_TOKEN` (a secret's name in
  capitals). A short password under such a name (`password: hunter2`) is not caught by this check.
  Name the secret in `needs` instead of writing it.
- **Scripts and files come from the template folder.** A path with `..`, an absolute path, or a
  link that points outside the folder is refused.
- **The state file** is `~/.controlclaw/runbook/<template name>.json` on the agent: each step's
  result, message, last 20 log lines, and the time. `--check` and `verify` do not write it.
- **What a step prints is masked** on the terminal and in the state file: the box's own keys and the
  values in OpenClaw's `.env`, anything like `HUBSPOT_TOKEN=…`, `"apiKey": "…"` or
  `Authorization: Basic …`, and anything with a token's shape. Masking is a net, not a promise: a
  script should not print secrets.
- **Not as root.** `cc-runbook` and `cc-ensure` refuse to run as root; run them as `controlclaw`.
- **A restart that is owed is not lost.** If a step with `restart: openclaw` changed something and
  the run then stopped (a later step failed, or that step's own check did), the restart happens at
  the end of the run that finishes.
- **Comparing config.** For a group of values only the keys the step names are compared, also inside
  a list, in any order. A list must have the same items in the same order.
- **The command for one step is `cc-ensure`, not `cc`.** `cc` is the C compiler on the agent, and
  replacing it would break installing packages that compile code.
- **An existing agent needs Update once** to get `cc-runbook`.

## Testing an agent after a template was applied

After a template is applied, the agent's Template card asks **Test this agent?** An owner or admin
starts the test; nothing is tested by itself. A test checks that the agent works with its template
and reports what it found.

1. Press **Test this agent**. The dialog says what a test does, and you pick what pays for it
   (**Pay with**) and the model. It starts on the smallest Claude model you have: a test reads
   little.
2. **The first time, your firewall asks for a confirmation code.** It sends a 6-digit code over
   your chat channel with a line that says what is tested and with which credential, and the
   console opens the dialog to type it into. Later tests with the same kind of credential and the
   same model vendor ask for none. Your own AI Gateway key and your included tokens are two kinds.
3. The card says "Waiting its turn on your firewall", then "Being tested now". A test takes a few
   minutes, ten at most.
4. The card shows the result: **Works**, **Works, with notes** or **Needs attention**, and one line
   for each thing the test looked at, such as "The agent's model: a problem" or "An installed tool
   (step "Install gh"): a note".
5. **Read the report on your firewall** opens the test's transcript on your firewall, in a browser
   that is already enrolled. Its last line is the report in the test's own words. Members can read
   it too. It is kept seven days; after that the card keeps the result and says the report is
   gone, with no link.

For several agents created together there is one question, on the batch's page: **Test these
agents?** One press and, the first time, one code cover every agent of the batch that has its
template applied. The tests run one after another; each row shows "Test waiting", "Being tested"
or the result, and each agent's page has its own report. One request tests 25 agents at most: for
a larger batch the dialog says how many are tested now and how many are left for a second press,
and that your firewall runs 40 tests a day. An agent the firewall could not test is named on the
card with the reason, and its row says "Not tested".

What to know:

- **Tests run with Claude Code, with an Anthropic key, an AI Gateway key or your included AI
  tokens.** Codex and Pi are not offered, and an OpenAI key or a ChatGPT sign-in cannot pay for a
  test. The reason: what a test reads was written on the agent, and could be written to mislead
  the model. Claude Code is the one coding agent that can be started with no shell and no tool of
  its own, so a misled model has nothing to run. Codex and Pi always keep a shell.
- **It only reads.** The test has one tool with twelve questions: the template's steps and README,
  how each step went and whether it still holds, the agent's health, whether its model answers,
  the names of its plugins, skills and scheduled jobs, single values of a short list of settings,
  whether a file a step names is there, and whether a command is installed.
- **It is shut in.** On your firewall the test has no shell, no files and no network, and it does
  not hold your provider's key: your firewall puts the key on its requests. The session checks
  this itself before the model starts, and the first lines of its transcript say so.
- **What it never reads:** the text of a file in the agent's workspace, a plugin's, channel's or
  MCP server's settings, a setting named like a credential, or what a step's script printed.
- **Where things go.** Your provider receives what the test reads, masked on the agent and again
  on your firewall. The report's sentences stay on your firewall. ControlClaw is told the result
  and, for each finding, which question it came from, which step it is about and whether it is
  fine, a note or a problem. The lines on the card are written by the console from those.
- **Limits.** One test of an agent every ten minutes, and 40 a day for the organization. Past
  that the card says so, and it works again the next day.
- **A test gives way to Doctor.** It waits while a Doctor repair is open, and if you confirm a
  repair while a test runs, the test stops and runs again afterwards.
- **With nobody set to get codes**, no code is asked, as for an update, and the card says so. The
  next test asks once somebody is.
- **The card asks again** when the template was applied since the last test.
- **Nothing waits for ever.** A request your firewall does not answer in three minutes, a code
  nobody types in ten, and a test your firewall stops reporting on (20 minutes while it runs, five
  hours while it waits its turn) each read as not tested, and the test can be asked for again.
- **One request waits for its code at a time.** If someone asks for another test while yours waits
  for its code, yours says a newer request took its place; ask again.

When it cannot be asked for, the card says why: the agent or the firewall needs Update, the
firewall is not answering, or there is no credential Claude Code can use.

On Activity: "Asked for a test of Atlas after its template was applied" and "The test of Atlas
found that it works, with notes".

How it works, for the curious:

- The console sends the firewall the agents' ids, the credential's id and the model
  (`tplcheck.propose`), and the code you type (`tplcheck.confirm`). The firewall asks each agent
  what template it has, writes the code message itself, and runs the tests
  (`rust/bins/mitm-agent/src/integrations/doctor/tplcheck.rs`).
- The result comes back on the firewall's heartbeat (`template_checks`). The console keeps it in
  the agent's own record, with no table of its own, only for agents of the firewall's
  organization, and a finding's step only when the agent's template has that step
  (`app/(templates)/lib/template-check.server.ts`). A field outside the fixed lists drops the
  report, not the heartbeat.
- The same questions by hand on an agent, as `controlclaw`:
  `cc-runbook probe /opt/controlclaw/agent/templates/<id> state` (or `steps`, `readme`, `verify`,
  `plugins`, `skills`, `schedule`, `config <path>`, `file <path>`, `tool <name>`).
- An existing agent and its firewall need Update once. Design and what a compromised ControlClaw
  could do with it: `docs/security-design.md`, "Final check".

## Letting an AI write the rest of a template

Save as template reads what ControlClaw can vouch for: the instruction files, the workspace's
skills, a short list of OpenClaw settings, scheduled jobs, MCP servers, and the agent's own rules.
It cannot read a tool somebody installed by hand, a plugin's settings or a skill outside the
workspace. For those, a coding agent can read the agent and write the steps.

1. Press **Save as template** on the agent's Template card. In the dialog, choose **Also let an AI
   write the steps ControlClaw cannot read**. The agent's Doctor tab opens.
2. Pick the coding agent, what pays for it and the model, then **Start the capture session**.
3. Your firewall sends a 6-digit code over your chat channel, with a line like
   `Let Claude Code read the agent Atlas with root access to write a template from it, for up to 1 hour`.
   Type the code into the console.
4. The session starts by itself. Open the chat to follow it. It ends after one hour or when you
   stop it.
5. When it ends, the chat page on your firewall shows a **Draft** panel: every file the session
   wrote, in full, and for each step whether it held on the agent. Read them.
6. Press **Send the draft to ControlClaw**. ControlClaw asks the agent for its setup, as Save as
   template does, makes its own draft, and adds the session's steps after its own.
7. On the Template card, **Open the draft**. The editor shows what came from the session under
   **From a capture session, not checked by ControlClaw**. Change what you want, then **Save
   template**. A draft nobody saves is removed after an hour.

### What to know

- **The session has root access to the agent**, like any Doctor session: a code for every session,
  the transcript kept on your firewall for seven days, a Stop button. It can use any coding agent
  Doctor offers.
- **It is told to change nothing and to copy no secret.** That is an instruction to a model with
  root access. Nothing enforces it. Read the transcript if you want to know what it did.
- **Your AI provider receives what the session reads.** ControlClaw receives nothing until you
  press Send, and then only the files in the Draft panel.
- **Somebody must be approved on a chat channel.** The recovery key is not used for this.
- **ControlClaw's own steps always win, however the session writes a thing.** Not taken from the
  session: a step with a name the draft has; an OpenClaw setting the draft sets, or a part or the
  whole of it; a step that writes a file the draft writes, or into a skill it installs; a skill,
  plugin, MCP server or job the draft has, under any name of step; a file the draft has, or one
  placed in a folder the draft installs; and a step that uses a file that was not taken. A
  ControlClaw setting (an internet rule, a security rule) never comes from a session. The editor
  lists each thing it did not take, with the reason.
- **A script is still a script.** A step of the session that runs a script can do anything on an
  agent the template is applied to. The editor shows every file of the session in full before you
  save: read them.
- **A draft that is waiting is not replaced by itself.** If ControlClaw already has a draft of the
  agent, or is making one, Send says so and offers **Replace the draft that is waiting**. An agent
  gives at most six drafts an hour, counted together with Save as template.
- **After your firewall restarts, a session's draft can no longer be sent.** The keys the session
  used were only in the firewall's memory, so it cannot check the files against them. Start a new
  session. The same holds for a repair's proposed update.
- **"Held on the agent" is the session's word.** It protects against a mistaken model, not a
  misled one. The agent it read is one an email or a web page may have misled.
- **A draft with a secret is refused, not masked**, by the agent, by the firewall (when it reads
  the draft and again at Send) and by ControlClaw. The panel says which file and line.
- **Never taken:** `MEMORY.md`, the `memory` folder, `USER.md`, `IDENTITY.md`, `TOOLS.md`,
  conversations and logins. A draft that holds one of them, or a step that writes one, is refused
  by the agent, by the firewall and by ControlClaw.
- **"Held on the agent" comes from the session's own check.** Nothing the session wrote is run
  after it ended. If a file changed after its last check, the draft says nothing about the steps.
- **Nothing is a template until you save it,** and a saved template reaches an agent only when you
  apply it there, with its own confirmation.
- **An existing agent and its firewall need Update once.** Until then the Doctor tab says which.

### How it works

- The console sends the firewall `doctor.propose` with `kind: "template-capture"`. The firewall asks
  the agent where a session writes (`GET /templates/capture/facts`, token purpose
  `template-capture`) and writes the code message and the first message itself
  (`rust/bins/mitm-agent/src/integrations/doctor/capture.rs`).
- On the agent, `cc-runbook capture-folder --session <id>` makes an empty
  `~/.controlclaw/capture/<id>/` and removes whatever was under `capture/` before.
  `cc-runbook capture-pack --session <id>` checks the folder as a template and for secrets, runs
  no script, and says whether each step held when the session last ran `cc-runbook verify` on the
  folder (`packages/templates/src/capture-session.ts`).
- When the session ends the firewall asks the agent `POST /templates/capture/done`, checks the pack
  again and keeps it with the transcript. **Send** posts it to
  `/api/vm-agent/template-capture-draft`.
- That route reads the pack as text from a stranger (strict form, a template's limits, the
  organization from the firewall's token, an ended capture session of that agent, the loader's
  checks). It keeps the pack with the agent and asks the agent for its facts; the draft is then
  built by `buildDraft` with the session's steps merged in: `mergeCaptureSession`
  (`packages/templates/src/capture-merge.ts`) decides which may be added, by what each step touches,
  and `mergeSession` in `template-capture.server.ts` adds them one by one. No table: the draft lives with the agent for an hour.
- Every state is on `/demo/template-capture-session`. Design: `docs/security-design.md`,
  "Template capture".

## Repairing a failed step with Doctor

When applying a template stops at a step, the Template card shows the step and **Try again**. An
owner or admin also gets **Let Doctor fix this step**: a coding agent finds out why the step fails
on this agent, changes the step's script and runs the step again.

1. Press **Let Doctor fix this step**. The agent's Doctor tab opens with the step named. Pick the
   coding agent, what pays for it and the model, then **Start repair of this step**.
2. Your firewall sends a 6-digit code over your chat channel, with a line that names the step, the
   template and the version of its files as the agent has them, for example
   `Let Claude Code repair step "hubspot-cli" of template "sales-assistant" (files 9f2c41d07ab3) on the agent Atlas with root access for up to 1 hour`.
   Type the code into the console.
3. The repair starts by itself: you do not have to describe the problem. Open the chat to follow
   it or to answer the coding agent. The session ends after one hour or when you stop it.
4. When it ends, the agent checks the template's steps again. If the step holds now, the card shows
   **Repaired on this agent** and the step is no longer failed.
5. The chat page on your firewall shows a **Proposed update** panel: the files the repair changed,
   compared with the template's. **Send to ControlClaw** keeps that change as a proposal on the
   Templates page. Nothing is sent unless you press it.
6. On the Templates page, under **Proposed updates**, open the proposal to read the change.
   **Copy to a new template with this change** opens the editor on the template's files with the
   change in them. Check it and save it like any template, then apply the new template to the
   agents that should have it.

### What to know

- **The repair has root access to the agent**, like any Doctor session: the same code for every
  session, the same seven-day transcript on your firewall, the same Stop button. A repair of a step
  is shorter (one hour) and starts with a message your firewall wrote.
- **Somebody must be approved on a chat channel.** With nobody to send the code to, the firewall
  refuses and says so. The recovery key is not used for this kind of repair.
- **Only a step that failed can be repaired, and the agent says which.** Your firewall asks the
  agent which steps failed before it sends a code. If the step you pressed the button on is not
  one of them, it refuses and no code is sent.
- **The change stays on that one agent.** The coding agent edits a copy of the template's files on
  the agent, and that agent runs and checks the repaired step from the copy from then on. The
  template in ControlClaw and every other agent are as they were. Applying the template to the
  agent again puts the template's own scripts back and removes the copy.
- **Every repair starts from a fresh copy.** A copy left on the agent from before the session is
  removed first, so what a repair proposes is what was written during that repair.
- **An update of the agent can end a repair.** When an update ships other files for the template,
  the copy was made from files the template no longer has. The agent stops using it and runs the
  template's own scripts again; the **Repaired on this agent** line goes and Activity says why.
- **A proposal says which steps its files belong to.** ControlClaw works that out from its own
  copy of the template. A changed file that the repaired step does not use is marked **Not a file
  of the repaired step**: read it with extra care.
- **The list of steps cannot change.** A repair may change the scripts and files a step uses. It
  may not change `template.yaml`: a copy whose `template.yaml` differs is not used at all.
- **A proposal is never applied by itself.** It is text for you to read. Copying it makes a new
  template, which goes through the same check and the same save as one you typed, and reaches an
  agent only when you apply it there with its own confirmation.
- **A coding agent wrote the changed files.** Read them before you save a copy. On the firewall's
  page and in the console they are shown as plain text, never as a page.
- **A change that holds a secret is refused, not masked.** The agent refuses a changed file that
  holds one of its own secrets (its key files, and the keys in OpenClaw's `.env`, auth profiles,
  credential files and plugin settings) or a line that looks like a key or a password; the firewall
  refuses one that holds anything it keeps secret, in plain, base64 or URL-encoded form, when it
  reads the change and again when you press Send; ControlClaw runs the template's own secret check
  on every line. The panel then says which file and line, and
  there is no Send button. Refer to a secret as `${NAME}` instead.
- **A proposal is kept for 30 days**, and an organization keeps at most 30 at a time. Delete one
  you do not want.
- **A ControlClaw settings step is not repaired this way.** Use **Confirm** or **Set it again** on
  the card. A step that belongs to a shared set of steps is not repaired this way either: start
  Doctor without a step.
- **One of ControlClaw's own templates** can be repaired too. Its proposal is copied into a
  template of your organization's own. If the agent's release has an older copy of that template
  than ControlClaw has now, the proposal is refused: update the agent and apply the template again
  first.
- **An existing agent and its firewall need Update once.** Until then the Doctor tab says which of
  the two to update.

### How it works

- The console sends the firewall `doctor.propose` with the agent, `kind: "template-repair"` and the
  step id (`app/(doctor)/lib/doctor.server.ts`). Nothing else about the template travels with it.
- The firewall asks the agent `GET /templates/repair/facts` (`rust/bins/vm-agent/src/platform/templates.rs`,
  the firewall's token of purpose `template-repair`): the template, the hash of its files, and the
  steps that failed in the last run. It writes the code message and the first message from that
  answer (`rust/bins/mitm-agent/src/integrations/doctor/repair.rs`), and the session is an ordinary agent repair
  from there (`doctor.ts`).
- On the agent, `cc-runbook repair <template folder> --session <id>` makes the copy at
  `~/.controlclaw/runbook/repair/<template>/`, with a record beside it (`<template>.json`: the hash
  of the files it was copied from, and the session). A copy whose record names other files than the
  template has now, or no record, is not used. `cc-runbook pack --session <id>` gives only the copy
  that session made. And `cc-runbook run <folder> --from <step> --repairs`
  runs with the files of the copy for the steps whose files differ
  (`packages/templates/src/repair.ts`). The agent's own runs and checks pass `--repairs` too.
- When the session ends the firewall asks the agent `POST /templates/repair/done`. The agent checks
  its steps again, reports them to the console with the session's id and the ids of the repaired
  steps (`kind: "repair"`; taken only for a repair the console has on record for that agent), and
  answers with `cc-runbook pack`: the changed files, or why they cannot be proposed.
- The firewall checks the pack again and keeps it with the transcript, encrypted. **Send to
  ControlClaw** posts it to `/api/vm-agent/template-proposal`
  (`app/(templates)/api/vm-agent/template-proposal/route.ts`).
- That route reads the pack as text from a stranger (`template-proposal.schema.ts`,
  `template-proposal.server.ts`): a strict form with no unknown field, a template's size limits,
  the organization taken from the firewall's own token and from nothing in the body, a session that
  is a template repair of that organization and has ended, the template's files here being the ones
  the repair started from, and the template with the change in it passing the same check as one an
  owner types. The other side of the comparison is ControlClaw's own copy of the template, never
  what the agent said it had, and so is which steps each file belongs to. Proposals are in the
  `template_proposal` table; the quarter-hourly sweep removes those past their 30 days.
- Every state of the card, the Doctor form, the list and a proposal is on `/demo/template-repair`.
- Design and what a compromised ControlClaw or a compromised agent could do with it:
  `docs/security-design.md`, "Template repair".

## How it works

- System templates are in `packages/templates/system/<id>/`. `scripts/deploy-vm-agent.sh` copies
  them into the vm-agent bundle, so an agent has them at `/opt/controlclaw/agent/templates/` in the
  same release as the runner. The console reads their steps from
  `apps/saas/lib/templates/system.generated.json`; after changing a template run
  `pnpm --filter @controlclaw/templates build:index` (a test fails when it is out of date).
  `example` and `example-failing` are for tests and dev pairs: the console refuses them in
  production, and `deploy-vm-agent.sh` leaves them out of a release bundle
  (`scripts/dev-stage-bundles.sh` puts them in).
- On the agent: `rust/bins/vm-agent/src/platform/templates.rs`. It asks `GET /api/vm-agent/template`, runs
  `cc-runbook run … --skip-unconfirmed --json --public`, and posts the result to the same address.
  Asking, not being told, is what makes it work for an agent taken from the ready pool.
- On the control plane: `app/(templates)/lib/template-run.server.ts`. The choice, the note, the
  grant's id and the report are in `vm_config.metadata`; there is no table for them.
  `dev:test-org up --template=<id> --note=<text>` creates a dev agent from a template.

- Grants that ended more than a week ago are deleted when the organization confirms another apply.
- The grant: `app/(templates)/lib/apply-grant.server.ts` (table `template_apply_grant`), the two
  tools' checks in `setting-tools.server.ts`, and `setting_read` / `setting_apply` /
  `setting_finish` on the agent MCP (`lib/mcp/agent-server.ts`). Those three are offered only to a
  call that names one, so the agent's model never sees them in its tool list. Test:
  `app/(templates)/lib/apply-grant.e2e.test.ts`.
- `packages/templates`: the schema (`src/schema.ts`, no box code, so the console can use it later),
  the loader, the kinds (`src/kinds/`) and the runner (`src/runner.ts`).
- The vm-agent build bundles it as `dist/cc-runbook.js`. The Ansible role installs
  `/usr/local/bin/cc-runbook` and `/usr/local/bin/cc-ensure` on agent boxes.
- Tests: `pnpm --filter @controlclaw/templates test`.
