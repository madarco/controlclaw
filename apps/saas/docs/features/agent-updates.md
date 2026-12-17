# Updating an agent

An agent's box runs software we ship: the agent daemon, the OpenClaw gateway, the web server in
front of it, the egress wiring. When we fix something there, the fix has to reach boxes that already
exist. **Update** on an agent's page is how.

Find it on `/dashboard/agents/<id>`, next to Start, Restart and Logs. Owners and admins can use it;
members cannot.

## Why it asks you to confirm

Stopping or restarting an agent runs no new code, so those buttons just happen. An update does run
new code, as root, fetched from a public repository — so it is treated like handing over a token
rather than like a restart. When you press Update:

1. The console asks first, and says what it will cost you: the agent reinstalls its software, it
   takes a few minutes, and OpenClaw restarts at the end so chats pause. Nothing has happened yet at
   this point — Cancel leaves the agent exactly as it was.
2. Your firewall writes a one-line summary — *"Update the software on Marco's assistant"* — and has
   the agent send it to you, with a 6-digit code, over a channel you already talk to it on.
3. You read the message. If it does not say what you just asked for, do not type the code.
4. You type the code in the console. Only then does the box start.

Codes last 10 minutes and allow 5 tries. Because the summary is written by your firewall and the
code travels through your own channel, somebody who took over ControlClaw could ask for an update
but could neither confirm it nor disguise what it was.

**The exception.** An agent with nobody approved on any channel has no way to send you a code, so
the first update applies without one — the same trust-on-first-use the first channel and the first
model provider get. If that matters to you, connect a channel and approve yourself before updating.

## What it installs, and what it will not

**You do not choose the version, and neither do we at the time you press the button.** The repository
and branch were written onto the box when it was created, in a file the agent cannot change. The box
reads them off its own disk, so an update request carries no repository and no version — there is
nowhere for a bad instruction to enter.

On top of that, the box installs **the newest change that is at least 24 hours old**, never whatever
landed this morning. That delay is the point: a bad change has to survive a day in public before any
running agent will execute it, which is time to spot it and pull it. If nothing on the branch is old
enough yet, the update refuses rather than falling back to the newest — it says so and nothing
happens.

## Knowing whether you need to

Above the Update button, the Software section says one of three things.

- **"Update available: 1.4.0"**, and the button stands out. That is the exact version an update
  would install right now. The dialog the button opens says "1.2.0 → 1.4.0" and lists what changed.
- **"Up to date"**. Your box is already on the newest version it is allowed to install. Pressing
  Update anyway is harmless, it just reinstalls the same thing.
- **A reason it cannot tell you** — "could not reach GitHub", "checked too often just now", or
  "nothing on the branch is 24 hours old yet". The console says which rather than guessing: a box
  shown as current because nobody could check is a box you stop checking.

It answers for your firewall in the same place, and the firewall's own page answers for itself.

When something newer is waiting, agents that have it also carry a small **Update** marker on their
card, on the Overview and in the agents list, so you do not have to open each one to find out. The
marker only appears on the certain answer — if the check failed, no marker.

**Why the version on offer is not always the newest one.** The box installs the newest change that
is at least 24 hours old (see below), so that is the version this line names too. Right after a
release, the newest version and the newest *installable* one are different, and naming the wrong one
would promise you an update the box then refuses.

## Versions and what changed

Every agent and firewall shows the version of its box software, such as **1.4.0**. Versions go up
with each release: the first number for a release that breaks something or needs a manual step, the
second for new features, the third for fixes.

When you update, the confirmation dialog says which version you are on and which you will get
("1.2.0 → 1.4.0"), and lists what changed in every release in between, newest first. A long list
stops after eight lines and says how many more there are. **Update everything** shows one list for
the whole organisation, from the box that is furthest behind.

Boxes created before versions existed show:

- **"before 1.0.0"** in the update dialogs, when the box's build is older than the first numbered
  release;
- the date of their build, such as **"19 Sep build"**, where no version can be worked out. The
  version appears after the next update.

If the console cannot read the list of releases, it shows build dates instead of versions and the
dialog has no list of changes. The update itself works the same either way: versions are names, and
nothing about what gets installed depends on them.

## Knowing whether it worked

