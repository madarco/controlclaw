# Brain: one shared memory for the organization

The brain is a place your agents keep what they learn. Each agent can search it and save to it, so a
fact one agent picks up in a chat on Monday is there for another agent on Tuesday. It runs
[GBrain](https://github.com/garrytan/gbrain) on a machine of its own, next to your firewall.

The design, and what comes after this first version, is in
[`docs/plans/gbrain.md`](../../../../docs/plans/gbrain.md).

## What you can do today

The Brain page is **Brain** in the console sidebar (`/dashboard/brain`). Once the brain exists, the
top of the page says how many pages it holds, how many agents are connected and when one last saved
something. Under it are three tabs: **Overview** (below), **Agents** (the connected apps: your agents
and the outside AI apps that use it, what each searched and saved in the last 30 days, and when each
last used it) and **Settings** (size, software, backups, the
encrypted disk, Delete). Old links to `#disk` and `#backups` open Settings.

- **Create it.** Pick a size and press Create brain. The machine takes about five minutes to set up;
  the page shows each step while it does. Small is enough for tens of thousands of pages. During the
  free trial this ends the trial, and the page asks first (see Who can do what).
- **See whether it is up**, and Start, Stop or Restart it. The arrow next to Restart has **Hard
  reboot**, which reboots the brain's server at Hetzner when Restart does not help. Nothing is
  deleted; agents cannot use the brain for a minute or two.
- **Read and correct it.** Pages opens the brain's own pages: what is in it, page by page, what it
  learned lately, a question box, import and export. See [The brain's pages](#the-brains-pages).
- **Open GBrain's admin page.** **GBrain admin**, in the **…** menu next to Restart, signs you in
  to GBrain's own admin page in a new tab: its settings, and what your agents have been doing with
  it.
- **Open its disk** if it ever comes up locked, with the recovery key you had when the brain was
  created, the same way as an agent's or your firewall's. A recovery key you made later does not
  open a brain that was created before it.
- **Choose which agents use it**, on the Agents tab. Each agent has a switch, and
  once it is on, a choice of **Read and write** or **Read only**.
- **Let agents save what they learn by themselves**, with **Save what it learns automatically** under
  each Read and write agent ([below](#saving-what-it-learns-automatically)).
- **Choose the brain's model**, on the Settings tab ([below](#the-brains-model)).
- **Back it up**, and put a backup back, under Backups. It is backed up every day with your agents
  when backups are on.
- **Update it**, when a newer version is available. Like an agent's update, it needs a code.
- **Change its size**, on the Settings tab. The brain is back a few minutes later, and its server is
  billed at the new size from then on. The dialog shows how much the bill goes up or down before you confirm.
- **Delete it**, by typing its name. A final backup is taken first.

## The brain's pages

**Pages** on the Brain page opens pages the brain serves itself, in a new tab, with the same look
as an agent's Files page. They show and change everything in the brain, so only owners and admins
can open them, and nothing on them passes through ControlClaw: the browser talks to the brain
directly. The sidebar has five pages, and GBrain's own admin page last.

- **Pages.** How many pages the brain holds, as one bar coloured by kind, with a button per kind
  (People, Companies, Meetings, …) that shows only that kind. Below it, every page newest first,
  grouped into Today, This week and Earlier, or found by name and by the words in it (press `/` to
  search). Open a page to read it: its kind, when it last changed, the details at its top (role,
  company, email: whatever the agent wrote there), its text with each link to another page drawn
  in that page's colour, and beside it the page's dated entries, the pages that link to it, the
  pages it links to, and how many times it changed in each of the last 14 weeks. **Copy link**
  copies a link to the page that opens for anyone signed in to these pages. Press **Edit** to
  correct it, and **Save**. The save goes through GBrain like an agent's, so its links and search
  follow within a moment. If an agent changed the page while you were editing, you are asked
  before anything is overwritten.
- **Lately.** What the brain learned in the last 7, 14, 30 or 60 days: how many pages changed and
  facts were saved (with a line per day), which kinds of page changed, how many people were
  touched, a chart of each day's changes by kind with the facts as a dashed line, the pages with
  the most facts saved (**Most talked about**), and then day by day the pages that changed and the
  facts saved. **People** lists the people in the brain; pick one to see their summary, dated
  entries, facts, and the pages that mention them.
- **Ask.** Type a question; the brain answers from its pages and lists the pages it used, each
  with its kind and opening words. Each answer says how long it took and what it cost; it uses
  your plan's included AI (usually a cent or two). Ask does not work while your organization is
  stopped from the emergency stop, or when the included AI is used up. Answers are not kept: they
  stay in that tab.
- **Import.** Add pages from a zip of Markdown files, such as an Obsidian vault or a Notion export
  (choose Markdown and CSV when exporting from Notion). Up to 100 MB per zip, 20,000 files and
  512 MB once unpacked. Folders become part of each page's name; pictures and other files are left
  out. The page shows the upload and then how many pages are in. The import goes on if you close
  the tab. Making the new pages searchable by meaning uses the included AI: about 5 cents for
  1,000 pages. Importing the same zip again updates the pages it added before.
- **Export.** Download the whole brain as a zip of Markdown: one file per page, in folders by kind,
  with each page's details at the top. It comes straight from the brain to your browser.

What ControlClaw learns: on the **Brain** tab of Activity, "ana@example.com edited a page on the
brain", "… imported a zip into the brain (240 pages)" or "… exported the brain", with the time.
Never which page, what it said, the question asked, or what was in a zip.

Things worth knowing:

- A brain from before this version has no **Pages**, only **GBrain admin** in the **…** menu. Press
  Update on its Settings tab to get **Pages**.
- The sign-in is the same as GBrain admin's: it lasts 12 hours, and after that you press **Pages** again.
- A kind has the same colour here and on the Brain page's Overview. A page's colour in a link is
  guessed from its folder (`people/`, `companies/`, …) until the page itself is opened.
- The pages do not say which agent saved a page or a fact. GBrain keeps the token that wrote it,
  which these pages cannot read, and the brain does not know the agents' names. The list has no
  excerpt for each page either (GBrain's list has none); a search shows the words that matched.
- Lately counts at most the latest 500 changed pages and 100 facts, and says so when there were
  more. A page's changes are counted from the last 100 versions GBrain kept.
- A page an agent wrote is shown as the agent wrote it. A person's edit is saved the way an agent's
  save is; GBrain does not tell them apart.
- Imported `[[links]]` between pages are worked out after the import, without AI. A link to a bare
  name (`[[Bob Jones]]`) only joins a page whose name is exactly that.
- One export and one import at a time, and one question at a time.

### How it works

- The pages are the brain's vm-agent (`rust/bins/vm-agent/src/gbrain/pages`) and one page bundle,
  `app/(brain)/box/brain-main.tsx`, built with the Files page by `scripts/build-box-files.mjs`.
  The demo is `/demo/brain-pages`.
- The console's **Pages** button is the same sign-in as GBrain admin with the firewall's `files`
  destination; the brain lands that ticket on `/__cc/brain` instead of GBrain's admin page. The
  firewall did not change.
- The vm-agent reads and writes through GBrain's MCP on loopback with a token of its own,
  `controlclaw-pages`, which a root helper mints (`cc-gbrain-pages`, Ansible `gbrain-pages.yml`).
  Export, import and the cost of an answer go through the same helper, because they need GBrain's
  env file. The token never leaves the brain.
- GBrain quotes what agents wrote for remote readers (so a model does not take it as
  instructions). The pages take that quoting off before showing or editing a page.
- The side panel of a page (`/related`) is three bounded GBrain reads at once: `get_backlinks`
  (30 pages), `get_versions` (100 versions, times only) and `get_timeline` (20 entries). An answer's
  sources are read with `get_page` (the first 8) for their title, kind and opening words. Everything
  else on Lately and the page (the stats, the chart, the details, the links out) is worked out in
  the browser from what it already has. Nothing new leaves the brain.
- The cost of an answer is GBrain's own estimate; when GBrain cannot price the model, it is what
  GBrain logged for its model calls while answering, which can include another call made in the
  same seconds.
- The brain reports `brain_pages` in its software when it serves them; the console shows the
  button only then.

## The Overview tab

- **Searches today** and **Saved today**, with the last 24 hours as a line and the change against
  yesterday at the same time. A search is any of GBrain's search operations (`search`, `query`,
  `recall` and a few more); a save is any write (`put_page`, `add_link`, `add_tag`, and so on). A save
  that failed is not counted.
- **Answer time**: the median time of today's searches.
- **Disk**: how much of the brain's encrypted disk, where its database and pages are, is used.
- **What it knows**: the brain's pages by GBrain's own kind (People, Companies, Meetings, …). Kinds
  under 1% are put together in Other. Click a tile to filter the feed beside it.
- **Just learned**: "notetaker saved 3 times" (an agent's saves, grouped per quarter hour) and "+4
  Meetings, +2 People" (how the counts per kind moved since the count before). A filtered feed shows
  only the second kind of line.
- **Memory over 30 days**: pages at the end of each day (the line) and saves per day (the bars).

What reaches ControlClaw for this is numbers and kind names only. The brain's machine reads GBrain's
own stats every 15 minutes (the page count, the pages per kind, and its disk) and
sends them with its activity. No page text, title or search reaches the console. Kinds are sent by
name only when they are one of GBrain's own built-in kinds (person, company, meeting, note, …): a
page's kind is written by the agent that saved it, so any other name is counted in Other. The page counts
update every 15 minutes, the calls within about a minute.

Things worth knowing:

- A brain that has just been created says "counting pages" until its first count, within 15 minutes
  of starting. The 30-day line starts on the day of the first count.
- The counts come from GBrain's admin stats over the machine's own loopback, with the same admin
  sign-in the activity feed uses. They count the whole brain, whatever each agent's access is.
- A GBrain update can rename an operation or a kind. A kind with no friendly name shows its own
  name; an operation in no list is counted in neither card (`packages/console-ui/src/lib/brain-stats.ts` lists them, and a DB
  test fails on one it does not know).
- 15-minute counts are kept for 7 days, then one per day for a year.

## Connecting an agent

Turning an agent on sends you a six-digit code, the same way connecting a channel does. The message
comes from your firewall over one of your agents' channels and says which agent is being connected.
Type the code on the Brain page and the agent can use the brain within a minute; its assistant
restarts once to pick it up.

Some things work without a code, because they only take access away:

- turning an agent off,
- moving an agent from Read and write to Read only,
- deleting an agent, which disconnects it first.

Moving an agent from Read only back to Read and write needs a code again.

A connected agent sees everything the other connected agents saved. That is the point of the brain,
and it is why connecting one is a confirmed change: an agent you would not trust with your other
agents' notes should stay off.

An agent can be connected only if it was created with a firewall, and only while it is running. If
your organization has nobody approved on any channel yet, the first connection goes through without
a code, as other first changes do.

## Saving what it learns automatically

An agent connected with **Read and write** saves what it learned without being told to. It is on for
every Read and write agent, and each one has its own switch on the Agents tab: **Save what it learns
automatically**. Turning it off or on needs no code. A Read only agent cannot save, so it has no switch.

- **After a conversation.** When a conversation has been quiet for 30 minutes, or someone starts a new
  one with `/new` or `/reset`, the agent reads it back once and saves what is worth keeping.
- **After a meeting**, once the meeting's notes are written. It reads the notes, not the transcript.
- **What it saves** is a short summary page in the brain's own kinds: a person, a company, a meeting, a
  project. It searches the brain first and adds to the page that is already there rather than writing a
  second one. It never saves the conversation or the transcript, and never passwords, keys or codes.
  When nothing new was said, it saves nothing.
- **What it costs.** Each save is one short run of the agent on its own model, like a message it
  answers. Nobody gets a reply from it.
- **When it does not run.** Not for Read only agents, not while the switch is off, and not while the
  agent or your organization is stopped from the emergency stop. Turning the switch off also throws away
  what was waiting to be saved.

Things worth knowing:

- Until a conversation is saved, the turns waiting for it are kept on the agent's own encrypted disk,
  for at most six hours after it went quiet. Nothing of it reaches ControlClaw.
- Two agents can save the same person on the same day. The agent looks for the page first, and the
  nightly run merges facts that say the same thing; a second page with a slightly different name can
  still happen.
- A save that could not start (the agent was restarting, for example) is tried again every minute for
  six hours.

## The nightly run

Once a night, between 2 and 5 in the morning, the brain tidies itself and learns from what was saved
during the day:

- **Facts.** It reads every page saved since the night before and pulls out the facts in it: who works
  where, what was decided, who promised what. Long conversation and meeting pages are read whole.
- **Old facts retired.** When a newer fact replaces an older one, the older one is marked as ended
  instead of both being true. For jobs and similar relationships this needs a date: "left Acme and
  joined Widget Co in September" ends the Acme job on that date. Two jobs with no date to tell them
  apart both stay; the brain never guesses a date.
- **Long pages.** A long page, such as a transcript or a long document, is also cut into short pages of
  one idea each, so a search finds the part that matters. The long page stays.
- **Merging.** Facts that say the same thing are merged.

Each night shows in Activity with what it did and what it cost, for example "Nightly run: 382 facts
found, 43 short pages from long ones · $0.18 in 177 model calls".

### What a night costs

Measured on a real brain on GPT-5.6 Luna, 2026-11-19 (T-217):

| Night | Pages in the brain | What it did | Time | Cost |
| --- | --- | --- | --- | --- |
| An ordinary night, 40 pages saved that day | 1,180 | 382 facts found, 43 short pages from long ones | 19 min | $0.18 in 177 model calls |
| The first night after this change, everything saved before it to read | 1,004 | 752 facts found, every page indexed, 243 short pages | 39 min | $0.36 |
| The second night, the rest of that | 1,004 | 2,200 facts found, 213 short pages | 63 min | $0.77 |
| The third night, the last of it | 1,004 | 980 facts found, 201 short pages | 40 min | $0.39 |

So an ordinary night is about 15 cents for every thousand pages, roughly $5 a month for a brain of a
thousand pages, and GPT-5.6 Terra about ten times that. The cost follows what was saved that day more
than the size of the brain. Making the search index of new pages is extra and small (about 5 cents
for a thousand pages).

A brain that already holds many pages when this arrives works through them over the first nights:
each night stops reading facts after 30 minutes and cutting long pages after 10, and what is left
waits for the next night. The table's first three nights cost $1.52 together.

## The brain's model

**Settings → Model** picks the model for the brain's own work: the nightly run and the rewording of
searches. It is paid from your plan's included AI tokens.

- **GPT-5.6 Luna** is the default and is enough for most organizations.
- **GPT-5.6 Terra** reads long pages better and costs about ten times as much.

Each choice shows what a night is expected to cost for your brain's size. It is an estimate from the
measured nights above; Activity shows what each night really cost. Changing the model needs no code;
the brain restarts once, which takes a few seconds. Answers that an agent asks the brain to think
through use Terra whichever you pick.

## Outside AI apps

The brain has one MCP address, shown on the Agents tab under **Add an outside AI app**:

```
https://<your brain's name>/mcp
```

Claude, ChatGPT, Cursor, Claude Code, Codex and other MCP apps can use the brain through it, so the
same memory follows a person into the AI apps they use.

**Connecting one:**

1. Add the address in the app.
   - **Claude, ChatGPT, Cursor:** add a custom connector (an MCP server) with the address.
   - **Claude Code:** `claude mcp add --transport http brain https://<brain>/mcp`, then `/mcp` to sign in.
   - **Codex:** `codex mcp add brain --url https://<brain>/mcp`, then `codex mcp login brain`.
   - **The `gbrain` command line** cannot connect to it: its remote mode needs a token or a client
     secret made on the brain, and ControlClaw does not hand those out. Use Claude Code or Codex.
2. The app opens a ControlClaw page in your browser. Sign in if asked, then choose **Read only** or
   **Read and write**, and an end date if the app should stop working with the brain on a day.
   Anyone in the organization can do this step.
3. Your firewall sends a code, the same way as for connecting an agent. The message says what the
   app calls itself, which site it signs in from, and who asked for it in the console. An owner or
   admin types the code on that page, or on the Brain page if someone else asked. A firewall with
   nowhere to send codes (no Telegram, Slack or email) lets no app in, and widens none.
4. The page sends you back to the app, which can now use the brain. Keep that page open until it
   does: only that page, in the browser the app opened, can finish the sign-in.

**What it can do.** A connected app sees everything in the brain, whatever saved it. With Read and
write it can also save. Its access lasts until someone removes it, or until its end date.

**Changing or removing one**, on the Agents tab:

- **Remove** takes the app off at once. No code. Owners, admins and the person who connected it can.
- **Read only** and **an earlier end date** apply at once, with no code.
- **Read and write**, **a later end date** and **no end date** need a code again. Owners and admins.
- An app whose end date has passed shows as **Expired**. It can do nothing. Remove it, or give it a
  later date (with a code).

**Things worth knowing:**

- **It is the brain's address, not GBrain's.** ControlClaw's software on the brain answers it and
  checks every call. GBrain's own sign-in, its clients and the tokens made on its admin page are not
  reachable there, and are still useless from outside.
- **The app holds a key that ControlClaw cannot read.** It is kept only on the brain, and only as a
  fingerprint. The app's key lasts an hour and is renewed by the app, never past the end date.
- **The emergency stop for the whole organization cuts every app off** until it is released. A stop
  for one agent does not touch the apps.
- **A stopped brain refuses them**, and a deleted brain's address stops answering.
- **Each app may make about two calls a second.** A busier one is asked to wait.
- **An app's sign-in waits 30 minutes** for the code. After that, start again in the app.
- **Approve in the browser the app opened.** The brain gives that browser a cookie when the sign-in
  starts, and the Connect page that asked gets a secret of its own. The app's one-time code goes
  only to a browser that has both. Someone who forwards you a Connect link they started gets
  nothing from your approval, and a sign-in started on one computer cannot be finished on another.
- **Each app has its own limits for signing in and renewing its key**, so a flood of junk from
  elsewhere cannot stop a connected app. Registering a new app has one limit shared by everyone.
- **If a sign-in link says it is for another organization's brain**, switch to that organization in
  the console and open the link again.
- **Your firewall's content rules do not read what the apps send or get.** Their traffic comes to the
  brain from the internet, not through the firewall. What an app may do is decided by its access:
  give Read only to an app you would not trust to write.
- **The brain needs a recent update, and so does your firewall.** Until then the Agents tab says to
  update the brain, and approving an app fails with "Update your firewall first".
- **There is a tool for each of these** on the console's MCP (`brain_apps`, `brain_app_change`,
  `brain_app_remove`). Agents can list the apps (`brain_apps`) but not change them.

## What shows up in Activity

The **Brain** tab on the Activity page lists:

- **Every call a connected agent makes to the brain**, under that agent: what it did (saved a page,
  searched, read a page) and how long it took. Never what it saved or what it searched for.
- **Every call an outside app makes**, the same way, under the person who connected it, with the
  app's name.
- **The nightly run**, under the brain: what it did (pages read, facts found, old facts retired, short
  pages from long ones, facts merged) and what its AI calls cost
  ([The nightly run](#the-nightly-run)).
- **Who opened the brain's admin page or its pages**, on the Decisions tab.
- **Who edited, imported or exported** on the brain's pages, under the brain (never what).

A call made while the brain's machine was restarting may be missing: the list is what the console
could see, not a guaranteed ledger.

## The emergency stop

Stopping one agent, or the whole organization, from the emergency stop also cuts the stopped agents
off from the brain: their next call is refused. They stay connected, so releasing the stop puts them
back without a new code.

An organization-wide stop also stops the brain's own AI calls: its nightly run can do nothing that
needs AI until the stop is released. The brain keeps running and keeps what is in it.

If your firewall is down when you stop something, the stop is applied at the provider instead, and
that does not reach the brain: a stopped agent could still read it until the firewall is back.

## Backups

A brain's backup holds everything your agents saved: the brain's database and its pages. It is
encrypted on the brain before it leaves it, with the same keys as your agents' backups: your
firewall's, and your recovery key. It never holds the brain's passwords or keys; a restored brain
keeps its own.

- **Restoring replaces everything in the brain** with the backup. It needs a code, like restoring an
  agent. The brain is stopped while the backup loads, which can take several minutes for a large
  one, and connected agents cannot reach it until it is back. They stay connected: each gets a new
  key from the brain as part of the restore.
- **Deleting the brain takes one last backup first**, and deletes the brain when it is done. If that
  backup fails, the brain is kept and you are told. When backups are off, or the brain is not
  running, you can still delete it by choosing "without a final backup": then nothing comes back.
- **A deleted brain's backups are kept** for up to four weeks, like any other backup, and a new
  brain lists them under its own Backups, ready to restore onto it.
- The command-line recovery tool (`npx @controlclaw/recover`) does not restore a brain yet. A brain
  whose backups your firewall cannot open is restored from the Backups section with your recovery key.

## Who can do what

- The brain is an extra on both plans: $5 a month on Solo and $10 on Team, plus its server. With no
  plan the page says so and offers nothing to create.
- **The 14-day free trial does not include it.** During the trial, Create brain first opens a dialog:
  adding the brain ends the trial now and charges the card on file today for the Solo plan, your
  agent and the brain, and the dialog lists each amount and the date of the next charge. The brain is
  created only once that payment has gone through. If the card is declined, or the bank asks to
  confirm the payment, nothing is charged, the trial continues and no brain is created. How it works:
  [billing.md](billing.md#adding-the-brain-ends-the-trial).
- **Owners and admins** create, open, start, stop, restart and delete it. **Members** can see it,
  but cannot open its admin page: it shows everything in the brain.
- You need **an agent first**. The brain sits next to your organization's firewall, which is
  created with your first agent: the firewall opens the brain's encrypted disk after a reboot and
  carries the brain's traffic.
- There is **one brain per organization**.

## What it uses, and what it can reach

- **The brain spends your plan's included AI tokens**, like your agents' memory search. It uses them
  for two things: turning what is saved into something it can search by meaning, and the nightly run
  between 2 and 5 in the morning ([what a night costs](#what-a-night-costs)).
- **When the included tokens run out, the brain keeps working by keyword**, and goes back to searching
  by meaning on the 1st, when they come back.
- **The brain can reach four places on the internet**, through your firewall: the AI Gateway its
  model calls go to, the two certificate authorities that renew the certificate on its own
  address, and the Ubuntu package mirrors, to download its daily security updates. It installs
  security updates only, and never restarts itself for them. Everything else is blocked. To see the
  rules, pick your brain in the **Show** menu on the Internet access page. ControlClaw manages them, so they can't be changed there
  ([internet-access.md](internet-access.md#your-brains-rules)).
- **The real AI key never reaches the brain.** It holds a stand-in your firewall swaps for the real
  key on the way out, and only for the brain's own models.

## Things worth knowing

- **Deleting the brain deletes everything in it**, apart from its backups. Your agents are
  disconnected from it; they and your firewall are not otherwise touched.
- **Its disk is encrypted** like your other machines', and it is opened by your firewall, not by us.
  If the firewall is down too, open the firewall first, with the recovery key you had when the
  firewall was created; the brain follows.
- **Your firewall stays up while you have a brain**, even if you delete your last agent, because the
  brain cannot open its disk without it.
- **Nobody can reach GBrain itself from the internet.** The machine's public name answers the
  console's own calls, the outside apps' MCP address (through ControlClaw's own sign-in, above) and
  the admin page, and the admin page only for someone the console just signed in. GBrain's own sign-in lasts a week, but the console's lasts 12 hours and is checked on
  every page, so after 12 hours you open it from the console again.
- **Clients and keys made on the admin page reach nothing.** GBrain's own connection point is not on
  its public name: agents and outside apps reach it with keys the brain keeps for them.
- **An agent holds no password for the brain.** It reaches the brain over your organization's
  private network, and the brain recognizes it by its address there. Copying an agent's settings to
  another machine gets nothing. The brain keeps one key per agent and throws it away when you turn
  the agent off.
- **An agent that is turned off stops at once.** Its next call to the brain is refused. What it saved
  while it was on stays in the brain.
- **If an agent is rebuilt and comes back on a new address,** your firewall notices within five
  minutes and points the brain at the new address. You do not need a new code.
