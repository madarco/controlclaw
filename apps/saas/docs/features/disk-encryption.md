# Your disks are encrypted

Everything of yours on a box — your agent's files and conversations, its browser logins, your
channel tokens, your model keys, the certificate authority your agents trust — sits inside an
encrypted container on that box's disk. A copy of the disk, on its own, is nothing but ciphertext.

The interesting part is **who holds the key**, because it is not us, and it is not a password you
have to remember either.

## Your boxes open each other

Your agent's disk is opened by your firewall. Your firewall's disk is opened by any one of your
agents. And the part that makes it work: **each box's half of that lives inside its own encrypted
disk.**

So a copy of one disk is useless, and a copy of *every* disk is useless too. The thing that opens
your agent's disk is inside your firewall's, and the thing that opens your firewall's is inside your
agent's. Neither can be read without the other already being open.

In the normal course of things you never see any of this. A box reboots for a kernel update, asks a
box next to it, and comes back. Nobody types anything.

An agent assigned from the [ready pool](ready-pool.md) creates its encrypted container and keys
after your organization claims it. No disk key or Tang identity is shared between customers.
Both members must confirm their partner binding before the pool releases the pair as ready.

One line you will see once per new agent, in grey: **"Disk pairing with <agent> waited for it to
finish setting up"**. A new agent pairs with your firewall a minute before the firewall has heard of
it (each box learns its partners once a minute from ControlClaw), so the first try is turned away
and the next one, a minute later, works. It used to show as a red "Refused to open this disk", which
looked like somebody else on your network. It only reads this way for one of your own boxes in its
first two hours; any other refusal is still shown in red.

## A new agent pairs its disk

A new agent's disk is encrypted from its first minute, and your firewall gets the key to it a few
minutes later, once both boxes have heard of each other. In between, the agent's card and its
Encrypted disk section say **Pairing its disk**. It takes about five minutes from the moment the
agent is created, and the card clears by itself.