The **Software** section further down the agent's page says which version the box is on now — see
[agent-settings.md](agent-settings.md#which-version-is-my-agent-running). Check it before and after:
an update that worked moves the version and the "Installed on" date, and the page keeps that line
current while it is open, so you can watch it land.

## What to expect while it runs

It takes a few minutes. The line under the buttons follows it: **"Updating… started 14:32"** and then
what the box is doing — working out which version to install, fetching what it needs, then installing,
naming the Ansible step it is on. The start time is there because an update outlasts your attention:
coming back to the page, it tells you whether this is the run you started or a later one.

The Update button is unavailable while a run is in flight, and **the box stops answering for part of
it** — the run restarts the agent daemon. That is normal, not a failure; the page keeps showing the
last thing it heard rather than blanking.

**The agent restarts once at the end**, which interrupts whatever it was doing, so it is worth picking
a quiet moment. Conversations and approvals survive; anything mid-sentence does not.

When it finishes, the line becomes **"Updated to 1.4.0"**. If it stopped, the line
turns red, says why, and offers **Retry** — which asks you the same question again rather than
starting straight away.

The update also picks up the current release of OpenClaw itself, so two agents updated a week apart
can end up on different versions. Updating them together keeps them in step.

The common failures:

- *"no commit on main is at least 24h old yet"* — nothing to install; try tomorrow.
- *"could not reach GitHub"* — the box could not check what to install. Your egress rules do not
  cause this (see below), so it is usually GitHub itself, or a firewall that has not been updated
  since the update window was added.
- *"The update stopped reporting"* — the box was restarted or lost power mid-run. Press Update again;
  it is safe to repeat.
- *"could not fetch the update (…)"* — the box could not download the new version before installing
  anything, so nothing on it changed. The rest of the line is what git said. A box that has not had
  a successful update since 8 October 2026 shows this as *"ansible-pull exited 2 at: Provisioning
  complete"*: its updater named the last step of the box's first install (T-updfail).

**Update the firewall first.** While your firewall has newer software waiting, an agent's own Update
is refused with *"Update your firewall first"*. The agent's update installs the current version, and
that version can need hosts only the updated firewall lets through during an update (see below), so
an agent updated ahead of its firewall can fail half way. Update the firewall from the Firewall
page, then the agent; **Update everything** does the same in one go. When the console cannot reach
GitHub to check, it does not refuse.

## Updates and your egress rules

An update downloads packages: Ubuntu packages, Node.js, npm packages, Tailscale, rclone and a few
more. The agent reaches the internet only through your firewall, so an organization that blocks
everything by default would block those downloads too, and the update would stop at the first one.

So while an agent runs an update you confirmed, your firewall lets **that agent** reach a fixed list
of package hosts, whatever your rules say. It lasts until the update finishes, and never longer
than an hour. Everything else stays under your rules, and the other agents are not affected.

- **You see all of it.** Each request shows up in Activity, Network view, like any other, marked
  *update traffic* with *Agent update* in the source column.
- **You cannot add to the list, and neither can we from the console.** It is written onto your
  firewall by the same software that builds your agents: the list of hosts that software downloads
  from. A new host reaches your firewall only when you update the firewall.
- **These requests get nothing from your firewall's secrets.** No key or token is filled in on them.
- **After the update, the same hosts are blocked again** if your rules block them.

The hosts: `github.com`, `api.github.com`, `objects.githubusercontent.com`,
`release-assets.githubusercontent.com`, `mirror.hetzner.com`, `archive.ubuntu.com`,
`security.ubuntu.com`, `deb.nodesource.com`, `download.docker.com`, `dl.google.com`,
`dl.cloudsmith.io`, `pkgs.tailscale.com`, `downloads.rclone.org`, `registry.npmjs.org`, `clawhub.ai`,
`files.pythonhosted.org` and `alphacephei.com` (the meeting wake-name listener and its model).

The trade-off: during the update the agent can reach GitHub and npm, where anything can be uploaded,
even if you block them. The update runs as root and was confirmed with your code, but the agent's
own programs keep running while it does. If that matters to you, update when the agent is idle and
check its Activity for the window.

## Updating everything at once

An organisation with a firewall and three agents is four Update buttons, four messages to read and
four codes to type — and each one has to finish before the next can start, so what should be a
ten-minute job is an afternoon of checking back. **Update everything** is the same four runs behind
one code.

It opens from the console header, next to search and the bell, on every page: the **Updates**
button appears as soon as the console finds newer software for any box (the firewall counts), with
how many, and stays while a batch is running so you can open its progress. A box the console
**could not check** does not light it: on a GitHub outage that would be every box, on every page,
claiming something nobody knows. On a phone, and on screens narrower than 1280px, it is an icon
with the count as a badge. The Firewall page has no Update everything button of its own; its
Update updates only the firewall.

The header checks on each page load, when you come back to the tab, every five minutes while it is
open, and when a box's own update is confirmed. The check reads the console's own records and the
GitHub answer the console already keeps for ten minutes. It asks no box anything, and clicking
through several pages within a minute checks once.

### On the Overview

The Overview has one line above the agent cards that is always there, at the same height, so the
cards never move when it changes:

- **All up to date**, with when the console last checked;
- **N boxes have newer software waiting**, with **Update everything**;
- **Automatic updates are off**, with **Turn on automatic updates** (it opens the setting on the
  Firewall page) and a cross to stop the reminder;
- both at once, in one line with both buttons;
- **Your boxes are updating**, while a batch runs;
- **Could not check**, when some boxes would be updated but the console could not find out what
  they would get (**Details** opens the list);
- **Your firewall cannot update everything in one go yet**, while it runs software older than this
  or has not reported in since it was created. Each box's own Update still works.

While it loads, a grey placeholder of the same size holds its place. The header button and this
line open the same window. Both are shown only to people who may update the firewall and the
agents (owners and admins).

### What you see first

A list of **every box you have**, firewall first, with what it is running and what it would get:

- boxes with something newer, and an **Update** of their own if you only want that one;
- boxes already on the newest version they may install, marked **Up to date**;
- boxes marked **Could not check** — the console could not find out what they would install, so it
  does not claim they are current. They are still updated: what gets installed is decided on the
  box, and their own Update button works, so the batch does not refuse where that would not;
- boxes that cannot be done right now, marked **Skipped** with the reason — a locked disk, an
  emergency stop, a box that is stopped or having its size changed, one whose own update is waiting
  for a code or still installing, or one created before in-place updates existed. A box updated on
  its own earlier in the day is not skipped once that run has finished.

**A box that cannot be done is listed, not hidden.** A list that quietly leaves a box out is how
somebody comes to believe it was updated. Each reason is something you can act on elsewhere in the
console, which is why it says which rather than "not eligible".

### One code for the whole batch

Your firewall writes one summary and sends **one** 6-digit code. The summary **names every box**:
*"Update the software on your firewall, Marco's assistant and Ops Runner"*. Read it before you type
the code, the same as for a single box — if the list is not the list you just saw, do not type it.

That is what makes one code for several boxes the same promise as one code each, rather than a
weaker one. The sentence you read is written on your firewall, not by ControlClaw; it lists the
boxes rather than counting them, so an extra box cannot hide behind a number; and the set is fixed
when the message is written, so nothing can be added to it after you have read it. The code
confirms those boxes and no others.

What it does concentrate is how much one six-digit number authorises. So it is bounded: the
permission your code leaves behind covers the boxes named in the message, for one hour, once each.
Past that, or for anything else, you are asked again.

**With nobody to send a code to, the batch starts without one.** On an organization where nobody is
set to get confirmation codes, the whole batch, the firewall included, applies on first use: no code,
and the history says so. The dialog says before you press Update all that no code is needed. Once
somebody is set to get codes, every batch asks for one again. A firewall on a release older than
9 November 2026 refuses a batch with itself in it while nobody gets codes; the dialog keeps that
refusal on screen with a **Set who gets codes** link, and the rows that never started say
"Not started".

### The order, and why

**Your firewall goes first, alone.** An agent running an update downloads packages, and it reaches
the internet only through your firewall — so the agents wait until the firewall is back, has been
seen actually installing, reports that it finished, and its disk service is answering again. Only
then do they start, a few at a time.

"Has been seen installing" is doing real work there. A box answers about its last update from a file
that still holds the previous run's result until this one overwrites it, so "it says it finished" is
not the same as "this run finished" — for the first few seconds of every run it is the *old* answer.
The console believes a finish in one of two cases: it saw the run in progress first, or the box now
reports the version the batch was installing, and that version is not the one it had before. The
second case matters because a firewall update can finish in under two minutes without reporting in
while it runs, so nobody ever sees it in progress.

That last check is not ceremony. Each box's encrypted disk is opened by the other box in your
organisation, and an update used to be able to leave that service down on a box that otherwise
looked perfectly healthy — with the only symptom being an agent that could not be opened days later,
the next time it rebooted. The batch will not start an agent behind a firewall that came back in
that state.

**One failure does not stop the rest.** An agent whose run stops is marked failed with the reason
and the others carry on. The exception is the firewall: if its own run does not finish, the agents
are not started at all, because their first download would go nowhere. Their rows say so.

Each agent still gets its **pre-update backup**, as it would on its own, and still restarts once at
the end.

### While it runs

The list becomes the progress: **Queued**, **Backing up first**, **Updating**, **Updated**, or
**Failed** with the reason. Close it and come back whenever you like — it carries on without you and
the list is read fresh each time. **Stop the queue** stops boxes that have not started; it cannot
undo a box that is already installing, because there is no stopping an install half way through.

Your Activity page gets one line for the batch — what a single code authorised, and how it ended —
on top of the per-box lines it already had.

A firewall running software older than this feature cannot hold a batch. The modal says so and
points at the firewall's own Update, which still works; after that one, everything can go in one go.

## Agents that cannot update

The Update button is hidden on an agent created before this existed: there is no pinned repository on
that box, so it has nothing to update from. Those agents have to be recreated to get newer software.
It is also hidden while the agent is stopped — start it first.

Your firewall updates from its own page rather than this one — see
[firewall.md](firewall.md#updating-the-firewall). It is the same round trip, first use included:
while nobody gets codes, the firewall updates itself without one. It installs what is pinned on its own
disk, so the console chooses when, not what.

## For operators

- Every attempt is recorded, whether it was confirmed with a code or applied on first use, and shows
  up in the organization's activity.
- `ANSIBLE_UPDATE_ALLOW_UNVERIFIED=true` on the control plane makes newly created boxes track the
  branch tip instead of waiting 24 hours. It exists for testing an update before the repository has
  branch protection behind it. It is read once, when a box is created, so it cannot be switched on
  for a box that already exists — and it must be off for production. It is also **recorded on the box's
  `vm.ansible_source` row**, so the "update available" line applies the rule that box was built with
  rather than whatever the flag says today. Rows written before that was recorded fall back to the
  current setting; that is the one guess in this feature.
- The "update available" lookup asks the GitHub commits API for the box's own pinned repo and branch,
  unauthenticated, and caches the answer for ten minutes per branch (a failure for one minute). One
  request covers a whole organization, which is what keeps the Overview's badges inside GitHub's
  60-per-hour limit. Set `GITHUB_TOKEN` to raise it; nothing here needs write access, and the answer
  never decides what gets installed — only what the console says is on offer.
- **Versions come from `releases.json`** at the root of the Ansible repo, newest first:
  `{version, commit?, date, changes}`. `scripts/release.sh <version> "change" …` there adds an
  entry, commits it and tags `v<version>`; run it on the commit you are about to promote. A box
  writes the newest version of its own checkout into `/etc/controlclaw/release.json` (`version`),
  and the daemons pass it on with the commit. The console reads `releases.json` **at the commit an
  Update would install** (the contents API, same `GITHUB_TOKEN`), so the newest entry is the target
  version and the entries below it are the changelog. A file at a commit never changes, so the
  answer, including a 404, is cached for the life of the server instance; a failed read is retried
  after a minute. New entries carry no `commit` (a file cannot name the commit that adds it); only
  1.0.0 does, so boxes on that commit or older are named without reporting a version.
  `org_update_batch_item.from_version`/`to_version` keep the names a batch was planned with.
- The eligible commit is chosen by **committer** date, not author date: a rebased or cherry-picked
  commit keeps its original author date, and aging by that would let something pushed minutes ago
  count as a day old.
- The box-side pieces are `self-update.yml` and `cc-reprovision` in the Ansible repo. The script
  takes no arguments at all; that is what stops the control plane, or anything that has taken the
  agent, choosing what gets installed.
- **A batch is one Inngest workflow** (`(vm)/lib/inngest/update-all.ts`), `retries: 0`, and it settles
  its own rows. A batch whose invocation went away is picked up by a half-hourly sweep (the `update-batch-sweep` Vercel Cron job) against a
  threshold well past the longest a legitimate one can take; without it a `running` row would block
  every future batch for that organisation, because a batch is one-at-a-time per org.
- **The grant is the one pending consent on a firewall that is written to disk** — encrypted under
  the box key, like the channel store. Every other one lives in memory and drops on a restart, on
  purpose. This one cannot: the batch updates the firewall first, and the firewall's own update
  restarts the process that would be holding it. `rust/bins/mitm-agent/src/core/update_all.rs` has
  the argument, including what it does and does not buy an attacker.
- **The gate between the firewall and the agents** is four things: the firewall is beating again, a
  beat has landed since the run was queued, a *running* phase has been observed, and only then does
  `done` count — plus `vm.disk_tang_at` having moved since the run began. The third is the load-
  bearing one and mirrors `UpdateFirewall.pollWindows`: `runStartedAt` is when the apply was
  QUEUED, and the firewall polls for commands every five seconds, so there is a window in which an
  ordinary beat carries the previous run's `done` and would open the gate for every agent against a
  firewall that has not started. `disk_tang_at` exists for the fourth: `disk_tang_thumbprint` is
  only written when a box actually named one, so a box whose `tangd` died keeps yesterday's value,
  which is how T-97 went unnoticed. The timestamp moves only on a real answer.
- **Neither probe compares the box's clock with ours.** `progress.at` is written on the box, before
  its answer is even sent; `firewall-update.server.ts` has the note about the day that comparison
  cost. Having seen the run in progress answers the same question without the two clocks agreeing.
- **The waits are one `step.run` per poll**, with a `step.sleep` between, never a loop inside one
  step: the budgets are 30 and 45 minutes and a serverless invocation does not live that long.
  `resize.server.ts` has the same helper and the same note about reading the clock inside steps.
- **The firewall's grant outlives one box's update window** (`BATCH_GRANT_MS`, 2½ hours). A batch is
  not one box: the control plane allows the firewall half an hour and then each wave of three agents
  three quarters of an hour, so an hour-long grant would refuse the last boxes of a four-agent
  organisation and ask for a second code.
- **A batch does not add a fourth copy of the per-box bookkeeping.** When it starts a box it writes an
  ordinary `agent_update_change` row, `applied`, carrying the batch's `tofu` and `sentVia`. So the
  agent page's progress line, `firewallRunState`, the guard that withholds a reboot mid-run and the
  per-box Activity lines all work on a batch's runs unchanged.

## Automatic updates

New organizations have them on from the start. Others can turn them on once on the Firewall page, confirming with a code from an approved channel (no code while nobody gets codes). The nightly batch updates every eligible running box during the organization's chosen window, firewall first, and waits for required reboots before continuing. See [Automatic updates](auto-updates.md) for package versions, backup handling and the 24-hour Ansible delay.

### Which boxes the nightly batch leaves alone

A box updated automatically installs the newest release that has been public for a day. Before it
starts the batch, the console asks GitHub for that release the same way the box does (the newest
commit on the branch at least 24 hours old) and skips:

- any box already on that release ("Already on the release this update would install.") or on a
  newer one ("Already on a newer release."). A box someone updated by hand to a newer release is
  not put back on the older one.
- agents and the brain while that release is older than the minimum release for automatic agent
  updates ("Waiting for a release that has been public for a day."). The minimum is
  `MIN_AUTO_AGENT_COMMIT` in `app/(vm)/lib/auto-update-guard.ts`, now v1.35.1: releases before it
  install an OpenClaw version their Meet step refuses, which stops the agent's gateway. Raise it the
  same way if a later release has to be kept off agents. The firewall is not held back by it.
- agents and the brain when the console cannot find out which release would be installed (GitHub
  down or rate-limiting, a dev mirror that is not on GitHub). They wait for the next night. The
  firewall goes ahead.

If every box is skipped, no batch is started that night. The Update button and "Update everything"
are not affected.
