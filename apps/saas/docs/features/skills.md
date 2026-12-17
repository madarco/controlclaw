# Skills

A skill is a folder of instructions an agent reads when a task matches: a `SKILL.md`, and sometimes
scripts and reference files. An agent's **Skills** tab lists every skill it has and lets you switch
each one on or off.

The **Skills** page is the directory. It is a tab of **Templates** in the sidebar: ControlClaw's skills, and the skills your
organization writes or uploads. See [The skills directory](#the-skills-directory).

A skill of your organization reaches an agent in three ways: every **new** agent starts with the
skills you mark for new agents, a template can carry a skill, and from a skill's page you install
it on agents that already run, with a confirmation code
([below](#installing-a-skill-on-agents-that-already-run)). The plan for the rest (updates) is in
[`docs/plans/skills-directory.md`](../../../../docs/plans/skills-directory.md).

## The Skills tab

Open an agent and choose **Skills**. The list is read from the agent itself when the tab opens,
after you switch a skill, and when you press **Refresh**. The agent has to be running.

| Group | What is in it |
| --- | --- |
| From ControlClaw | The skills that come with every agent: `apify-scraping`, `google-account`, `agentmail`, `controlclaw`, and the five that use the brain ([below](#skills-that-use-the-brain)). They change when you update the agent. |
| From your organization | Skills from your organization's skills directory that ControlClaw installed on this agent, and skills the template this agent has carries. |
| Written by this agent | Skills in the agent's own workspace, ones it drafted in its Workshop, and any other skill on the agent that is not ours and not from its template, including one installed by hand with `cc-runbook`. ControlClaw never changes these. |
| Came with OpenClaw | The skills that are part of OpenClaw, folded by default. |

What a row can say:

- **Not ready**: the skill is on, but something it needs is missing, and the row names it (a
  program, a setting, a variable). The agent does not use the skill until it is there. `agentmail`
  is not ready until the agent has an inbox, and many of OpenClaw's own skills need a program an
  agent does not have.
- **Switched off**: the agent does not use it.
- **Not as ControlClaw ships it**: one of our skills whose files on the agent are not the ones this
  version of ControlClaw ships. The agent or a person edited them, or the agent needs an update.
- **Changed on this agent**: a skill from the agent's template whose files are no longer the ones
  the template has. Applying the template again keeps the agent's version.
- **Not used**: the agent has its own skill with the same name, and OpenClaw uses the agent's.

## Skills that use the brain

Five of the skills every agent gets work with your organization's [brain](brain.md). An agent uses
one when you ask for that job, or on a schedule you set up with it.

| Skill | What it does |
| --- | --- |
| `brain-learn-how-i-talk` | Reads the mail you sent (Gmail, or the agent's AgentMail inbox), files the people and companies you write to in the brain, and saves a short note on how you write to each kind of reader: your team, customers, investors, partners. When it drafts an email for you later, it follows the note for that reader. |
| `brain-deep-person-brief` | Before a meeting, writes a brief on one person from what the brain knows, your mail and calendar history with them, and a web search. Every line names its source. It adds the brief to the person's page in the brain. |
| `brain-team-standup` | Once a day, what each person on your team did, is doing and is stuck on, from the apps the agent can use (GitHub, Linear, Jira, Slack, the calendar) and the brain. It posts to the one channel you choose. |
| `brain-are-we-dying` | A daily note on the health of the business: revenue, new and lost subscriptions, failed payments, refunds and disputes from Stripe, customer mail that waits, deals that stalled. Plain numbers against yesterday, last week and last month, and what is slipping. It goes to you only. |
| `brain-meeting-notes` | Turns a meeting transcript the agent has (a Google Meet meeting it attended, or one you send it) into a summary, the decisions, and action items with owners. It saves them in the brain under Meetings, linked to the people who were there. |

Things to know:

- **They need the brain to do their whole job.** On an agent that is not connected to the brain,
  each one says so and does what it can without it. The style notes, briefs, standups, health notes
  and meeting notes are then kept in the agent's own files, where other agents cannot see them, and
  no people or companies are filed. Connect an agent on the Brain page. An agent with read-only
  access reads the brain and keeps what it writes in its own files.
- **They never send on their own.** Emails are left as drafts. The standup goes only to the channel
  you chose for it, and the health note only to you.
- **Scheduling.** Ask the agent to run one every day, or every working morning. It adds a job to
  OpenClaw's scheduler (`openclaw cron add`) in your time zone, and tells you how to remove it. For
  meeting notes after every Google Meet meeting, add "Use the brain-meeting-notes skill to save the
  notes and action items to the brain." to the instructions under **After the meeting** on the
  agent's Meetings tab.
- **What they reach** is what the agent already has: its Google account, its AgentMail inbox, the
  apps you gave it on Integrations (Stripe, GitHub, Slack, …), web search. A skill whose source is
  not there says which one is missing.
- **"Read only" and "never send" are instructions to the agent, not locks.** The skills tell it to use
  read actions only in Stripe and the other apps, and to leave mail as drafts. To make that a rule
  the agent cannot break, block the write actions for the agent under Security rules, Integrations,
  and use the email rules for who it may email.
- **What lands in the brain** is visible to every agent connected to it: people and company pages,
  style notes, briefs, meeting notes, standups, and the daily health numbers. The agent asks first
  if you would rather keep the health numbers on the agent only. People you write to as friends or
  family are not filed, and the note on how you write to them stays on the agent. Meeting transcripts stay on the
  agent unless you ask for them to be copied.
- **An existing agent gets them with its next Update**, like every change to ControlClaw's skills.

## Switching a skill off

Owners and admins can use the switch on a row. Members see the list and cannot change it.

- The change is made on the agent at once, with no restart.
- The agent stops using the skill in its next conversation. A conversation that is already going
  may still follow what it read earlier.
- Switching a skill off does not delete it. Switching it on again brings it back as it was.
- No confirmation code is asked. A skill does not change what the agent can reach: its internet
  access, its secrets and its logins stay on your firewall.
- Each switch is a line on the Activity page, with who did it ("Switched off the skill weather on
  sales-agent").

## Giving an agent a skill

For now a skill is installed with a template step
([Agent templates](agent-templates.md#step-kinds)):

```yaml
steps:
  - id: house-style
    openclaw.skill: { name: house-style, from: files/skills/house-style }   # a folder in the template
  - id: no-weather
    openclaw.skill: { name: weather, enabled: false }                 # switch one off
```

or by hand on the agent, as `controlclaw`:

```bash
cc-ensure skill name=house-style from=files/skills/house-style --dir ./my-template
```

A template keeps a skill in `files/skills/<name>/`, and `from` has to name that folder. One of your
organization's own templates (the Templates page) can carry a skill too: it is part of the
template's files, so it counts in the template's limits (40 files, 64 KB a file, 256 KB in all,
text only). The confirmation before the template is used shows every file of the skill in full:
its instructions, the files marked to be run, and every other file, since the instructions can tell
the agent to run or read any of them.

A template cannot install a skill under the name of one that comes with every agent (`apify-scraping`,
`google-account`, `agentmail`, `controlclaw` and the five `brain-` skills). It can switch one of them off.

The agent uses a new skill in its next turn. Running the template again changes nothing.

- **A skill changed on the agent is kept.** If the agent, or a person, edited an installed skill,
  the step leaves it as it is and says "changed on this agent, kept". This also holds when the
  template has a newer version by then.
- **A newer version in the template replaces an untouched one.** If the skill on the agent is still
  exactly what was installed, the step installs the template's version.
- A folder of the same name that a template did not install is left alone too: one of ours, one
  someone put there, one the agent wrote into the managed folder.
- On the agent's Template card such a step reads "Changed on this agent, kept as it is".
- The step says when a skill brings files that can be run, and names them.

## Skills for new agents

On a skill's page, **Install on every new agent** puts it on the list every new agent of your
organization starts with. The Skills page marks those skills "For new agents". Owners and admins
change the list; it holds 20 skills at most.

- **Only new agents.** Marking a skill changes no agent that already runs.
- **The New agent dialog and Bulk create name the skills** before you press Create, each with a
  link to its page, where every file can be read. Pressing Create installs them when the agent
  starts, if its software supports it. No confirmation code is asked when an agent is created, and
  none is asked for these.
- **Create confirms exactly the list you were shown.** Create is held while the list is read, and a
  list that cannot be read blocks Create, with Try again. If the list changed while the dialog was
  open (a skill was marked, taken off, or saved as a new version), nothing is created: the dialog
  shows the list as it is now, and you press Create again. An agent created another way (through
  the MCP server, or during onboarding) starts with none of these skills.
- **The version is the one you were shown.** For Bulk create it is the one the batch was
  confirmed with, for every agent of the batch, also if the skill or the list changes while the
  batch runs.
- **A skill that is deleted is not installed**, also when it was confirmed before: an agent still
  waiting for it does not get it, and a batch's later agents do not either. The skill's page and
  the batch's row say so.
- **The template has the last word.** A skill the chosen template carries itself is installed by
  the template, not from the list. A skill the template switches off
  (`openclaw.skill: { name, enabled: false }`) is installed switched off, so you can switch it on
  later on the agent's Skills tab.
- **Settings a skill sets.** Pressing Create is also the confirmation for the ControlClaw settings
  steps in a skill's `controlclaw.yaml`, for that agent, for one hour; the dialog says which skills
  set one. A setting that was not applied in that time is left as it is and the skill is installed
  all the same. The agent's Skills tab and the skill's page then say "its settings were not
  applied; an owner or admin has to confirm them".
- **An agent started from a backup gets none.** The backup brings its own skills.
- **What happened** is on the skill's page, under Agents, for each agent. Activity has one row per
  new agent, when its skills are settled.

  | The page says | Meaning |
  | --- | --- |
  | Waiting for the agent | Sent, and the agent has not answered yet. One hour at most. |
  | Installed | The agent installed it. |
  | Not installed: the agent already has a skill with this name | The agent had a folder with that name that is not this skill as your organization installed it (its own, or one a template carries). It was left as it is, is not counted, and is listed on the agent with the agent's own skills. |
  | Not installed: the agent's software cannot start with skills | The agent was created on software older than this. Update it. |
  | Not installed: the agent was not new | The agent's machine did not count as new when the skills were sent (it came up more than an hour after it was set up). |
  | Not installed: the skill was deleted first | See above. |
  | Not installed | The install did not work, or the agent never answered. |

- **The agent takes its starting skills once**, in its first hour. A skill that did not
  install is tried again a few times in that window. After that, install it from the skill's
  page, with a code ([below](#installing-a-skill-on-agents-that-already-run)).

## Installing a skill on agents that already run

On a skill's page, under **Agents**, owners and admins see every agent of the organization with
what it has of this skill: the current version, an older one, or none.

1. Tick the agents and press **Install on N agents**. Up to 20 at a time.
2. Each agent gets the skill ready: it fetches the files, checks that they are the version you
   are installing, and installs nothing. This takes up to three minutes. An agent that does not
   answer in that time is left out and shown as such.
3. Your firewall sends **one confirmation code** for all the agents that are ready, over your chat
   channel. The message names the skill by the name in its own `SKILL.md`, the version of its
   files, the agents by the names your firewall has them under, how many files it has, how
   many can be run (files marked to run and files that start with `#!`), and how many settings
   steps its `controlclaw.yaml` carries, if any. Compare the version with the one on the skill's
   page.
4. You type the code. Each agent then installs exactly those files and the page shows how each
   went: installed, kept the copy it had, could not install it, did not report back. An agent that does
   not take the confirmation is shown as such; the others install.

A wrong code counts down (5 tries) and the code lasts 10 minutes. Cancel drops the code and
installs nothing. Starting another install of the same skill ends the one before.

What to know:

- **The name you confirm is the name that is installed.** The agent keeps the name the message
  showed and installs the files only under it.
- **The agent enforces the code.** An agent that already runs installs a skill from the console
  only with a ticket its firewall gives it after the right code, for that request and those
  files. ControlClaw's servers cannot install one without it.
- **No code when nobody can get one.** If nobody in your organization is approved on a chat
  channel, the agents install as soon as they are ready. The line under the buttons says so
  before you press, the result says "No confirmation code was asked", and so does Activity.
- **An agent with older software** cannot do this and is listed as "Update the agent first". An
  agent that is not running cannot be picked.
- **A firewall with older software** cannot send the code for a skill. The Install button is not
  shown and the page says "Update your firewall". Removing still works.
- **One install at a time for an agent.** An agent that is still in another install cannot be
  picked for a second one until the first is over.
- **A newer version** is installed the same way: tick the agents that have an older one and
  press **Update on N agents**. See [Versions and updates](#versions-and-updates).
- **The skill's ControlClaw settings** are confirmed for these agents when you press Install, as
  they are when an agent is created.
- **Shared notes** go the same way, from a set's page
  ([shared notes](shared-notes.md#putting-a-set-on-agents-that-already-run)).

## Saving a skill an agent wrote

An agent writes skills of its own when it learns how to do something it will do again. They are
listed on its Skills tab under **Written by this agent**. An owner or admin can save one into the
organization's skills, where it can be read, edited and installed on other agents.

1. On the agent's Skills tab, press **Save to your organization's skills** on the skill's row.
2. A dialog says what is read before anything is: the files of that one skill in the agent's
   workspace, and of no other skill. Never read: what the agent remembers, what it knows about its
   person, its instructions, its settings and credentials, or any other file. Press **Ask the
   agent**.
3. The agent sends the files, usually within a minute. They are kept as a **draft** for an hour.
4. **Open the draft.** It opens in the skill editor, marked "From the agent, not checked by
   ControlClaw" above the editor and on every file the agent sent. Read every file, the ones that
   can be run above all, and edit what you want.
5. Press **Save**. Only then is the skill in your organization's skills. Its page says "Written by
   the agent …". From there it is installed on other agents like any skill, with a code.

What to know:

- **Nothing is saved until you press Save.** Asking and opening the draft change nothing in your
  organization's skills and nothing on the agent. A draft you do not save is gone after an hour, or
  when you discard it.
- **Secrets are left out.** A file that looks like it holds a password, a key or a token is not
  kept at all, by the same check Save as template uses; the draft names it and says why. The same
  holds for a file that is not text, is too large, or has characters that cannot be seen. If the
  skill's SKILL.md itself is left out there is no draft. Save runs the check again on what you
  edited.
- **A name your organization already has.** The draft then opens as the next version of that
  skill, and saving makes that version. Nothing is replaced until you save.
- **Only the agent's own skills.** A skill ControlClaw or your organization installed, or one that
  came with OpenClaw, has no such button. A skill folder that is a link is not read.
- **An agent with older software**, or one that is not running, cannot send a skill; the tab says
  which. An agent is asked at most once a minute.
- What an agent sends is the agent's own word about its own files. It is shown as text and saved
  through the same check every skill is saved by.

## Versions and updates

Saving a skill or a set of shared notes makes a new version. **Nothing updates by itself**: an
agent keeps the version it was given until an owner or admin updates it.

- **Where you see it.** The skill's or set's page lists each agent with "Has version N, an older
  one". An agent's Skills tab says "Version 3 is available. This agent has version 2." on the row.
- **Update.** On the skill's page, tick the agents and press **Update on N agents**; on an
  agent's Skills tab, press **Update to version N** on the row. Both are the install described
  above: the agents get the new version ready, your firewall sends one confirmation code, and each
  agent installs with its ticket. On the Skills tab the code dialog opens in place, for that agent.
- **The message says what is replaced.** "It replaces the skill of that name already on the
  agent." And when the agent's copy was changed there: "The agent's copy was changed there; this
  overwrites those changes." An agent overwrites its own changes only when the message it was
  confirmed with said so. If the copy is changed after the message was sent, the agent keeps it and
  the page says "Kept the copy it had: not replaced".
- **An overwrite is never silent.** The agent overwrites a copy it changed only with a ticket made
  for an overwrite, which only a firewall that put the sentence above in its message can give. If
  nobody in your organization is approved on a chat channel, there is no message, so such an
  install is refused: approve someone, or put the skill back on that agent first.
- **A firewall with older software** cannot say an overwrite in its message. When an agent you
  picked changed its copy, the install stops before any code is asked and says "Update your
  firewall first". The same holds for a set of shared notes an agent changed.
- **Put it back waits for an install.** While an install is open for an agent, Put it back is
  refused for it. A put back writes only over the version it is a put back of, checked at the
  moment it writes: a newer version that arrived in between stays.
- **A skill deleted from your organization's skills** stays on the agents that have it. Its row on
  an agent's Skills tab says so; there is nothing to update to or put back, and Remove takes it off.
- **On or off stays as it is.** An update or a put back brings files. A skill that was switched
  off on an agent stays off.
- **From an agent's Skills tab** an update is for that agent alone. If an install of the same
  skill is waiting for its code for other agents, it is left alone and you are told to finish it
  on the skill's page first.
- **Changed on this agent.** An agent's Skills tab marks a skill whose files are not the ones your
  organization installed. **Put it back** restores the version that agent was given. It asks for
  no code, because nothing new reaches the agent: the agent takes back only the version its own
  record of the skill names, by its hash and its name, and ControlClaw hands those files out only
  for the version it recorded on that agent. To get a newer version instead, use Update.
- **A folder that is not your organization's** (a skill the agent wrote itself, or one of
  ControlClaw's, with the same name) is never replaced, by an update or a put back.
- The page for a skill does not say "changed" per agent: the console only learns that when it asks
  the agent, which an agent's Skills tab does and the list of all agents does not. The confirmation
  message says it for the agents you picked.

**Remove from N agents** on the same page takes the skill off the agents you ticked and shows
each agent's answer. It asks for no code: removing takes something away. An agent whose copy was
changed since it was installed says so and keeps it; remove it from that agent's Skills tab,
where you can say "remove anyway".

**Through a connected app, or because an agent asked.** An app you connected with MCP can start
the same install, pass on the code you read to it, remove a skill and mark one for new agents,
with your role. An agent can ask for a skill for itself or for other agents: that is a card on
Permission requests, and approving it starts the install above, with the code still sent to you
and typed by you here. Both are in [`mcp.md`](mcp.md#what-the-app-can-do).

## Removing a skill from an agent

On the agent's Skills tab, a skill your organization's directory installed has **Remove**. Owners
and admins only. The agent has to be running.

- The skill's folder is deleted from the agent, and the agent stops using it in its next
  conversation. The skill stays in your organization's skills; other agents keep it.
- **If the agent changed its copy**, nothing is removed and you are asked again: removing then
  deletes the agent's changes. To keep them, copy the folder from the agent's Files page first.
- No confirmation code: removing takes instructions away and adds nothing.
- Not removable from this page: ControlClaw's own skills (switch them off), a skill the agent's
  template carries, skills the agent wrote, and a skill the agent kept as it already had it when
  yours was sent (that folder was there before, so it is listed with the agent's own).
- An agent needs Update once before a skill can be removed from it.

## The skills directory

**Skills** is a tab of **Templates** (sidebar, under Configure), next to Shared notes. For a member,
who cannot open the Templates page itself, the Templates entry in the sidebar opens Skills. The page
has two tabs of its own.

| Tab | What is in it | Who changes it |
| --- | --- | --- |
| ControlClaw | The skills that come with every agent (`agentmail`, `apify-scraping`, `controlclaw`, `google-account` and the five `brain-` skills), as this release ships them. | ControlClaw, with a release. You can copy one to your organization. |
| Your organization | Skills your organization wrote in the editor, uploaded, or copied from one of ours. | Owners and admins. |

Everyone in the organization can open the page and read a skill: its `SKILL.md`, every other file,
and its setup. Only owners and admins see New skill, Edit, Delete and Copy.

### A skill's page

- `SKILL.md` is shown as it will be read, or as it was written. Every other text file is shown as
  written. A file that is not text is listed with its size and not shown.
- The page names the files the agent can run (marked to be run, or starting with `#!`). The
  instructions can tell the agent to run any other file too, so read them.
- **Setup** lists the ControlClaw settings the skill sets, with their values, and what a person
  still does afterwards.
- The version and the hash name exactly these files. The hash is the one an agent reports for the
  installed folder.

### Writing or uploading one

**New skill** opens the editor with a starter `SKILL.md`. Add files by path (`scripts/run.sh`,
`reference/prices.md`). **Upload a SKILL.md or a zip** fills the editor with what was uploaded;
nothing is saved until you press **Save skill**. **Check** asks the server whether the files are a
valid skill. Check and Save answer with every problem, in words.

What a skill has to pass:

- **A `SKILL.md` with a name.** It starts with a front matter block (`---`, `name: my-skill`,
  `description: …`, `---`). The name is the skill's folder on an agent: lowercase letters, digits
  and dashes, at most 64 characters, not the name of a skill that comes with every agent, and not
  one your organization already has. The name is given once, on a line of its own, as `name:` with
  no quotes around the word: a front matter with two names is refused, since two readers could
  take different ones.
- **Limits.** 100 files, 256 KB a file, 1 MB in all. An upload is at most 2 MB. An organization
  keeps 200 skills, and 100 MB of skills with every kept version counted. Checks, uploads and saves
  are limited to 30 a minute for an organization, together.
- **No secrets.** Every line of every text file is checked the way a template's files are, and a
  file that is not text is searched for the shape of a key. Name the secret the skill needs and add
  it under Secrets, on your firewall.
- **Plain paths.** Letters, digits, dots, dashes, underscores and spaces; no `..`; no file or
  folder whose name starts with a dot or a dash; no two files that differ only in capitals; no path
  that is both a file and a folder. No characters that cannot be seen, in a path or in a text file.
  A byte-order mark at the start of a text file is taken off.
- **A script is text.** A file that is marked to be run, or starts with `#!`, must be readable
  text. One with a byte that is not text is refused: it could not be shown or checked line by line.
- **`controlclaw.yaml`** (optional), beside `SKILL.md`: a `title`, a `category`, `todo` items and
  `steps` of the kind `controlclaw.setting`, written as in a template (see
  [agent templates](agent-templates.md#controlclaw-settings-in-a-template)). No other kind of step:
  a skill that needs a script run at install, a plugin or an OpenClaw setting is a template that
  carries the skill.

```yaml
# controlclaw.yaml
title: Shop on Amazon
category: Shopping
todo:
  - { id: login, title: Add the Amazon login, why: It signs in with it., go: add-secret, secret: AMAZON_LOGIN }
steps:
  - id: amazon-access
    title: Allow amazon.com
    controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: amazon.com, effect: allow } }
```

What a zip may be:

- One folder around everything is fine (`my-skill/SKILL.md`); it is removed.
- `__MACOSX`, `.DS_Store`, `Thumbs.db` and `desktop.ini` are left out, and the editor says so.
- A link, a file with a password, a zip in the very-large format (zip64) and a zip split in parts
  are refused.
- The zip is unpacked on the server, in memory. Its own list of files is checked before anything is
  unpacked, and unpacking stops at the limits whatever that list says. Each file is checked against
  the checksum the zip gives for it.

### Importing one from ClawHub or GitHub

**Import**, next to New skill, copies a skill someone else published into your organization's
skills: one exact version of a skill on ClawHub, or one folder of a public GitHub repository at one
exact commit. Owners and admins.

It has two steps.

1. **Look it up.** Give the publisher and the skill (ClawHub), or the owner, the repository, a
   branch, tag or commit, and the folder the skill is in (GitHub). You can paste the skill's page
   address instead; it is only read for those parts. ControlClaw fetches the skill and shows it.
   Nothing is saved.
2. **Save.** Stores exactly the files the preview showed, as a new skill, or as the next version
   when your organization already has a skill of that name. Nothing is fetched again, so what is
   saved is what you read. A preview is kept for 30 minutes.

What the preview shows:

- **Where it comes from**: the source, and the exact version or the full commit. A branch or a tag
  is resolved once, and the commit is what is saved.
- **Every file in full.** Files that can be run (scripts, and anything marked executable) are
  listed first and named in a notice. A file that is not text is listed with its size.
- **What was left out**, and why: links (never followed), ClawHub's own record file.
- **For ClawHub: its scan of the release** (the status and each scanner's verdict) and the hash it
  lists for each file. What ControlClaw downloaded must be exactly those files with those hashes,
  or nothing is imported. A release ClawHub marks as blocked, held or malicious is refused. Any
  other status than clean is shown as a warning. This is ClawHub's check, not ControlClaw's.
- **The licence**, as the source states it, or that it states none. A `LICENSE` file in the folder
  comes with the skill; for a GitHub folder that has none, the repository's is copied in as
  `LICENSE.repository`. Whether your organization may use the skill is yours to check.
- **A comparison** with your current version, file by file, when the name already exists.
- **Problems**, by the same check an upload passes (a secret in a file, the name of a skill that
  comes with every agent, too large). A skill with a problem is shown and cannot be saved: an
  import never changes the files. Download it, edit it, and use Upload instead.

Afterwards:

- The skill is marked **Imported, not written by your organization**, on its page and where it is
  installed on agents. Its page says where each imported version came from, who fetched it and
  when, the licence, and ClawHub's scan result at the time. A version edited here later keeps the
  mark and says which version was the imported one.
- **Nothing follows the source.** There is no update from ClawHub or GitHub. To take a newer
  version, import again and read the comparison.
- **Nothing is installed.** Installing on agents is the same separate step as for any skill.
- Activity has a row: "Imported the skill … from ClawHub (…)".

Limits and what cannot be imported:

- 10 look-ups an hour for an organization.
- Only public skills and public repositories. ControlClaw sends no account or token, and none can
  be given. For anything private, or on another host (GitLab, a server of your own), download the
  folder and use Upload.
- A repository of more than 25 MB at that commit. Git LFS files and submodules are not fetched: the
  preview says when the folder has them.
- GitHub allows ControlClaw a small number of look-ups an hour without an account, shared by every
  organization. When it is used up the message says so; Upload still works.

### Versions

- **Edit** opens the editor with the current files. Saving makes the next version (2, 3, …). You can
  write one line on what changed.
- A saved version is never changed. The name cannot change either; another name is another skill.
- Older versions are kept, 50 for a skill. Past that the oldest go, and they also go, oldest
  first, when the organization is at its 100 MB. A version an agent was given is never removed.
  Nothing shows older versions yet: the version list, the diff and sending an update to agents come
  with a later step of the plan.
- **Delete** removes the skill and its versions. An agent that has it keeps its copy, and the one
  version that agent was given is kept (out of sight) until no agent has it, so the copy is still
  known by its hash. The name is free for a new skill at once.

### Where a skill is kept

In ControlClaw's database, where ControlClaw can read it. Not on your firewall. The editor says
this where you save. It is the same as for an organization's templates: ControlClaw hands the files
to the agents a person chooses them for.

## What to know

- **An agent's own skills are never touched.** Installed skills go to `~/.openclaw/skills/<name>/`.
  The agent's own stay in its workspace (`skills/`) and its Workshop folder, and nothing ControlClaw
  runs writes there.
- **A template does not remove a skill.** It installs, corrects, and switches on or off.
- **Updating the agent puts our skills back** as that version ships them. An edit the agent made to
  one of them is lost then.
- **No secrets in a skill.** A skill folder is refused before anything runs when any line of any
  file sets a value under a key that names a credential (`HUBSPOT_TOKEN=…`, `apiKey: …`) or has the
  shape of a token or a private key. Limits: 100 files, 256 KB a file and 1 MB in all. A folder cannot bring its own
  `.controlclaw.json` or `.openclaw/`; those are written at install.
- **Who a skill is from is decided by the console, not by the agent.** The record beside an
  installed `SKILL.md` is a file the agent can write. The console lists a skill as ours only when
  its name is one of ours, and as your organization's only when the template it holds for that
  agent carries a skill of that name. It marks either when the files are not the ones it expects. A
  folder that only says it is from ControlClaw is listed under "Written by this agent".
- **An existing agent needs Update once** to show its skills. Until then the tab says so.
- **What leaves the agent** for this page is each skill's name, where it is, whether it is on and
  ready, what it is missing by name, and for installed skills a version and two hashes. No skill
  content, not even a description. To read a skill, open it on the agent's Files page.

## How it works

**Importing.** The console server fetches, never the browser and never an agent
(`skill-import-fetch.ts`, `skill-import.server.ts`):

- It fetches from three hosts only: `clawhub.ai`, `api.github.com` and `codeload.github.com`, over
  HTTPS on port 443. No address a person typed is ever fetched: each address is built by the server
  from parts that are held to a pattern (letters, digits, dots, dashes, underscores; never `..`).
- A redirect is not followed; it is an error. The host's name is resolved once, every address it
  has must be public, and the connection goes to an address that was checked.
- Each request has a time limit (20 seconds, 30 for a repository) and a size limit counted as the
  bytes arrive: 1 MB for JSON, 2 MB for a ClawHub zip, 25 MB for a repository.
- No git is run. A repository is fetched as a tarball of one commit, read in memory: only regular
  files under the folder that was named are kept, a link is never followed, a path that climbs out
  refuses the archive, and unpacking stops at 30 MB. A zip is read by the same code as an upload.
- The preview's files are kept in `skill_import_preview` with their hash; Save stores those rows.
  The same table's rows of the last hour are the count of look-ups.
- A version's source is in `org_skill_version.source` (migration 0113), written by the server from
  what it fetched and never edited.
- ClawHub's HTTP API is not documented as stable. An answer that is not the expected shape is
  reported as "ClawHub answered something this version of ControlClaw does not understand", and
  nothing is imported.

- The agent's management service runs `openclaw skills list --json` and hashes each folder in the
  managed folder as it is now (up to 100 folders; a folder is hashed again only when a file
  changed). The console asks for this with its own key (`GET /skills`), checks every name and value
  against a fixed pattern, drops what does not pass, and stores nothing. Installed skills and
  OpenClaw's own come first in the list, so any number of skills in the agent's workspace cannot
  push them out of its 300 entries.
- The console compares each hash with the ones it has: for our skills, built into it from
  `packages/skills` (`builtin-skills.generated.ts`); for a template's skills, kept with the
  template's steps when it was saved and copied to the agent when it was chosen.
- The switch is `POST /skills/enabled` with the same key. The agent accepts it only for a skill it
  has, and writes `skills.entries.<name>.enabled` with `openclaw config set`, one switch at a time,
  trying again when OpenClaw says its config changed meanwhile. This is one of the few changes the
  console's key can make on an agent. It cannot install or edit a skill.
- The `.controlclaw.json` beside an installed `SKILL.md` (source, id, version, the hash that was
  installed) is for the template step: it is how a run tells an untouched skill from one that was
  edited on the agent.
- The ControlClaw skills live in `packages/skills` and reach an agent through the Ansible
  role (`scripts/deploy-skills.sh`).
- The directory: `app/(skills)/lib/org-skills.server.ts`, with the tables in
  `lib/db/schema/skills.ts` (`org_skill`, one row per skill; `org_skill_version`, one row per saved
  version with its files). The one check a skill passes is `checkDirectorySkill` in
  `packages/templates/src/skill-directory.ts`; the zip reader is `app/(skills)/lib/skill-zip.ts`.
  The limits are in one place, `SKILL_LIMITS` and `SKILL_DIRECTORY_LIMITS` in
  `packages/templates/src/skill-names.ts`.
- Skills on agents: `app/(skills)/lib/skill-installs.server.ts`. `org_skill_default` is the list
  for new agents; `skill_apply` is one hand-out (kind `create`: the skills one new agent starts
  with); `agent_skill` is what the console installed on an agent and how it went. The Skills tab's
  "From your organization" group and Remove go by `agent_skill`, never by the record on the agent.
- A new agent learns its skills where it learns its template (`GET /api/vm-agent/template`, the
  `skills` field). It fetches each as its own payload from the bundle route
  (`?template=sks-<version id>`): one skill, up to its 1 MB, with files that are not text as base64.
  The console hands a payload only to the agent it was recorded for, while that hand-out is open
  (one hour), and checks the stored files again first.
- On the agent, `cc-runbook skill <file> --hash <hash> --as <id>` checks the payload with
  `checkDirectorySkill` (the check the console stores a skill by), compares the hash, and runs the
  skill's own settings steps and the install from a folder it removes afterwards. The install record
  says `organization`. Creating an agent asks for no code, so this path must not reach an agent at
  work. Three rules on the agent keep it so (`rust/bins/vm-agent/src/platform/templates.rs`, `startSkills`):
  - **New is the born stamp.** `/etc/controlclaw/born` is a root-owned file with the time the box
    became this agent, written once by first provisioning and by the ready pool at claim, never by
    an Update, and not writable by the agent's user. "New" is under one hour since that time (`NEW_AGENT_HOURS`, the same as for the template it was created with),
    tested on every attempt. An agent with no stamp (every agent from before the stamp) is never
    new. `src/born.ts` is the one place that reads it, shared with the templates' own use of
    "new" (`docs/infrastructure.md`, "The born stamp").
  - **Once, and only what was named the first time.** The first take writes down the id and the
    exact payloads and hashes. Every later attempt installs those and nothing else.
  - **The agent's own record can only close the window.** When the agent is no longer new the
    record is marked done, whatever happened, and done stays done.
- The agent's software says with each ask what it can do (`?can=templates_org,skills_start`). An
  agent whose software does not say `skills_start` is handed nothing and its hand-out is closed at
  its first ask, as "its software cannot start with skills". An agent that is named skills and is
  not new tells the console so once (`notNew`), and keeps a closed record.
- A hand-out is closed when every skill is in, when its hour is up and its agent asks, when
  someone opens the Skills pages after that, and by the ten-minute sweep (`closeStaleStarts`), so a
  deleted agent's hand-out does not stay open. A later report never turns "installed" back into
  "not installed" unless it carries a runner's report that says so.
- The MCP tool `agents_create` does not take the shown list (`startSkills`), so an agent created
  through MCP starts with none of the organization's skills.
- `POST /skills/remove` on the agent (the console's key) deletes a managed folder whose record says
  `organization` and unsets `skills.entries.<name>`. OpenClaw 2026.9.9 has no command for removing a
  skill. The console calls it only for a skill it has an `agent_skill` row for, with the hash it
  holds; the agent answers `changed` and removes nothing when its folder has another hash.
- A version named by an `agent_skill`
  row, by a `skill_apply` that is still open, or by a Bulk create of the last 30 days
  (`agent_batch.skills`) is pinned: `pinnedVersions` in `org-skills.server.ts` is the one place
  that says so, and nothing removes a pinned version.
- `org_skill_rate` counts an organization's checks, uploads and saves for the current minute.
- The console shows our skills from `builtin-skill-files.generated.ts`, written by
  `pnpm --filter @controlclaw/skills gen` next to the hashes (a test fails when it is out of date).
- `SKILL.md` is rendered with `react-markdown` and no raw HTML: markup in the file is shown as text,
  a link goes only to an `http`, `https` or `mailto` address, and a picture is never loaded.
- Tests: `pnpm --filter @controlclaw/templates test` (the check), `app/(skills)/lib/skill-zip.test.ts`
  (the zip reader) and `app/(skills)/lib/org-skills.e2e.test.ts` (saving, versions, roles).
