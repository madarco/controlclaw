# Google Drive folders on your agent

Pick folders in your Google Drive and they appear on your agents as ordinary directories. The agent
reads and writes them with the tools it already has; you open the same files in Drive, in Google
Docs, or on your own machine.

Set it up from the **Google Drive folders** card on **Integrations**, next to the Google card. It
opens its own page, **Integrations → Google Drive folders**.

They are different from the Google Drive **app connection** in the Integrations catalog, which lets an
agent call the Drive API one action at a time. Separate credentials, and you can have either without
the other.

## The two ways to connect

Each mount reaches Drive as a Google identity, and your firewall is what holds it. There are two
identities to choose from, and you pick one for the whole organization:

| | **Use your connected Google account** | **Advanced: use a service account** |
| --- | --- | --- |
| What it is | the [Google account](google-account.md) your firewall already holds | a key you create in your own Google Cloud project |
| Setting it up | nothing to do, it is already there | a Cloud project, a service account, a key file, and share each folder with its address |
| Change files in an ordinary My Drive folder | **yes** | no, Workspace only |
| What a mount can reach | everything that account's Drive access allows | only the folders you shared with the key's address |

**Pick the connected Google account if you want the agent to write anything.** A service account owns
no storage of its own, and a new file in an ordinary My Drive folder has to belong to somebody who
does. So Drive refuses the write however you shared the folder. On that route read-write needs a
**shared drive** or **domain-wide delegation**, both Google Workspace features. On a personal Gmail
account it is read-only, full stop.

