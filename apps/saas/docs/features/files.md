# Files

Every agent has a home directory on its own box: what it has written, what you have given it, and
its own OpenClaw configuration. **Agents → your agent → Files** shows you that directory and lets
you work with it — `/dashboard/agents/<id>/files`.

The point is that it is the agent's real workspace, not a copy. A file you drop in is there the
next time the agent looks, and a report it wrote this morning is there for you to read without
opening a terminal.

**Where it opens depends on the agent's address.**

- An agent under `vm.controlclaw.com` (created before the move to `ccl.bot`) opens its files right
  there in the console.
- An agent under `ccl.bot` opens them in a **new tab on the agent's own address**,
  `https://<handle>.ccl.bot/__cc/files`. It is the same explorer with the same buttons, with the agent's own header and sidebar
  ([Agent pages](agent-pages.md)). The Files page in the console has an **Open files** button for it.

Why two ways: `ccl.bot` is a different site from the console, and the browser will not let the
console's page read from it with the agent's pass ([Agent access](agent-access.md#why-there-are-two-domains)).
Served from the agent itself, every request is the agent talking to itself.

## What you can do

- **Browse.** One panel: a bar with the folder you are in and the buttons, the tree on the left and
  the open file on the right. The tree loads one folder at a time and opens on `.openclaw/workspace`,
  the agent's own working folder (`SOUL.md`, `AGENTS.md`, what it writes); `~` at the start of the
  folder path takes you up to the whole home directory. Hidden files are shown. Each file has an icon
  for its kind: Markdown, settings (`.json`, `.yaml`, dotfiles), code, images, archives.
- **Preview.** The header over the file gives its name, size, when it last changed and its type.
  Markdown is rendered, code is coloured by its extension, images are shown, and anything else gives
  you a Download button. Text previews stop at 1 MB; the file is not truncated, only what is on screen.
- **On a phone** the tree and the file are two views: tapping a file opens it, and the arrow in its
  header goes back to the folder.
- **Download.** Straight from your box to your machine.

- **Edit**, in place. See below.
- **Upload**, by dropping files on the panel or with the Upload button. They land in the folder
  the path in the bar points at. 100 MB each.
- **New folder**, **New file**, **Rename**, **Delete** (behind a confirm), and **Copy path** on
  every entry (the `⋯` button) — the path in the form you would paste into a message to the agent
  (`~/notes/monday.md`).

## Editing

Open a text file and press **Edit**. Markdown opens in a rich editor that looks like the preview
(the same font, headings and code blocks), and everything else opens in a code editor with line
numbers and colouring for its language. **Save** writes the file back to your box and returns
you to the preview; **Cancel** throws the changes away. ⌘S (Ctrl+S on Windows and Linux) does the
same as pressing Save, and a dot next to the file name means there is something unsaved.

Markdown has a **Source** toggle next to Save, for when you would rather see the markdown itself.
It is the same code editor everything else uses, on the raw text.

**New file** makes an empty one in the folder the path in the bar points at and opens it for editing
straight away.

Three things worth knowing:

- **The agent may be writing to the same file.** The console remembers the date the file had when
  you opened it and tells the box; if the agent has changed it since, the save is refused and you
  are asked whether to **Reload** what the agent wrote or **Overwrite** it with yours. Nothing is
  lost silently either way.
- **The editor holds the whole file, so it stops at 1 MB** — the same place the preview stops.
  Above that, download it, change it and upload it back.
- **Markdown is saved as markdown, and the rich editor rewrites it a little.** What comes out is
  the editor's own markdown, so list markers, blank lines or table padding can be tidied even in
  parts you did not touch. The Source toggle is there when that matters.

The **Edit** button is there for owners and admins, like every other write on this page. A member
gets the same preview with no Edit on it.

## Where your files actually go

Nowhere near ControlClaw. Your browser talks to your box directly, on the agent's own address,
and the file bytes go from the box to you. ControlClaw's servers supply the agent's hostname and
nothing else; no upload, download or preview passes through them, and none is stored by them.

That is also why the first thing you may see is **"This browser is not signed in"**. The box
checks you with its own 12-hour pass — the same one the Open button gives your browser. Press
**Open** once and come back; the tree loads.

## What you cannot see

- **Anything outside the agent's home directory.** Paths are resolved on the box before anything
  is opened, so `..` gets you nowhere.
- **The box's own credentials.** The directory holding the OpenClaw gateway token and the box's
  keys is refused by name as well as by location — even if something inside the workspace points
  at it. Links out of the workspace are shown in the tree, greyed out and marked `outside`, and
  refuse to open. Deleting such a link removes the link, never what it points at.

Two consequences worth knowing:

- **Deleting here really deletes.** There is no bin on the box. What a backup holds is a separate
  question — see [Backups](backups.md). The exception is a mounted Google Drive folder under
  `drive/` in the agent's home: deleting there deletes in Drive, which does have a bin — see
  [Drive folders](drive-folders.md).
- **This is the agent's workspace, and the agent writes to it too.** A file can change under you;
  press Refresh.

## Who can do what

Everyone in your organization who can open the agent can read and download. **Editing, uploading,
renaming, deleting and creating files and folders are for owners and admins**; a member sees the
same tree with none of those buttons.

The box enforces that itself, not just the console. The pass your browser gets when you press
**Open** says which role you hold, and the box refuses a write on this page from a member's pass
whatever sends it — so hiding the buttons is the polite half of the answer, not the whole of it.

This is about the file explorer, not about the agent. A member can open the agent and ask it to
write, move or delete the same files; that is what opening an agent is for. What they cannot do is
reach round this page and change the workspace directly.

Two things follow:

- **A pass your browser was given before 2026-09-23 says nothing about your role**, so the box
  reads it as read-only. If you are an owner or an admin and the page says your pass is out of
  date, press **Open** once; the new pass carries your role.
- **A role change takes up to 12 hours to reach a box.** The pass is issued when you press Open
  and the box trusts it until it expires, so somebody moved from admin to member — or removed from
  the organisation — keeps whatever their last pass said until then. Nothing new about this page:
  it is how long any agent pass lasts. To cut it short, stop the agent.

## Download workspace

**Download workspace**, at the top of the agent's own Files page, gives you everything useful in the
agent as one .zip that any computer can open. Use it to see what the agent has built up, to keep a
copy, or to move to another assistant. It is a different thing from a [backup](backups.md): a backup
is encrypted and only ControlClaw can put it back, while this zip is plain files for you.

Pressing it first shows what the zip will hold and roughly how big it is (the size before
compression; the zip itself is usually smaller). **Download** then starts an ordinary browser
download. The zip is made on the agent's own server while it downloads, and it goes from there
straight to your browser; ControlClaw never sees it and keeps no copy.

What is in it:

| Folder | What |
| --- | --- |
| `README.md` | What each folder is, and how to use it with another assistant |
| `workspace/` | The agent's working folder as it is: `AGENTS.md`, `SOUL.md`, `USER.md`, the skills it wrote, and every file it made or you gave it |
| `memory/` | Its notes to itself ([Agent memory](agent-memory.md)): `MEMORY.md`, `USER.md`, `DREAMS.md`, and the daily notes in `daily/`. The same files are also in `workspace/`; they are copied here so they are easy to find |
| `conversations/` | One Markdown file per conversation, on every channel: the channel, the date, who said what. What the agent thought and the tools it ran are left out, only the messages are kept |
| `meetings/` | One file per meeting it joined, with its notes and the transcript |
| `calls/` | One file per phone call, with the transcript. Numbers are shortened to their last four digits, as on the Calls page |

What is left out:

- **Passwords, keys and tokens.** The agent's model and channel credentials, its settings file, and
  the server's own keys are outside the workspace and are never read. Inside the workspace, files
  whose name says they hold credentials (`.env`, `*.pem`, `*.key`, `id_rsa`, `credentials*.json` and
  the like) are skipped too; the README lists them, and each one can still be downloaded on its own
  from this page. A password the agent wrote into an ordinary note is not something the box can
  recognise, so look before you share the zip.
- **Google Drive folders.** They are mounted outside the workspace (`/home/controlclaw/drive/`), and
  their files are still in Drive. Anything else mounted or linked into the workspace from elsewhere is
  left out too.
- **Caches, logs, the agent's internal databases and its search index.**

**Who can use it**: everyone who can open the Files page, the same people who can download any
single file here. Every download shows up on the agent's **Activity** page as a `files.export`
line with its size, so owners can see who took a copy.

Things worth knowing:

- **One download at a time per agent.** A second one is refused until the first finishes. Cancelling
  the download in the browser stops the agent from making the rest of it.
- **Times in the transcripts are in UTC.** The server does not know your time zone.
- **A conversation that was reset** (`/new`) stays one file, with a line where the new session
  started.
- **An older agent** (before this change) has no button. Press **Update** on the agent first.

## Limits

| | |
| --- | --- |
| Text preview | first 1 MB |
| Editing | files up to 1 MB |
| Image preview | up to 20 MB; larger images are download-only |
| Upload | 100 MB per file |
| Folder listing | first 5,000 entries |
| Deleting a folder | refused above 10,000 items — do that one from the agent's terminal |

An upload or a save is written to a temporary file and moved into place when it is complete, so a
dropped connection never leaves half a file behind, and never damages the file it was replacing.
Uploading over an existing file asks first, and a saved file keeps the permissions it had — a
script you edit here is still executable afterwards.

## Where writes show up

Every upload, save, rename, delete and new folder appears on the agent's **Activity** page as a
`files.<what>` line with the path and the size, alongside the tool calls the agent made itself.
Reading and downloading single files do not: they change nothing. A [workspace download](#download-workspace)
does, as `files.export`.

## Not in this version

- **Search.** You can browse to a file but not search for one.
- **A Files tab inside OpenClaw itself.** The same routes would serve an OpenClaw plugin; nothing
  is built yet.

## How it is built

- **Download workspace**: `GET /files/export/plan` and `GET /files/export` in
  `rust/bins/vm-agent/src/boxside/files.rs`, behind the same session cookie as every other file route
  (reading, so no `canWrite` needed). The zip is built by `src/workspace-export.ts` with `yazl` and
  streamed: one file is read at a time, and each conversation, meeting or call is turned into
  Markdown only when its turn comes, so nothing is staged on disk. The walk never follows a symlink
  and skips any directory on another device, which is what keeps the Drive FUSE mounts out whatever
  they are called. Conversations come from `src/openclaw-transcripts.ts`, which reads OpenClaw
  2026.9's per-agent database (`~/.openclaw/agents/<id>/agent/openclaw-agent.sqlite`,
  `transcript_events`) read-only. The gateway's `chat.history` would be the public way, but it only
  returns what follows the last reset. The same database holds the agent's auth profiles, which is
  why the file itself is never copied. Unit tests: `npx tsx src/workspace-export.test.ts`. The
  button is `app/(files)/components/DownloadWorkspace.tsx`, on the box page only.

- **The box's own page** (for agents not on the console's site): `GET /__cc/files` in the vm-agent
  (`rust/bins/vm-agent/src/boxside/access.rs`) serves the same `FilesExplorer`, bundled by
  `apps/saas/scripts/build-box-files.mjs` into `apps/saas/dist-box/files-ui/` (entry
  `app/(files)/box/main.tsx`). The bundle swaps three heavy imports for shims that ship less:
  `next/dynamic` → `React.lazy`, CodeMirror's ~150 grammars → the eleven an agent's workspace
  holds, and Shiki's full bundle → the grammars `languageFor` names on its JavaScript engine. About
  600 KB loads with the page; the editors load when Edit is pressed. Not tracked in this repo; the
  vm-agent build makes it and `scripts/deploy-vm-agent.sh` copies it into `controlclaw-ansible`.
- **Getting there**: the console's **Open files** calls `openAgentFiles`, which returns an open
  intent with `next: "files"`, the same route as Open (see [Devices](devices.md)). The firewall
  checks the browser and signs a `browser-login` ticket with `next: "files"`; the box's
  `/__cc/login` exchanges it for the same `__Host-cc_session` Open mints (with the same
  `canWrite`), skips OpenClaw's pairing, and lands on `/__cc/files`. An agent or firewall too old
  for this route gets "Update … to open it" in the console instead.
- **Who the file routes accept**: the box's own origin always; the console's only when it is the
  same site as the box (`sameSite` in `routes/access.ts`). For a `ccl.bot` box there is no console
  exception at all.

- Box: `rust/bins/vm-agent/src/boxside/files.rs`, mounted at `/files/*` and reached at
  `https://<handle>.<domain>/__cc/agent/files/...` through Caddy's existing
  `/__cc/agent/*` proxy. It checks the `__Host-cc_session` cookie itself — the paired browser —
  rather than the control plane's bearer JWT, which is what lets a browser call it at all. Every
  path goes through `realpath` and must land inside OpenClaw's home; `/opt/controlclaw` is refused
  by name on top of that. The cookie also carries a `canWrite` claim, copied from the login ticket. The
  firewall copies it from the open intent, and the console sets it there from the same `manageAgents`
  permission it hides the buttons behind (`app/(vm)/rpc/vm.rpc.ts`); `upload`, `write`, `mkdir`, `rename` and `delete` answer 403
  `read_only` without it, and a cookie minted before the claim existed has none. Unit tests:
  `npx tsx src/routes/files.test.ts` and `npx tsx src/session.test.ts`; the ticket's own claim is
  `npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/open-agent.e2e.test.ts"`.
- Console: `app/(files)/` — `lib/files.ts` (the `FileSource` the explorer talks to, plus the HTTP
  one), `components/FilesExplorer.tsx` (tree, preview, dialogs, the leave-guard),
  `components/FileEditor.tsx` (Save/Cancel, the Source toggle, the conflict dialog),
  `components/MarkdownEditor.tsx` (`@milkdown/crepe`) and `components/CodeEditor.tsx`
  (CodeMirror 6, grammars loaded on demand from `@codemirror/language-data`) — both pulled in
  with `next/dynamic`, so nobody who only reads files downloads them —
  `components/AgentFilesPanel.tsx` (hostname and role), `components/AgentFilesPage.tsx` (RSC,
  org-scoped lookup, 404 otherwise). `components/FilePane.tsx` holds what the preview and the editor
  share (the file-type icon, the header, the phone's back button); `lib/markdown-style.ts` is how
  Markdown reads, and `MarkdownEditor`'s CSS copies it. `components/FilesBoxPage.tsx` is the agent's
  own page (title, Download workspace, template review, explorer).
- Demo: `/demo/files` renders the agent's page inside the agent's frame over a writable in-memory
  tree; `?state=` shows one state (`readonly`, `review`, `unpaired`, `stale`, `error`, `empty`,
  `many`, `loading`, `console` for the console's panel). With no state the read-only explorer is under it, and
  `?box=http://127.0.0.1:3120/files` points it at `scripts/dev-fake-agent-box.ts`, which serves
  the real routes from a temp directory; `?robox=` does the same for the read-only explorer below
  it, which is how a box started with `--read-only` — a member's session — is driven. That script's `--tls` mode serves `/__cc/agent/files/*`
  over HTTPS, so pointing an agent's hostname at your machine makes the agent's own page work
  locally (its header says how). Spec: `e2e/files.spec.ts`
  (`CI=true PLAYWRIGHT_BASE_URL=<your dev host> npx playwright test e2e/files.spec.ts --project=files`).

Related: [`agent-memory.md`](agent-memory.md) (`MEMORY.md`, `USER.md` and `memory/` in this tree are
what the agent remembers), [`drive-folders.md`](drive-folders.md) (the `drive/` folder in the agent's home
holds the mounts, and the caps and the delete behave differently there),
[`agent-access.md`](agent-access.md) (the pass the box checks),
[`agent-browser.md`](agent-browser.md) (the other thing your browser reads straight from the box),
[`activity.md`](activity.md).

## After a template preview

When a template was previewed for the agent in the console (Apply a template), the Files page shows
a panel above the list: the files that template keeps as the agent has them, each to compare with
the template's own text and to edit. See
[agent-templates.md](agent-templates.md#the-agents-own-instruction-files). The panel reads
`GET /files/template-review` on the agent, which answers with the template's text for each such
file; the agent's own text is read and saved through the ordinary file routes, with the same
"changed since you opened it" check.