While an agent's disk is not paired, nothing but a recovery key could open it after a restart of
its server (which recovery key: see [Which recovery key opens a box](#which-recovery-key-opens-a-box)).
So the console **asks first**, in words, before anything that restarts or powers off
that server:

- **Hard reboot**, **Power off** (both under the arrow next to Restart) and **Change size**, on the
  agent's page.
- For ControlClaw's operators: Hard reboot from the admin panel, taking a snapshot, and restoring a
  snapshot that was taken while the disk was not paired.

The question is "This agent's disk is not paired with your firewall yet. If you go on, it comes
back locked and only the recovery key you had when this agent was created opens it." It says "your
recovery key" only for an agent that named today's key. An owner or admin can go on. It is a warning, not
a lock: an agent that hangs while unpaired can still be rebooted, and what an agent says about its
own disk cannot stop you.

**When no recovery key could open the disk either**, the console does not say one could. That
is the case in a new agent's first minutes, before the agent has sealed its disk's passphrase to
the organization's recovery key and told the console; an agent that is never paired and never gets that far stays
so. Then nothing at all could open the disk after a restart, and everything on the agent would be
lost:

- In the agent's first 15 minutes the action is **refused**, with that reason. Waiting is all it
  takes. Deleting the agent stays possible.
- After that it is asked with a stronger question: "everything on this agent is lost", and the
  agent's **name has to be typed** to go on. That is for an agent that is truly stuck.
- A connected app is refused with a fixed sentence here too.

**An agent that never said anything about its disk** ("Disk may be locked" below) is asked itself
before the console asks you, the same way its Encrypted disk section asks it, so the two say the
same thing. The agent's name has to be typed whatever it answers:

- It answers that it is locked: the question is "This agent says its disk is locked", and says that
  if so a restart changes nothing on the disk and loses nothing. The name is still typed, because
  the console cannot check that answer.
- It does not answer: the console does not know. The question says both cases (already locked, so
  nothing is lost; still open, so a restart could lose everything).
- It answers that its disk is open: the usual question for a disk nothing could open afterwards.

The agent is waited for up to five seconds, once per action. A connected app's call does not ask
it at all.

What else the card and the section can say:

| It says | What it means |
| --- | --- |
| **Pairing its disk** | A new agent, in its first hour, whose disk has no partner yet. Minutes. |
| **Disk not paired** | An older agent whose disk has no partner any more, for example after your firewall was rebuilt. It pairs again by itself when the firewall is running: check the Firewall page. |
| **Disk may be locked** | An agent that has said nothing about its disk for more than a quarter of an hour after it was created. Its server was probably restarted before the disk was paired, so the disk is locked, and a box locked that early cannot tell the console. The console asks the box itself when you open its Encrypted disk section: if it answers that it is locked, the section offers the place to paste the recovery key. If the box does not answer, the section says that support is needed. |
| **Locked. Only the recovery key you had when this agent was created opens it.** | Locked, and it had no partner when it was last open. No other box will open it. It says "your recovery key" for an agent that named today's key, and says "Nothing here can open it yet" when no sealed passphrase reached the console. |

- If the agent last said "not paired" and has not reported for five minutes, the console no longer
  knows. It asks all the same, and says that it does not know.
- **A connected app cannot go on for you.** Stopping or resizing an unpaired agent through the MCP
  server or a tool is refused with one fixed sentence that says why and that it can be forced only
  on the agent's page in the console.
- An automatic update does not reboot a box whose disk has no partner. The agent's health check
  then says **Restart waiting: this disk is not paired**, so a restart that waits is seen, also when
  pairing never completes.
- Restart (which only restarts the agent's software) is not a restart of the server and is never
  asked about.
- An agent whose software is older than this does not say whether its disk is paired, and is
  treated as paired, as before.

**Your firewall and your brain** have the same window. A new brain's disk is paired with the
firewall a few minutes after it is created, and a new organization's firewall has no partner until
its first agent has paired with it. The console does not ask before their Hard reboot. What covers
them: an automatic update does not reboot them while they wait for a partner, and one that comes
back locked says so and is opened with the recovery key like any other box. A firewall with no
agent at all has no partner by design, so its automatic restart is not put off.

## When nobody is home

If every box in your organization is down at once — a power event at the provider, both moved at the
same time — then there is nothing to ask, and the boxes wait. The console shows
**Locked — waiting for another box** with how long it has been waiting.

Two things are true about that state, and both matter:

- **It usually fixes itself.** Whichever box comes up first opens the other. The boxes keep asking,
  every minute, indefinitely.
- **You can open one yourself, with the recovery key** your browser made and showed you once, at
  sign-up or when you turned on backups. If you have replaced it since, a box made before that is
  opened by the earlier one ([Which recovery key opens a box](#which-recovery-key-opens-a-box)). Open your firewall first and every agent follows
  within the minute. One box is enough for the whole organization. On the box's Disk card, paste the
  key or drop the `controlclaw-recovery-key-….txt` file you downloaded; the file is read in your
  browser, only its `ccrk1 …` line is used, and it is not uploaded.

A locked agent shows **Disk locked** on its card on the overview and on the Agents page; a locked
firewall shows it on the overview's firewall notice. Each one takes you to that box's Encrypted disk
section.

### Which recovery key opens a box

A box seals its disk's passphrase to your organization's recovery key. The box names that key in
what it reports, so the console can say which one opens it.

- Its Encrypted disk section says either "This agent says its passphrase is sealed to your current
  recovery key" or "... to a recovery key that is not the one you have now". It is the box's own
  statement: nothing signs it.
- If you paste a key that is not the one the box names and it does not open the disk, the page
  says so: "This is not the key this agent was sealed to."
- A box with older software does not name it. The console then cannot tell, and everywhere it would
  have said "your recovery key" it says "the recovery key you had when this agent was created".

### When you replace your recovery key

Replacing the key (Settings, Backups, **Replace it**) goes through your firewall, and you confirm
it with the code your firewall sends. The message names the new key's fingerprint and says how many
boxes' disks will be sealed to it. Check the fingerprint against the one the dialog showed you.

After the code, your firewall seals its own disk to the new key and has each agent do the same. No
box is restarted and nothing else changes on it.

- **A box that is on and reachable** is done within a few minutes.
- **A box that is off or out of reach** is done within five minutes of answering again.
- **A box whose disk is locked** cannot do it: its passphrase is inside the locked disk. Open it
  with the previous key. It is sealed to the new key after.
- **A box on older software** is done after you update it.

**Keep your previous recovery key until every box is on the new one.** A box keeps its old seal
until the new one is in place, so until then the previous key is the one that opens it. The Backups
page says "Disks on this key: 3 of 5" under your recovery key and lists each box still on an
earlier key with the reason. Your firewall sends you one message when the last box is done.

That message says you no longer need the previous key only when every box your firewall has ever
known answered that it is sealed to the new one. If it stopped waiting for one (an agent the console
says was deleted, or one it could not reach for a week), the message says how many boxes are
sealed, names each one that is not with the date it stopped waiting and the key it was last sealed
to, and tells you to keep the previous key if you may still need them. For boxes the console says
were deleted it adds that, if they really are, you no longer need the previous key. A deleted agent
stays in your firewall's record, so it is named again after each later replacement.

Two things it does not do:

- **It is for a lost key, not a leaked one.** The disk's passphrase stays the same. Someone who has
  your previous key and an old copy of a box's sealed passphrase can still open that box's disk.
- **A key saved without a code moves no disk.** When nobody is approved on a channel, your firewall
  takes a new key without a code, for backups. It does not seal any disk to it. The page says
  "Disks were not moved to this key" with **Confirm**: approve someone on a channel, press it, enter
  the code, and the boxes are sealed to the key.

If your boxes were made before you last replaced your key, they are still sealed to the earlier
one. After you update your firewall and agents, the firewall seals them to your current key and
sends you a message saying so, provided that key was confirmed with a code.

This is also why **your first agent cannot be created until you have a recovery key.** Without one
there would be no way into a box whose neighbours are all down, and we would rather stop you at the
start than explain that later.

## Making the recovery key

You make it before your first agent, in one of two places:

- **At sign-up.** Onboarding has a *Recovery key* step between *Configure agent* and *Choose plan*.
- **In the New agent dialog**, if your organization has no key and no boxes yet (for example, it
  signed up before the onboarding step existed). The dialog shows the key first, then the usual form.

Either way the key is made in your browser and shown once, with *Copy* and *Download*, and you type
*I saved it* to go on. Only its two public halves are sent to us. It is the same key Backups uses, so
the Backups page shows it as saved afterwards; you do not make a second one there.

There is no confirmation code at this point: your organization has no firewall and no approved
channel yet, so there is nobody to send one to. The key is marked *accepted without a code* on the
Backups page, the same as a first key the firewall takes when nobody is approved on a channel. Your
first firewall is handed the key when it starts, and prints its fingerprint on its serial console.
From then on, replacing the key goes through the firewall and its confirmation, as before.

An organization that already has a firewall but no key (one from before encrypted disks) sets it
from Settings → Backups. The New agent dialog says so and links there.

**If you lose your recovery key and every box is down, the data is gone.** We cannot open it. That is
the same promise as backups, and it is the price of the other sentences on this page.

## What this protects you from, and what it does not

Being plain about this is the point, so:

**Protected.** Your disk at rest. An image of a box sitting in our provider account, a disk read by
someone at the data centre, a drive that was decommissioned without being wiped, a copy that leaked
out of our account — all of it is ciphertext. The copies *we* keep of your settings are in the same
position: the key that opens them moved onto the encrypted disk, so we cannot read them either.

**Not protected: a box that is running.** While a box is up, the key is in its memory. What keeps
people out of a running box is what always did — we hold no key to it, its SSH port is shut, and no
account on it has a password that works, so even the provider's console shows a login prompt nobody
can get past.

**Not protected: somebody who can start a machine inside your network.** We provision your boxes, so
we can. A copy of a box, started on your private network while its neighbour is down, will be opened
by that neighbour — because a box asking to be opened is locked, and a locked box has nothing to
prove who it is with. We make that hard and we make it visible rather than pretending otherwise: only
your boxes' own addresses can ask, a box that is already running is refused, there is a limit of one
open per box every ten minutes, and **every single disk open appears on your Activity page** with the
time and where it came from. If you see one you did not expect, that is the thing to ask us about.

Your firewall is the box where this matters most, since it holds your tokens and your certificate
authority. If that residual risk is not acceptable for your organization, tell us: a firewall can be
taken out of this scheme entirely and given a passphrase only you know, at the cost of someone having
to type it every time the firewall reboots.

## Making an agent's storage larger

An agent keeps its files, memory and workspace in storage of its own, inside the encrypted
container. A new agent's storage is 20 GiB, which the console shows as 21 GB. An owner or admin can
make it larger while the agent keeps running.

**Where.** On the agent's page, **Add storage** under the Disk meter on the Home tab. When the
agent's own storage is 85% full or more, the Doctor tab offers the same button.

**What you choose.** The dialog shows the size now, how much is in use, and up to three larger
sizes: 11 GB more, twice the current size, and the most the server can spare. You pick one and
confirm. It takes a few seconds. Nothing restarts, and no confirmation code is asked for.

**It cannot be made smaller again.** The confirm step says so.

**How large it can get.** The storage is a file on the server's own disk, next to the system. The
agent works out the limit itself: the server's disk, less what the system uses, less 10 GiB kept
free for updates and logs. Measured on new agents on 12 October 2026:

| Server disk | Size of agent | Largest storage |
| --- | --- | --- |
| 40 GB | Small in Europe | No room: it stays at 21 GB |
| 80 GB | Standard in Europe, Small elsewhere | 57 GB |
| 160 GB | Large in Europe, Standard elsewhere | 137 GB |

**When there is no room**, the dialog says so: free some space (the Files tab), or contact support
for a server with a larger disk. Changing an agent's size adds memory and CPU, not disk, so it does
not help here. Today the way to a larger disk is a new agent at a larger size, started from this
one's backup, and a backup archive is limited to 5 GB.

**When it is not offered.**

| The dialog says | Why |
| --- | --- |
| Update this agent to add storage | The agent's software is from before this. Press Update on the Home tab. |
| The agent is off | Turn it on first. |
| The agent's disk is locked | Open the disk first (see above). |
| This agent has an update waiting, a restore in progress, a snapshot being copied, or is being resized | Those use the disk. Wait for them to finish. |
| This agent was created before agents had storage of their own | Agents created before 26 September 2026 have no encrypted container. |

Members can open the dialog and see the sizes. Only owners and admins can grow.

**Activity** records each grow with who did it and both sizes: "Grew the storage of marcobot from
21 GB to 43 GB".

**Sizes in the dialog and on the meter can differ by 1 GB.** The dialog names the size of the
container; the meter shows the filesystem inside it, which is slightly smaller.

**Backups and snapshots.** A backup holds files and no size, so a backup taken before a grow
restores fine after it. A restore needs free space for the files it brings back: if it fails for
lack of space, add storage and restore again. A whole-server snapshot taken before a grow puts the
storage back at its old size; grow it again.

## Boxes made before this

A box only gets an encrypted disk when it is built. Agents created before 26 September 2026 have a
plain disk, and their page says so. Replacing a box gives it one; there is no way to encrypt a box
underneath a running agent that we would trust with your data.

**A development box is never encrypted.** It has no firewall, so it has nothing to open it, and it
would need a person at every reboot. Development boxes are for trying things, not for anything real —
which is what their page has always said.

## For operators

- **Pairing.** The box's disk report carries `partners`, the number of partner boxes its disk is
  bound to (from `cc-secure status`, sent by `cc-secure-daemon` only while the disk is open). The
  console keeps it in `vm.disk_partners`, and the count a snapshot was taken at in
  `vm_snapshot.disk_partners`. `app/(vm)/lib/disk-pairing.ts` is the rule: `pairingOf` answers
  paired, pairing, lost, unknown or silent, from the count, the report's time (`disk_seen_at`, five
  minutes), the agent's age and whether disk encryption is on. `assertPairedOrConfirmed` throws a
  `PRECONDITION_FAILED` whose `data.confirm` is `disk-unpaired`; the dialogs
  (`UnpairedConfirm.tsx`) show its message and send the action again with `confirmUnpaired: true`.
  It is called by `hardRebootBox`, `runPauseVm`, `startResize` and the admin's Hard reboot, for
  agents only; snapshots ask through `askUnpaired`. A snapshot the system takes before an update
  is not held up: it is recorded with 0, and its restore asks.
- **Recoverable.** `recoverableDisk` is true when the console holds the sealed passphrase
  (`disk_recovery_blob`) and a report of the box was accepted (`disk_unlock_identity`).
  `confirmPairing` reads both off the row, so no caller can leave them out. When false:
  `disk-unrecoverable-wait` for the agent's first 15 minutes (no override), then
  `disk-unrecoverable`, which needs `confirmUnpaired` and `confirmName` equal to the agent's name.
- **A box that never reported.** For a `silent` agent the disk view calls the box's `/__cc/disk/status`
  although the console does not know it to be locked. Its identity is not pinned (no report was ever
  accepted), so what answers at the agent's own address is believed, as on first sight. The pairing
  question makes the same call (`askPairing`, `disk-pairing.server.ts`) and passes the answer on as
  `probe`. Every answer gives `disk-unrecoverable` (confirm and the agent's name): `locked` with the
  heading "This agent says its disk is locked", `no-answer` with words that say it is not known,
  `open` with the general words. The answer only chooses the words, because it is not
  authenticated: the console fetches it over ordinary TLS with no identity to check, and Caddy on
  the box sends `/__cc/disk/*` to `127.0.0.1:3101`, which any local process could bind while the
  daemon was not listening there. So the daemon of an agent or a brain now keeps that port for its
  whole life and answers `{ locked: false }` once the disk is open (`serveDisk` in
  `cc-secure-daemon`). A firewall still lets go of it, because its AI judge listens on the same port
  once the disk is open; the console does not ask a firewall unprompted. A box with the older daemon
  leaves the port free while its disk is open.
- **One call, five seconds, no tools.** The box is asked with a 5-second wait (`SILENT_PROBE_MS`),
  and only by a call that has not yet got the name typed, so the call that comes back with the name
  does not ask again. A tool call never asks: `viaTool` (`lib/orpc.ts`) is true for the MCP server's
  calls (they carry a principal) and for the console's WebMCP tools (they send `x-cc-tool`), and the
  handlers pass it on as `noProbe`. A tool gets the fixed refusal either way.
- **Unlocking with another key.** When a pasted key does not open the sealed passphrase and the blob
  names a different key, the page says "This is not the key this agent was sealed to" with both
  tags (`sealedToAnotherKey`). The key is always tried first: the name in the blob is the box's own
  word and never a reason to refuse a key.
- **Re-sealing after a replacement.** The firewall runs the loop (`rust/bins/mitm-agent/src/core/disk_reseal.rs`):
  its target is the recovery key it holds, and only when that key was confirmed with a code
  (`tofu: false`). It runs `sudo cc-secure reseal <public key>` on itself, then calls
  `POST /disk/reseal { publicKey }` on each agent's vm-agent with a firewall token of purpose `disk`,
  every five minutes until each box answers with the key's tag. The firewall keeps a record of every
  agent it has pinned or been told of, with the last seal tag that agent named in its own answer
  (the token carries the agent's id, and a vm-agent takes it only for its own) and when and why the
  wait for it was ended. Nothing is removed from it on the console's word, and every round's roster
  is the whole record. The closing message is computed from the record: "you no longer need the
  previous key" only when every agent in it named the new key in this round; otherwise each agent
  that did not is named. If the record or the pins could not be read even once, the firewall keeps a
  flag in the record and never says that sentence again: there may be agents it does not know.
  Agent ids that are not the shape of an id are left out of the record. `cc-secure reseal` writes the new
  blob beside the old one, checks it names the key it was given, and renames it into place; a
  failure before the rename leaves the old blob. The console cannot start this, name the key or mark
  a box done. It shows the count from the tags in the boxes' own blobs (`disk-seals.ts`) and the
  reasons from `disk_reseal` on the firewall's heartbeat, and keeps replaced public keys in
  `org_backup_settings.recovery_key_history` so it can name the key a box is still sealed to.
  Plan: [`docs/plans/recovery-key-reseal.md`](../../../../docs/plans/recovery-key-reseal.md).
- **Which recovery key.** `cc-seal` writes `to` into the sealed blob: `sha256:` and the first 8
  bytes, in hex, of SHA-256 over the raw recovery public key (`recoveryKeyTag` in
  `packages/backup-envelope`; the vector pins it on both sides). The box reports the blob as it is
  and the console stores it as sent in `vm.disk_recovery_blob`, so
  `disk_recovery_blob->>'to'` is the query. `recoveryKeyOf` compares it with the tag of
  `org_backup_settings.recovery_public_key`: `current`, `other`, or `unknown` (no tag, or no key on
  record). A box sealed before this role has no `to` until it seals again (`cc-secure rekey` or
  `reseal`); nothing makes it do so yet. The tag is not the fingerprint shown on the Backups page,
  which is BLAKE2b and which a box's Node cannot compute without a library.
- **Snapshots.** `unpairedSnapshotWarning` and `unpairedRestoreWarning` take `recoverable` and the
  key state. For a restore both are read off the agent's row as it is now: a disk's passphrase is
  the same in the snapshot and today unless the box was rekeyed in between.
- **Tools.** No tool input has `confirmUnpaired` or `confirmName`. `toolError` (`lib/tools/errors.ts`) turns the
  refusal into `reason: "disk_unpaired"` or `reason: "disk_unrecoverable"` and one fixed sentence each; nothing of the server's message is
  passed on.
- **The role ships first.** The box reports the feature `disk_partners` when the role's marker
  (`/etc/controlclaw/disk-partners`) is there. Only for such a box does the console write a 0 down
  itself when a person confirms an action on a new agent that has not reported yet
  (`disk-pairing.server.ts`): the box's own next report corrects it. A console deployed before the
  role leaves no 0 behind.
- **Why `cc-reprovision` changed.** An automatic update reboots the box when a package needs it
  (`CC_UPDATE_MODE=auto`). Nobody is there to be asked, so the script does not start that reboot
  while `cc-secure list` is empty on a box with an encrypted disk (`disk_has_partner`), for every
  kind of box except a firewall whose list of partners is empty (no agents). The ready pool needed no change: a pair is released only after each box proved its
  binding (`/api/internal/ready-pool/complete`).

- **An agent's shared notes are inside the container too** (`docs/features/shared-notes.md`): the
  `notes` entry of `luks_binds` mounts a root-owned folder of the container at
  `/var/lib/controlclaw-notes`. The role writes `/etc/controlclaw/notes-in-container` on such a box.
  While the box is locked that path is an empty folder on the plain disk, and the helper that
  writes notes (`cc-notes`) does nothing there. An agent that gets the entry by an Update has the
  mount added by the same play, with no reboot.

- **The first recovery key is saved before there is a firewall.** `backups.keyRequirement` says
  whether an org needs one (`recoveryKeyRequirement` in `(vm)/lib/disk-encryption.ts`, also what
  `assertRecoveryKeyForFirstBox` uses), and `backups.setFirstKey` (`runSetFirstRecoveryKey`) stores
  both public halves with the fingerprints the firewall would compute, `recoveryTofu = true` and
  `recoveryAwaitingFirewall = true`. It refuses when the org already has a key or a firewall. The
  first firewall's heartbeat reports no key; because of that flag it is not treated as a rebuilt
  firewall, and `maybeRebindRecovery` sends it `backup.recovery.rebind`. The flag clears once a
  beat reports the key. Both boxes' LUKS vars read the same stored public key.
- An org that paid before the onboarding step existed sits at `paid` with no agent.
  `getProvisioningProgress` returns `needs_recovery_key`, the provisioning page sends it to the
  wizard's key step, and saving the key calls `onboarding.resumeProvisioning`, which re-sends
  `agent/provision.requested` (or provisions inline with `ONBOARDING_SKIP_PAYMENT`).

- Design, and every limit spelled out: [`docs/plans/disk-encryption.md`](../../../../docs/plans/disk-encryption.md).
  The security claim is in [`docs/security-design.md`](../../../../docs/security-design.md#disk-encryption).
- **Growing an agent's storage** (`docs/plans/agent-storage-growth.md`). `cc-secure grow <gb>` does
  four things with the container mounted: `truncate` the image, `losetup -c`, `cryptsetup resize
  --key-file` (the key file is inside the container), `resize2fs`. None of them writes the LUKS
  header: a header backup had the same sha256 after five grows and five reboots on a real pair.
  Stopping after any step leaves a filesystem smaller than its device, which is valid, and `cc-secure
  size` reports it as `pending`; `grow` with the same number finishes it. `grow`, `bind`, `unbind`,
  `rekey`, `reseal` and `mount` share `flock` on `/run/cc-secure/lock`, so a grow waits for the
  daemon's once-a-minute beat and the other way round. The lock is in a directory only root can
  enter, because `flock` works on a file opened for reading: a lock file the box user could open
  is one it could hold for ever. `bind` is the one step under the lock that talks to another
  machine (clevis fetches the partner's advertisement with no timeout of its own), so it is given
  60 s and killed with whatever it started: a partner that accepts and never answers no longer holds
  the lock. The limit is `maxGb` from `cc-secure size`: the disk the
  image is on, less what is used outside the image, less `RESERVE_GB` (10).
- The vm-agent runs it through two sudoers lines on agent boxes only (`cc-secure size`, and `cc-secure
  grow` with one to four digits, written as a regular expression, which needs sudo 1.9.10 or newer;
  Ubuntu 24.04 has 1.9.15) and serves `GET /storage` and `POST /storage/grow`, both on the
  control plane's allowlist (`CONTROL_PLANE_ROUTES`), with the reasoning written there. Console:
  `(agents)/lib/storage.ts` (rules and copy), `storage.server.ts`, `storage.rpc.ts`
  (`agentStorage.get`, `agentStorage.grow`), `GrowStorageDialog.tsx`, demo at `/demo/agent-storage`.
  Nothing is stored: the size is read from the agent each time, and the Activity event is
  `storage.grown`. A grow can take up to 160 s when it waits for the box's lock, so `/api/rpc` has a
  `maxDuration` of 300 s; and when the grow call gets no answer the console reads the size once
  more, so a grow that did happen still gets its Activity line. A 401 from the agent reads as "did
  not accept the request", never as "Update this agent".
- **Freed space after a reboot (open).** `clevis luks unlock` opens the mapping without
  `allow_discards`, so a box that has rebooted once does not give freed space back to the server's
  disk: the image only grows. A grow does not depend on it (the limit counts what the image
  occupies), but a container that was once full keeps that space on the server's disk. The fix is
  not in this release; see the plan's results.
- Box side, in the Ansible repo: `disk-encryption.yml`, and the three scripts `cc-secure` (the only
  thing that touches the container), `cc-secure-daemon` (the one long-running unit that owns it), and
  `cc-seal`.
- `cc-secure.service` is `Type=notify` with `TimeoutStartSec=infinity`, and every service that reads
  the container declares `Requires=` on it — so they **queue** while a box is locked rather than
  failing. `systemctl --failed` on a locked box is empty; the state to look at is
  `systemctl status cc-secure`.
- **`cc-reprovision` refuses on a locked box, and the play asserts the mount before anything writes a
  key.** Both guard the same silent failure: `/opt/controlclaw/keys` is inside the container, so on a
  locked box it is an empty directory, every existence guard misses, and a run would regenerate the
  box's identity on the plain disk and then hide it under the bind mount.
- A shell-access grant means the disk key must be assumed known: a root shell reads the master key out
  of the kernel, and changing a keyslot does not change that. The box's page says so after a grant and
  offers a rebuild. There is deliberately no quiet rekey.
- `POST /api/vm-agent/disk` is the only channel. It is signed with the box's unlock identity rather
  than its box key, because the box key is inside the container and a locked box has to be able to say
  it is locked. The route's comment explains why that is proportionate.