**Pick a service account if reach matters more than writing.** It owns nothing and starts with access
to nothing, so what a mount can touch is exactly the folders you shared with it. That is a tighter
boundary. The connected account's boundary is whatever you shared *into* that account, which is why we
suggest making a Google account for the agents rather than using your own. See
[what the credential can reach](#what-the-credential-can-reach-honestly).

**Change connection** on the Drive folders page switches source later. The folders you added stay. They
are remounted with the new identity, so a folder that identity cannot see stops working until you fix
the sharing.

## Using your connected Google account

Nothing to create. Your firewall already holds the account, and the Drive folders page borrows it.

1. Connect a [Google account](google-account.md) with **Drive** ticked, if you have not. *Read only* is
   enough to mount folders read-only; **Full** is needed for a read-write one.
2. On the Drive folders page, **Connect Drive folders**, leave **Use your connected Google account**
   picked, tick **Let agents change files** if any folder will be read-write, and **Connect**.
3. Open a folder in Drive as that account, copy its link, and **Add folder**.

There is no sharing step: the account already has its own Drive.

**"Only its own files" cannot be used.** With Drive set to *Only its own files* (`drive.file`), Google
answers for files that app created and nothing else. A folder you already have would mount **empty**
rather than be refused, which looks like the tighter setting working and is the one setting that cannot
work at all. So connecting Drive folders on that grant is refused, and the message says the fix:
reconnect Google with Drive on *Read only* or *Full*.

**Folders under Computers cannot be written to.** Drive for desktop puts your synced machines under
**Computers**, and Google refuses to create files there through the API for everybody, whatever the
account. Reads work. Adding such a folder read-write fails with that reason. Mount it read-only.

**The folders unmount together if the account stops working.** There is one credential now. If the
grant is revoked or expires, the page says so and every folder goes down until it works again. Nothing
needs undoing: they come back when the account does.

**Reconnecting Google with less narrows the folders too.** Go from Drive *Full* to *Read only* and the
folders you mounted read-write become read-only. Nothing breaks and nothing unmounts, but the agent
stops being able to save; the page says which folders and what to do about it. Going the other way
needs nothing here: reconnect with *Full* and the writes come back on their own.

## Using a service account

The advanced route, unchanged. That identity is a **service account** in your own Google Cloud
project, and the folders it can see are exactly the ones you share with it. Nothing else in your Drive
is reachable, even in principle.

**Advanced: use a service account** in the connect dialog walks you through it. The short version:

1. In the Google Cloud console, pick or create a project and enable the **Google Drive API** for it.
2. **IAM & Admin → Service Accounts → Create service account.** It needs no roles and no user
   access — skip both optional steps.
3. On that account's **Keys** tab, **Add key → Create new key → JSON**. Your browser downloads a
   `.json` file.
4. Drop that file on the dialog, or click **Choose a file**. The page reads it in your browser and
   shows the account's address, which ends in `.iam.gserviceaccount.com`, with a **Copy** button.
5. In Google Drive, share each folder you want with that address — **Viewer** for a folder the agent
   only reads, **Editor** for one it may change. Google warns you it is not a Gmail account; that is
   expected.

If you would rather paste the file's contents, open **Paste the key instead** under the drop zone.
A dropped file and a pasted one go to your firewall the same way.

The page checks the file before anything is sent. It must be a service account key, with a
`client_email` ending in `.gserviceaccount.com` and a `private_key`. If you drop something else,
it says what the file is instead. The most common mix-up is the OAuth client file
(`client_secret_….json`): that one is for the [Google account](google-account.md) integration, and
the message links there.

Tick **Let agents change files** if any folder will be read-write. Without it every folder is
read-only no matter what you shared in Drive, and the read-write option is greyed out.

**Read-write needs more than Editor permission.** A service account owns no storage, and a new file
in an ordinary My Drive folder has to be owned by whoever created it — so Drive refuses the write
even when you shared the folder as Editor. Reads are unaffected. A read-write folder therefore has to
be either on a **shared drive**, which owns its own files, or reached through **domain-wide
delegation** so the account acts as a real person who has storage. Both are Google Workspace
features. Adding a read-write folder checks this by writing a file and deleting it again, so you find
out when you add the folder rather than when the agent's work fails to save.

## The credential never reaches the agent's box

Both routes work the same way here.

What lands on a box is a **folder id and a placeholder string**. Your firewall swaps the placeholder
for a real access token as the traffic passes through it. The box never sees the token, never sees a
refresh token, and never talks to Google's token endpoint. So there is nothing on the box to steal and
nothing on it to expire. A box that has been off for a month mounts its folders when it comes back,
because the credential it holds is a string that means "ask the firewall".

Each agent gets its own placeholder, so one copied off one box is worthless on another. Taking a
folder away from an agent takes effect on the firewall, which is why it works even if that box is
asleep or compromised.

On the service-account route, ControlClaw's servers pass the key through once, encrypted, and keep no
copy. Your firewall holds it. On the connected-account route nothing is sent at all: your firewall
already has that credential, and Drive folders read it where it sits. One refresh loop keeps it alive
instead of two.

**Why you paste a link instead of picking a folder.** Google's file picker only works with a scope
that grants access to files you pick one at a time — picking a *folder* with it grants nothing about
that folder's contents. A picker here would look helpful and hand over an empty directory, so the
dialog asks for the folder's address instead.

## The Drive folders page

The top line says where things stand, the same line the card on Integrations shows: **Not set up**,
**Connected, no folders yet**, **2 folders on 3 agents**, **The key was refused**, or **Your Google
account is not working**. Next to the count it says when a mount has a problem, or when a replacement
was refused and the one you had is still in use. Under the line is one sentence naming which of the two
credentials the mounts run as, because the two reach very different things and somebody arriving on the
page later has to be able to tell without opening anything.

Under that are the connection, the folders, and a switch per agent on each folder. The connection
block names the source: the Google account's address, or **Service account** with the key's address and
a **Copy** button, so it is there whenever you share another folder.

Once it is connected and there are no folders yet, the list shows the three things to do next. On the
connected-account route:

1. **Open a folder in Google Drive** signed in as that account.
2. **Copy the folder's link** — **Share → Copy link**, or Drive's address bar.
3. **Click Add folder** and paste that link.

On the service-account route step 1 is **share a folder with the address** instead, which is shown
there with a **Copy** button: open the folder in Drive, click **Share**, paste the address and pick
**Viewer**. Pick **Editor** only if the folder is on a shared drive and you want the agent to write to
it.

## Adding a folder

**Add folder** takes the folder's link, a name, whether the agent may write, and
which agents mount it. The link can come from **Copy link** in Drive's Share dialog or from the
address bar; both forms work, including the ones with `?usp=sharing` or `/u/1/` in them. The name is
the directory name: a folder called `Notes` appears at `/home/controlclaw/drive/Notes`. It is there
in the terminal, in the **Files** page (under `drive/` in the agent's home), and in anything the agent
runs.

The folders are not in the agent's working folder (`~/.openclaw/workspace`). Until November 2026
they were, under `Drive/`. OpenClaw's own repair tool reads every file in that folder before it
changes anything, and each file in a mounted Drive folder was a download. On an agent with three
folders an update ran for hours ([T-oc114](../../../../docs/ops/t-oc114-schema-migration.md)). An
Update moves the folders of an older agent: each one is unmounted and mounted again at the new place.
Nothing in Drive changes. Only the empty mount folders are removed, then `Drive/` if it is empty; a
folder there with files in it (written while it was not mounted) stays in the working folder, in
Files and in backups.

The agent finds them in ControlClaw's instructions, a file outside its working folder that ControlClaw writes
and OpenClaw adds to every conversation. It lists each folder's name, its full path, and whether the
agent may write to it. It is updated within half a minute of a change here, and the folders' part is removed when the agent has no
folders. The agent's own `AGENTS.md` is not touched. Because the folders are outside the working
folder, they are not in **Download workspace** or in a backup; their files are in Drive.

Eight folders per organization, four per agent.

Each folder's row has a switch per agent. Turning one on mounts the folder on that box; turning it
off unmounts it. Every change needs a confirmation code once somebody is approved on a channel, the
same as connecting an app or a model provider.

## What each row tells you

Under a folder, per agent: whether it is **mounted**, how much disk the local cache is holding, how
many files are still waiting to upload, and how many failed. **Refresh** asks the boxes again rather
than showing you what they last said.

A mount that is not up says why — starting, failed, or waiting for a working credential (which names
the source: the service account key, or your Google account). The box's own log has the detail; the
agent's **Logs** page is where to read it.

## Things worth knowing before you rely on it

- **Google Docs, Sheets and Slides do not appear at all.** Drive stores no file for them, and the
  export it offers instead arrives **empty** through a mount — measured on a real box: a Doc showed up
  as `Test.docx`, reported zero bytes, and read as zero bytes. An agent would summarise a blank
  document as though it were the real one, so they are hidden instead. A folder containing only
  Google-native files therefore looks empty on the agent. To work with those, use your
  [Google account](google-account.md) or the Google Drive **app connection** in the catalog.
- **A read-write folder is last-writer-wins.** If you and the agent save the same file within a few
  seconds, one version lands and the other is in that file's version history in Drive. Nothing is
  merged and nothing is lost, but nothing is reconciled either.
- **Deleting in a mounted folder deletes in Drive** — into your bin, so it is recoverable there.
  This is the one place the Files page's "there is no bin on the box" does not apply.
- **Changes you make in Drive can take up to five minutes to show up.** The agent's own writes are
  visible to it immediately. Press **Refresh** on this page to pull them through at once — Drive's
  change feed does not reach a folder shared with a service account, so the five minutes is a
  directory cache expiring rather than a notification arriving.
- **A folder with a great many files is slow the first time** it is listed, and every file the agent
  reads is cached on the box's disk, capped at 2 GB per folder.
- **"Google is limiting requests from … right now"** means Google is throttling that account. It
  is not a sharing problem, and nothing needs changing. Adding a read-write folder writes a small test
  file to check the folder can be written, and your firewall tries that three times over about 20
  seconds before it gives up. Nothing is saved when it fails. Try again in a few minutes, or add the
  folder read-only, which needs no test write.

## What the credential can reach, honestly

The agent's box never holds the Google credential. What the box *can* do is ask your firewall to make
any Drive call the token allows, because the placeholder it holds is accepted for any request to
Google's API host. So the question that matters is what the token allows, and the answer differs by
source.

**A service account** allows exactly the folders you shared with its address, because it owns nothing
and starts with access to nothing.

**Your connected Google account** allows everything that account's Drive access allows, **not only the
folders you listed on this page**. The page says so before you connect, because it is the price of being
able to write. Mounting one folder does not narrow the token to that folder, and nothing in the Drive
API lets us do that. This is why the [Google account](google-account.md) page suggests making an account
for the agents and sharing into it what they need. Then "everything that account can see" is a short
list you chose, and your own Drive is not on it.

We cannot narrow it further at the firewall either. Your firewall sees the folder id when an agent lists
a folder, and could refuse a listing of some other folder. But a request to read or write one *file*
carries only that file's id, and nothing in it says which folder the file is in. So folder-by-folder
enforcement at the proxy is not possible, and what you shared in Drive is the boundary that counts.

### Egress rules, if you want them

We do not add any egress rules for Drive automatically. An earlier design did, and it broke uploads
and subfolders: rules match on a fragment of the request path, Drive's uploads use a different path
prefix from its reads, and listing a subfolder mentions the subfolder rather than the one you chose.

If you want Drive traffic pinned on your **Egress** page, these three work, in this order:

| Priority | Domain | Path contains | Effect |
| --- | --- | --- | --- |
| 100 | `www.googleapis.com` | `/drive/v3/` | allow |
| 101 | `www.googleapis.com` | `/upload/drive/v3/` | allow |
| 120 | `www.googleapis.com` | — | block |

What they buy is that the Drive token cannot be spent on a different Google API on the same host.
They do **not** scope it to your chosen folders, for the reason above. Leave out the 101 rule and
read-write folders stop being able to save.

## Who can do what

Connecting or changing the credential, adding and removing folders, and mounting them on agents are for
**owners and admins**. A member sees the same folders and the same mount health with none of the
controls.

**Mounting a folder is decided here, not on the Google page.** Step 4 of the Google page picks which
agents may use `gog`, the Google tool. It does not gate Drive folders. An agent gets a folder because you
turned its switch on here, and that is its own confirmation-code change. So on the connected-account
route, an agent you did not tick on the Google page can still reach that account's Drive through a folder
you mounted on it. Two pages, two decisions, and both say so.

## If something is wrong

- **"The caller does not have permission"** on a folder — on the service-account route it was not
  shared with the key's address, or was shared with a different one; the address is on the page, and it
  ends in `.iam.gserviceaccount.com`. On the connected-account route, that account cannot see the
  folder: open it in Drive while signed in as that account, and if you cannot, share it with that
  address.
- **The folder mounts but is empty** — on the service-account route, Drive applied the sharing to the
  folder and not its contents; re-share the folder itself rather than the files inside it. On the
  connected-account route, check Drive is not set to *Only its own files* on the Google page: that grant
  answers only for files the app created, so every existing folder looks empty.
- **A read-write folder is refused when you add it** — Google will not let the identity create files
  there. On the connected-account route the usual reasons are a folder somebody else owns that is not
  shared with that account as **Editor**, and one under **Computers** in Drive for desktop, which the
  API refuses for everybody. On the service-account route it is either the same sharing (share the
  folder with the key's address as Editor) or the storage-quota rule: use a shared drive, or
  domain-wide delegation. The message says which. Mounting it read-only always works. If the message
  says Google is limiting requests instead, see the note above: that one clears up on its own.
- **"Google Drive API has not been used in project … or it is disabled"** — on the service-account
  route step 1 was skipped, or was done in a different project from the one the key belongs to. On the
  connected-account route it is the Cloud project behind your OAuth client; the Google page's **Enable**
  button opens the right page.
- **Every folder says it is waiting for a working credential** — your firewall has none. The connection
  block at the top of the page says what Google told it.
- **Every folder went down at once, and the page says your Google account is not working** — the grant
  was revoked or expired. Fix it on the [Google page](google-account.md) and the folders come back;
  nothing here needs undoing.
- **A read-write folder went read-only on its own** — the Google account was reconnected with Drive on
  *Read only*. The connection block says so. Reconnect with *Full* and the writes come back with no
  change here.
- **"It is for the Google account integration, not for Drive folders"** — you dropped the OAuth client
  file. Download the service account's key from its **Keys** tab instead.
- **"Your firewall's software predates Drive folders"** — update it from the **Firewall** page.
- **A folder you removed is still on a box** — it is taken down the next time that box reports in.
  A box that was off when you removed the folder catches up when it comes back.

## Not in this version

- **A different credential per folder.** The source is chosen once for the organization. A folder that
  needs the other identity means switching the whole connection.
- **Scoping a mount to one folder at the firewall.** Not possible through the Drive API, for the reason
  in [what the credential can reach](#what-the-credential-can-reach-honestly).
- **The whole workspace in Drive.** The agent's working directory holds git checkouts, package
  installs and files it rewrites constantly, none of which behave on a network filesystem. A
  scheduled one-way backup of the workspace into Drive is the sensible version of that want, and is
  not built yet.
- **Search across a mounted folder** from the Files page. You can browse to a file; you cannot search
  for one.

## How it is built

- **Firewall**: `rust/bins/mitm-agent/src/channels/drive/mod.rs` (the `drive.*` commands, the consent code, the
  whole-mount-set push, `whyWritesFail()`, `onGoogleAccountChanged()`), `drive-store.ts`
  (`/opt/controlclaw/state/drive.enc` — for a service account the key and the access token minted from
  it; for a borrowed one **nothing**, `secret` and `access` are both null; plus a per-agent placeholder;
  on `FIREWALL_BACKUP_FILES` and in the self-restore rebind map), `drive-tokens.ts`
  (`ServiceAccountTokenSource` signs a JWT and exchanges it; `BorrowedGoogleAccount` reads the live
  token through `GoogleFirewall.driveAccess()`; `OAuthTokenSource` exists and is unused).
  `credentials()` emits one vm-scoped proxy entry per agent, swapping on `www.googleapis.com`.
  A borrowed account is skipped by `refreshDue()`: `google.ts` already refreshes that credential, and
  `drive.credentials()` re-reads it through the accessor, so there is one refresh loop and no second
  copy of the refresh token.
- **Agent box**: `rust/bins/vm-agent/src/boxside/drive.rs` and `routes/drive.ts`. `POST /drive/apply` takes
  the firewall's signature with `purpose: "drive"`, writes the mount set, and launches
  `cc-drive-apply` detached — bringing the mounts up outlasts the 25 s the firewall waits, so the
  route answers 202 and `GET /drive/status` is where the outcome lives.
- **Ansible** (`controlclaw-ansible`): `roles/controlclaw/tasks/rclone.yml` pins rclone by version
  and checksum, installs `cc-drive.target` and `cc-drive@.service`, and orders `openclaw.service`
  after the mounts. `files/cc-drive-apply` reconciles the units against the mount set, drains a
  departing mount's write-back queue, and reports health to `drive-mounts.json`. Everything on disk
  is keyed by a slug, not the folder name: systemd unescapes `%i` after expanding it, so a name with
  a space or a hyphen produced a unit whose `EnvironmentFile` path did not exist.
- **Control plane**: `app/(drive)/lib/drive.server.ts` (the changes, the `/ready` push, the mount
  health cache), `drive.rpc.ts`, `drive.schema.ts`; tables `drive_account`, `drive_folder`,
  `drive_assignment`, `drive_mount_state`, `drive_change` in `lib/db/schema/drive.ts`. Same shape as
  the app integrations, and they share `useFirewallChange`.
- **Console**: `app/(drive)/components/` — `DriveFoldersCard.tsx` (the Integrations card),
  `DriveFoldersPage.tsx` (`/dashboard/integrations/drive-folders`), `DriveFoldersPanel.tsx`,
  `DriveFoldersSteps.tsx` (the three steps an empty folder list shows, step 1 per source),
  `ServiceAccountAddress.tsx` (the address with its Copy button), `ConnectDriveDialog.tsx` (which source
  first, because everything under it differs — the steps, the pitfalls, whether there is a key field at
  all), `ServiceAccountKeyField.tsx` (the key file drop, read with the browser's file API into the same
  string the paste box holds, so both reach `drive.connect` unchanged), `AddDriveFolderDialog.tsx`,
  `useDriveChange.ts`. The drop zone itself is `components/JsonFileDrop.tsx`, shared with the Google
  account's OAuth client file. `/demo/drive` renders every state of the card, the key step and the panel
  on both sources without a backend. Spec: `e2e/drive.spec.ts`.
- **Plan and reasoning**: [`docs/plans/drive-folders.md`](../../../../docs/plans/drive-folders.md) —
  why a service account rather than OAuth, why `drive.file` plus the Google Picker cannot work, what
  rclone does that the design had to be shaped around, and (§13, T-78) why the borrowed account holds
  nothing of its own.

Related: [`integrations.md`](integrations.md) (the app connection, and the firewall that holds both
credentials), [`files.md`](files.md) (the explorer a mounted folder shows up in),
[`firewall.md`](firewall.md).
