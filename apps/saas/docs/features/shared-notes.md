# Shared notes

Shared notes are what an organization wants every agent to know: products and prices, who is who,
house rules, a glossary. People write them once, as Markdown. Agents search them and do not change
them.

You write, upload and version sets of notes on the Shared notes page and mark them for new agents.
A new agent starts with the marked sets and finds them with its memory search. An agent's Skills
tab lists the sets it has, says when one was changed on the agent, and can put it back or remove it.

A set is put on agents that already run from its page, with a confirmation code
([below](#putting-a-set-on-agents-that-already-run)).

Not built yet: the always-loaded file (see below). The plan is
[`docs/plans/shared-notes.md`](../../../../docs/plans/shared-notes.md).

## The Shared notes page

**Shared notes** is a tab of **Templates** (sidebar, under Configure), next to Skills. It lists your
organization's sets. Everyone in the
organization can open the page and read a set. Only owners and admins see New notes, Edit, Delete
and the list for new agents.

A **set** is a name and a folder of Markdown files.

- The **title** and the description are for people. They can change with any version.
- The **name** is the set's folder on an agent: lowercase letters, digits and dashes. It never
  changes; another name is another set. A set and a skill may have the same name.
- Every file is found by the agent's memory search and costs nothing per message.
- One file can be marked **always loaded**. **This is not used yet**: the console keeps the mark,
  and agents find that file with their memory search like the others. OpenClaw only loads such a
  file from inside the agent's workspace, and ControlClaw does not write there. The file is at most
  4,000 characters.

## Writing or uploading a set

**New notes** opens the editor with one file. Add files by path (`prices.md`, `people/sales.md`).
**Upload a Markdown file or a zip** fills the editor; nothing is saved until you press **Save
notes**. **Check** asks the server whether the files are a valid set. Check and Save answer with
every problem, in words.

What a set has to pass:

- **Markdown only.** Every file is named `.md` and is text. Nothing in a set is run: a file marked
  to be run, or that starts like a script, is refused.
- **Limits.** 200 files, 256 KB a file, 2 MB in all. An upload is at most 2 MB. An organization
  keeps 50 sets. Notes are free on every plan.
- **No secrets.** Every line is checked the way a skill's files are.
- **Plain paths.** The same rules as a skill's files: no `..`, no name that starts with a dot or a
  dash, no two files that differ only in capitals, no characters that cannot be seen.
- **The always-loaded file** is one of the set's files and at most 4,000 characters.

A zip is read the way a skill's zip is (links, passwords and oversized archives are refused; what a
Mac adds is left out), with a set's larger limits.

## Versions and deleting

- **Edit** saves the next version. A saved version is never changed. Choosing another file as the
  always-loaded one is a change, and so a new version.
- Older versions are kept, 50 for a set, and share the 100 MB an organization's skills and notes
  may take together. A version an agent was given is never removed.
- **Delete** removes the set. New agents no longer start with it. An agent that has it keeps its
  copy until the set is removed from that agent.

## Where a set is kept, and who can repeat it

In ControlClaw's database, where ControlClaw can read it. Not on your firewall. ControlClaw hands
the files to the agents the set is put on, and **every one of those agents can repeat what is in it
to whoever talks to that agent**. So a set holds nothing that should stay inside. The editor says this where you save.

**On an agent whose disk is encrypted, the notes are inside the encrypted part**, with the agent's
keys and OpenClaw's own folder. While that disk is locked the notes cannot be read or changed: the
agent's Skills tab names the sets as locked, Put it back and Remove are not offered, and nothing is
written on the plain part of the disk. They are there again when the disk is open. On an agent
whose disk is not encrypted the folder is on its ordinary disk.

## Notes for new agents

On a set's page, **Give to every new agent** puts it on the list every new agent starts with, next
to the skills marked for new agents. At most 10 sets.

- The New agent dialog and Bulk create name the sets under the skills, each with a link, before
  you press Create. Create confirms exactly the list you were shown; if it changed meanwhile nothing
  is created and the list is shown again.
- No confirmation code, as when any agent is created.
- An agent that already runs is not touched. Put the set on it from the set's page
  ([below](#putting-a-set-on-agents-that-already-run)).
- The agent takes its sets once, in its first hour, with its starting skills.
- An agent whose software is older than shared notes says so. The set's page then lists that agent
  as "Not put on the agent: its software cannot take shared notes yet", at once and not as a
  failure. Its skills are installed as before.

## Putting a set on agents that already run

On a set's page, under the list for new agents, owners and admins see every agent of the
organization with what it has of this set: the current version, an older one, or none. It works
as it does for a skill ([skills](skills.md#installing-a-skill-on-agents-that-already-run)):

1. Tick the agents and press **Install on N agents**. Up to 20 at a time.
2. Each agent fetches the set and checks that it is the version you are installing. Nothing is
   put in place yet.
3. Your firewall sends **one confirmation code** for the agents that are ready. The message says
   "Put the shared notes", the set's name, the version of its files, the agents, how many files
   it has and their size, whether one file is loaded into every conversation, and whether the put
   **replaces** a set of that name an agent already has (and on which agents). When an agent
   changed the set it was given, the message starts with "The agent's copy was changed there;
   this overwrites those changes."
4. You type the code. Each agent puts the files in its notes folder and the page shows how each
   went.

What to know:

- **The agent enforces the code**, as for a skill: it takes the set only with its firewall's
  ticket for that request and those files.
- **Older software.** An agent needs software that takes notes with a code, and so does the
  firewall. The page says "Update the agent first" or "Update your firewall" and offers no
  Install for it.
- **The name you confirm is the name that is written.** A set's hash covers its files, not its
  name, and the name is the folder on the agent. The agent keeps the name the message showed and
  takes the files only under that name; the runner checks it again. The same files handed out
  under another name are refused and nothing is written.
- **An agent whose disk is locked** says so when it is asked to get the set ready, before any code
  is asked for. It is left out and shown as "this agent's disk is locked"; the others go on. Remove
  says the same for such an agent. Open the disk first.
- **An agent whose role has no notes folder yet** does not offer this: it reports that it takes
  notes with a code only when its helper (`cc-notes`) is there. Update the agent.
- **Remove from N agents** takes the set off the ticked agents with no code and shows each
  agent's answer.
- **A connected app or an agent's request** can start the same install and the same remove:
  [`mcp.md`](mcp.md#what-the-app-can-do). The code is sent to you and typed by you either way.

A newer version of a set reaches an agent the same way, from the set's page or from the
**Update to version N** button on the agent's Skills tab
([versions and updates](skills.md#versions-and-updates)).

## On an agent

An agent's **Skills** tab has a **Shared notes** group with every set on that agent.

- **From your organization's shared notes**: the console put it there.
- **Carried by the template this agent has**: an `openclaw.notes` step of its template put it there.
- **Written on the agent**: neither. Someone, or the agent, put it there by hand.

**The notes folder is protected from accidental edits, not from the agent itself.** What is true
on an agent today (checked on a box, OpenClaw 2026.9.9):

- The folder belongs to root. An agent tidying its files, or a script writing in the wrong place,
  cannot change a set.
- The helper that writes the folder runs through `sudo`. OpenClaw's own service runs with
  `NoNewPrivileges`, so in the agent's own shell `sudo` is refused, and the agent cannot run the
  helper directly.
- That is not a wall. The agent's user has its own service manager (`systemctl --user`, kept
  running for meetings), and a command the agent starts through it is outside that restriction:
  there `sudo cc-notes` works. An agent that sets out to change its notes can.
- Nothing is signed.

What you get instead:

- The agent reports the hash of each set as it is now. The console compares it with the hash of the
  version it sent, and the row says **Changed on this agent** or **Not on this agent any more**.
- **Put it back** restores the set as it was sent. It needs no code, because nothing new reaches
  the agent: the agent takes only the version it recorded when the set was first given to it, and
  the console hands out only a version it recorded for that agent. If the agent's own record of
  the set is gone, Put it back is refused; remove the set from that agent instead.
- **Remove** deletes a set from that agent, also one that was written on the agent. No code: it
  only takes knowledge away. The set stays on the Shared notes page.

The agent finds a new or changed set within seconds, with no restart.

## In a template

A template can carry a set:

```yaml
steps:
  - id: products
    openclaw.notes: { set: products, from: files/notes/products }
```

The folder is `files/notes/<set>` in the template, holds only Markdown, and counts in the
template's size limits. Applying the template replaces the set on the agent with the template's
files. On an agent, `cc-ensure notes set=products from=files/notes/products --dir <template>` does
the same by hand. A step with no `from` names one of the console's sets; that is not built yet.

## How it works

- A set is a row of the skills directory with `kind: "notes"`: `org_skill` (one row per set),
  `org_skill_version` (one row per saved version, with `always_path`), `agent_skill` (what was put
  on which agent), `org_skill_default` (the list for new agents). Migration 0107 adds the `kind`
  column and puts it in the unique keys. Versions, pins, deleting, the rate limit and the size an
  organization may store are the skills' own code (`storeDirectoryVersion`, `deleteDirectoryRow` in
  `app/(skills)/lib/org-skills.server.ts`).
- The check is `checkNotesSet` in `packages/templates/src/notes-directory.ts`. The hash names the
  files and which one is always loaded. The limits are `NOTES_LIMITS` in
  `packages/templates/src/skill-names.ts`.
- The server is `app/(notes)/lib/org-notes.server.ts`; the pages are under `app/(notes)/components`.
- For a new agent, a set is one more entry of the hand-out its skills are in
  (`app/(skills)/lib/skill-installs.server.ts`). It is fetched as its own payload from the bundle
  route (`?template=snt-<version id>`): `{ kind: "notes", hash, set, files }`, handed only to the
  agent it was recorded for, checked again first.
- An agent is handed notes only when its software says `notes_start` with its ask. The agent
  reports a set with a runner step of kind `openclaw.notes`.
- **On the agent** (the Ansible role's `shared-notes.yml`): the folder
  `/var/lib/controlclaw-notes/sets/<set>/` is root's, and so is every folder above it. On an agent
  with an encrypted disk `/var/lib/controlclaw-notes` is a folder of the container, mounted there by
  `cc-secure` (the `notes` entry of `luks_binds`; an Update adds the mount to a running agent with
  no reboot), and `/etc/controlclaw/notes-in-container` says so: with that marker there and no
  mount, the helper refuses (exit 69, "the agent's disk is locked") and the vm-agent reports
  `notesLocked`; `/usr/local/sbin/cc-notes` (`put <set> <folder>`,
  `remove <set>`, `list`) is the one thing that writes it, and one sudoers line lets the agent's
  user run it. The helper takes only ordinary `.md` files, within a set's limits, at most 60 sets,
  and moves a set in whole from a work folder beside the notes folder
  (`/var/lib/controlclaw-notes/work`, root's alone, which nothing indexes). It does nothing at all
  unless the notes folder, the work folder and every folder above them are real folders of root's
  that nobody else can write: whoever owns a folder above could put a link in their place, and a
  helper that runs as root would follow it. That is why the notes are not under `/opt/controlclaw`.
  A run that is killed half way loses no set; the next run puts it back. It reads the staged folder as the calling user, not as root, and
  with a time limit on each read, so it cannot be used to read a file that user may not read or be
  made to wait for ever. Its refusals are tested by `tests/cc-notes.test.sh` in the Ansible repo.
  The vm-agent's service has no `NoNewPrivileges`, which is why it can call the helper and the
  agent's shell cannot. `memory.search.extraPaths` (the key OpenClaw 2026.9.9's config schema has; an item is a
  path or `{ path, pattern }`) names the folder. The role adds it once, after OpenClaw is
  installed, keeping any paths that are there, and only when it read the list for certain;
  otherwise it writes nothing and the next Update tries again (`cc-notes-search-path`). Changing it
  restarts OpenClaw; a box that has it is not restarted, and a set that arrives later needs none.
- `cc-runbook notes <file> --hash <hash> --as snt-…` (`packages/templates/src/notes-install.ts`)
  checks the payload with `checkNotesSet`, compares the hash, and runs one `openclaw.notes` step
  (`kinds/notes.ts`), which stages the files and calls the helper. The agent's own record of a set
  is `~/.controlclaw/notes/<set>.json`: where the set came from, its version and its hash.
- The agent's skills report (`GET /skills`) has `notes`: each set's name and the hash of its files
  now. A set's files are read again only when the folder changed (by each file's inode, size and
  change time, which the agent's user cannot set back on root's files). The console trusts none of the rest: which sets are the organization's comes from
  `agent_skill` (`notesOn`), and `notesRows` in `app/(skills)/lib/skills.schema.ts` compares hashes.
- `POST /notes/remove` and `POST /notes/restore` on the agent, with the console's key. Restore
  takes the hash the console holds and refuses unless the agent's record has that hash
  (`TemplateService.restoreNotes`); the bundle route hands a notes version out again only to an
  agent it is recorded as installed on (`skillPayloadForAgent`).
- Tests: `packages/templates/src/notes-directory.test.ts` (the check),
  `packages/templates/src/notes-install.test.ts` (the step, the installer, the report),
  `rust/bins/vm-agent/src/platform/skill_files.rs` (the hand-out, put back, remove) and
  `app/(notes)/lib/org-notes.e2e.test.ts` (saving, versions, roles, the hand-out, the Skills tab's
  rows, put back and remove).
