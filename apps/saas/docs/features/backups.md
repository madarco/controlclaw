# Backups

An agent lives on a box: its files, its settings, its memory of what you have talked about. Backups
take a copy of all of that, encrypt it **on the box**, and put the encrypted copy somewhere safe.
ControlClaw stores that copy and cannot read it.

Find them on an agent's page under **Backups**, and for the whole organization under
**Settings → Backups**. Owners and admins take, restore and download backups; members can see the
list.

## What is in a backup

Two archives, so you can put one back without the other:

- **Files** — the agent's working directory: everything it has written, downloaded or cloned.
- **Settings** — its configuration, its sessions and memory, its logins to the channels it answers
  on.

Restoring files does not touch settings, and restoring settings does not touch files. That matters
more often than it sounds: "I broke its configuration" and "I deleted a folder" are different
accidents with different fixes.

**What is left out**, because it is either worthless or not yours to move: caches, `node_modules`,
browser caches, log files, the working directories a restore leaves behind — and the box's own
identity. A restored agent keeps the keys it was created with, so a backup can never be used to make
a second box that speaks for the first.

The Backups tab shows what a backup cost you and what was skipped, so a backup that looks small next
to your disk has a visible reason.

## When they happen

- **Every day**, at an hour picked for your organization, for every agent and for your firewall.
  Taking one yourself does not replace that day's run — the daily backup still happens.
- **Before every in-place update**, because that is the one routine operation that runs new software
  on a box.
- **Whenever you press Back up now.**

We keep the last **seven days** and the last **four weeks**. Anything older is deleted, along with
the encrypted copy — the list says when. Nothing is ever deleted the moment it falls out of that
window: there is a day of grace first, and the newest backup is never deleted at all.

## Turning them on, and your recovery key

Most organizations already have a recovery key by the time they get here: it is made at sign-up, or
in the New agent dialog, because encrypted disks need it before the first agent exists (see
[disk encryption](disk-encryption.md#making-the-recovery-key)). Backups use that same key and are on
from the start; the page shows the key as saved. Until the first agent is created there is no
firewall to hold the keys, so the page says backups start after that.

If your organization has no key yet, the first time you turn backups on, your browser makes a
**recovery key** and shows it to you once.

Copy it into a password manager, or download the file. Then type *I saved it* — the dialog will not
let you past until you do, on purpose.

**ControlClaw never sees this key and cannot make you another.** Only its public half leaves the
page. If you lose it, you keep everything you can restore normally; what you lose is the way back in
after your firewall has been rebuilt (below).

Every backup is encrypted twice over:

| Sealed to | Lives on | What it is for |
| --- | --- | --- |
| Your **firewall's key** | your firewall box | Restoring normally, with nobody present |
| Your **recovery key** | wherever you saved it | Restoring after your firewall has been rebuilt |

You can replace a recovery key at any time. Backups already taken keep working with the old one, so
keep it until they have aged out.

Replacing it also moves your boxes' encrypted disks to the new key: your firewall seals each box's
disk passphrase to it once you have entered the code. Under the key, the page shows how many boxes
are on it and which are not yet. See
[When you replace your recovery key](disk-encryption.md#when-you-replace-your-recovery-key).

## Restoring

Press **Restore files** or **Restore settings** on the backup you want. Your firewall sends you a
6-digit code over a channel you already talk to your agent on, with a line saying exactly what will
be replaced. Read it, then type the code.

The agent stops for a moment while the swap happens. **If anything goes wrong — a bad download, a
copy that does not match what was recorded — nothing is replaced at all.** The old content stays
where it is and the console says why.

Anything the agent changed since that backup was taken is gone. That is the point, and it is why the
message names the backup's date.

### After your firewall has been rebuilt

Your firewall is rebuilt when your organization's last agent is deleted and a new one is made —
unless you keep it (below). The new firewall has new keys and **cannot open backups taken before it
existed** — those rows say *Needs your recovery key*.

There are two ways to give it a key it can use, and the console shows them in this order for a
reason.

#### The recommended way: from your own machine

```bash
npx @controlclaw/recover agent <the archive you downloaded> \
  --firewall <your firewall's address> --agent <your agent> --fingerprint <the certificate>
```

Your computer talks to your firewall directly. **Your recovery key and your data never pass through
ControlClaw** — we do not see the key, we do not see the archive, and we are not asked where your
firewall is. The console prints the exact command with your firewall's address and certificate
already filled in, next to the fingerprints to check (below).

The same tool opens an archive with no firewall and no network at all:

```bash
npx @controlclaw/recover decrypt <the archive you downloaded>
```

That command is the promise this whole feature rests on. Run it once, today, on a backup you already
have — it costs a minute and it is how you find out the way back works before you need it. The full
reference is in the [package's README](https://www.npmjs.com/package/@controlclaw/recover).

#### The fallback: from this page

Paste your recovery key. Your browser opens the backup's key locally and hands your firewall a copy
it can use; **the recovery key itself never leaves the page.**

It works, and it asks you for one piece of trust the command line does not:

> This asks ControlClaw to show you your firewall's key. If ControlClaw were compromised, it could
> show you a different key and read this backup. Compare the fingerprint with your firewall's
> console before you continue.

Once you have done it for a backup, it is done: restoring it again does not ask.

### Checking the fingerprints

Both paths rest on the same check, and it is the only one ControlClaw is not in the middle of.
Open your firewall's **serial console** at your provider. It prints these at start-up:

```
[mitm-agent] backup key fingerprint: 9c41-ab02-f7d1-e6b0
[mitm-agent] recovery key fingerprint: 3ae7-1b94-c0d2-55f8
[mitm-agent] recovery command key: 7b2e-44a1-90cc-1d3f
[mitm-agent] recovery certificate fingerprint: sha256:2F:9C:41:…
```

- The **backup key** fingerprint is what the web dialog shows you. If they differ, stop: the page is
  telling you something your firewall is not.
- The **recovery command key** is what `npx @controlclaw/recover` prints from the key you type. If
  they differ, stop — ControlClaw is what tells a rebuilt firewall which recovery key to expect, and
  that is the one thing it could get wrong.
- The **certificate fingerprint** is what you pass as `--fingerprint`. With it, the tool refuses to
  talk to any other box.

If a check fails, nothing has been sent. `recover decrypt` still gets your data out and needs none
of this.

## Starting a new agent from a backup

When you have backups, the New agent dialog asks whether to start from a template or from a backup.
Choose "Start from a backup" to see your recent backups; the templates and the note are not shown
and not used. Pick one and the agent is created empty, then
filled from the backup a few minutes later — settings first, then files, one at a time, each waiting
for the one before it to finish and each confirmed with a code like any other restore. Backups of an agent you have destroyed are still in the list; that is much of
why they exist.

A backup that needs your recovery key cannot be used this way — create the agent and restore it from
its own Backups tab instead, where you can paste the key.

## Putting your firewall back

Your firewall holds things no agent does: the keys to your channel tokens and your model keys, the
certificate authority your agents trust, the rules it enforces. A rebuild loses all of it, and
that is what the firewall's own backup is for.

On **Settings → Backups**, a firewall backup taken by a *different* firewall than the one you have
now gets a **Put the firewall back** button. Press it, paste your recovery key, type *restore*, and
a few minutes later your firewall is the one it was: the same channel tokens, the same model keys,
the same certificate authority. Every backup taken before the rebuild opens again on its own —
you will not be asked for your recovery key for them any more.

It is deliberately narrow. The button is there only when:

- you are an **owner** — this replaces every key your organization has;
- your firewall is **running and reporting in**;
- the backup was taken by a **different** firewall (putting a firewall's own state back onto it
  would change nothing);
- and **nothing is set up on the firewall you have now**: no channel, model or integration bound to
  an agent. Putting one back replaces the keys, so anything the rebuilt firewall was holding would
  stop working. If you have already set something up, the page says so instead of offering the
  button.

Anything your firewall was holding that is not in the backup is gone with the swap — the console
marks those channels and providers *removed* rather than leaving them on screen as things that no
longer exist.

On **Settings → Backups** the same choice is offered in the same order: the command line first,

```bash
npx @controlclaw/recover firewall <the firewall archive> \
  --firewall <your firewall's address> --fingerprint <the certificate>
```

and **Put the firewall back** below it, behind the disclaimer above.

### Checking the fingerprint out of band

The dialog shows your firewall's current key fingerprint, and asks you to check it somewhere that is
not this website. Open your firewall's serial console at your provider: it prints one line at
start-up,

```
[mitm-agent] backup key fingerprint: 9c41-ab02-f7d1-e6b0
```

If that is not the fingerprint the dialog shows, **stop** — the page is telling you something your
firewall is not. This matters more here than anywhere else in the console: your firewall was just
rebuilt, so nobody is approved on a channel yet, so there is no 6-digit code to fall back on. The
serial console is the check. See [Checking the fingerprints](#checking-the-fingerprints) for the
other two lines it prints and what each one is for.

## Keeping your firewall when you destroy your last agent

Destroying your last agent normally takes your firewall with it — an organization with no agents
should not be paying for a box. The destroy dialog offers the other choice: **Keep my firewall
running**, off by default.

Keep it and the Firewall page says so, with what it is costing and a way to change your mind:

Keep it and nothing is lost: your next agent picks up the same channel tokens, the same model keys
and the same certificate authority, with no restore and no recovery key. An idle firewall costs
about **$1 a day**. The Firewall page and the Agents page both say it is kept, since when, and what
it costs, and an owner can tear it down at any time with **Tear it down now** — which is the same
thing as not having kept it, just later.

## Downloading a backup

The download button hands you the encrypted archive as a **self-contained file** (`.ccbak`): a small
header carrying the stream header, the manifest hash and the sealed data keys, then the ciphertext
exactly as it is stored. Only your firewall's key or your recovery key can open it, and
`npx @controlclaw/recover decrypt` needs nothing but the file and your key.

Keeping your own copy somewhere else is a reasonable thing to do, and nothing about it depends on us
afterwards. That is now literally true rather than nearly true: before, the header and the keys
stayed in our database and a downloaded archive could not be opened without asking us for them.

There is a second button, **Key material**, next to each archive. It hands out that header on its
own, as JSON, for a copy you downloaded before this changed:

```bash
npx @controlclaw/recover decrypt old-archive.cc --header-file old-archive-key-material.json
```

Archives taken before this shipped are unaffected in the store — nothing was re-encrypted or moved.
Downloading one again gives you the self-contained form.

## Limits and honest caveats

- **5 GB per archive** for now. Over that, the backup fails and names the biggest directories so you
  can see what is costing the space. Larger backups need multipart uploads, which is the next piece
  of work here.
- **Secured agents only.** Backups need your firewall to hold the keys, so an unsecured development
  box cannot have them, and the Backups tab says so.
- **Putting a firewall back only works on one nothing has been set up on yet.** See above: the swap
  replaces the box key, so a firewall with a channel, model or integration bound to an agent is
  refused rather than half-repaired afterwards. If you need this on a firewall that is in use, take
  those off it first.
- **An idle kept firewall is quoted at $1 a day and not yet billed.** The console says what it
  costs; **metering idle firewall days is a follow-up.** Until it ships, keeping one is free in fact
  and $1/day in the copy.
- **`recover agent` needs your agent box to be able to reach your firewall's agent port.** That is
  how an agent already reaches the firewall's integration gate, so it holds on a normal two-box
  organization — but if you have changed your network, pass `--archive-url` with somewhere the
  agent box can fetch the archive instead of streaming it.
- **The recovery routes are only on a firewall built after they shipped**, and only work with a
  recovery key the console has seen since then. The console says which of the two is missing, and
  keeps the card so the offer is still visible; `recover decrypt` needs neither.

- **An update does not wait for its backup.** The backup before an in-place update starts when you
  press Update, and the update runs once you type the code, whether that backup finished, is still
  running or failed. Check the Backups tab for it before you type the code if the rollback matters
  to you. Making the update stop, or ask, when its backup failed is a follow-up.
- **We can withhold, delete or serve you an old backup; we cannot read one.** The database holds no
  key that opens anything. A blob is also bound to the exact agent, backup and archive it was made
  for, so an old or foreign copy cannot be passed off as the one you asked for — your box refuses it.
  See `docs/security-design.md` § Backups for what that does
  and does not buy you.

---

## For developers

### Where the pieces are

| Piece | Where |
| --- | --- |
| The envelope (crypto, manifest, tar, the archive file format, excludes, retention grid) | `packages/backup-envelope` |
| The offline path: `npx @controlclaw/recover` | `packages/recover` |
| The firewall's `/recovery/*` routes and their TLS | `rust/bins/mitm-agent/src/core/recovery_routes.rs`, `src/recovery-tls.ts` |
| Archiving and restoring, on the agent box | `rust/bins/vm-agent/src/boxside/backup.rs`, `src/tar.ts`, `src/routes/backup.ts` |
| Key custody, consent codes, the firewall's own backup | `rust/bins/mitm-agent/src/core/backup.rs`, `src/backup-store.ts`, `src/self-backup.ts` |
| Putting the firewall back, on the firewall | `rust/bins/mitm-agent/src/core/self_restore.rs` |
| Bookkeeping, presigned URLs, schedule, retention | `apps/saas/app/(backups)` |
| The recovery key in the browser | `apps/saas/app/(backups)/lib/recovery-key.ts` |

### How one backup happens

1. The console writes a `backup` row and presigns one PUT per archive. It supplies the backup id and
   the URLs, and nothing else.
2. A `backup.run` command queues for the org firewall, which mints a random data key, wraps it once
   per recipient, and returns the wraps at once — they are worth keeping even if the upload then
   fails.
3. The firewall calls `POST /backup/run` on the agent box with the data key and the URL. The box
   walks OpenClaw's home, writes a manifest, and streams `tar → gzip → seal → PUT`.
4. Sealing a real workspace takes minutes, and a firewall command unsettled for two is called stale.
   So the firewall answers `running` immediately and reports the outcome later under a synthetic
   command id (`backup.done:<id>`), the same way the LLM module reports a token refresh.

Restoring is the mirror image, with a consent code in front of it and
`backup.restored:<changeId>` as the late report.

The upload in step 3 is the agent's own `fetch`, and it leaves through the firewall like everything
else the box sends. The firewall inspects the backup store like any other site: it intercepts the
TLS connection, matches the host against `MITM_BACKUP_HOST` (and, for a path-style store, the bucket
in `MITM_BACKUP_BUCKET`), and lets through only presigned GET, PUT and HEAD requests for keys under
this organisation's id, over https on 443. The archive bodies are streamed in both directions, never
held or logged. A refused request is recorded and its connection closed. See `BACKUP_HOST` in
`rust/bins/cc-proxy/src/http/backup.rs`.

Because the connection is inspected, the store's certificate is signed by the firewall's CA, and
Node does not read the operating system's trust store. So the vm-agent loads the CA into its own
process when it installs it, and its unit carries `NODE_EXTRA_CA_CERTS` for the commands it runs.
Without either, the upload fails with a bare `agent 500: fetch failed` while `curl` on the same box
works (T-88). If you see that error, check whether the agent was updated since T-88. If the firewall
refuses the upload instead, check that its backup host and bucket match the store
(`systemctl show -p Environment controlclaw-mitmproxy` on it, look for `MITM_BACKUP_HOST` and
`MITM_BACKUP_BUCKET`).

### How a firewall restore happens

`backup.firewall-restore { changeId, backupId, sourceBoxId, header, manifestHash, downloadUrl,
wrappedKey }`. Four things about it are not obvious:

1. **`sourceBoxId` is required and is not taken on trust.** The envelope binds every chunk to the
   box that took the archive, and that box's `vm` row was deleted with it — `backup.sourceVmId` is
   the only record of its id. A wrong value fails to decrypt rather than restoring the wrong thing.
2. **The encrypted stores are re-sealed, not copied.** `channels.enc`, `llm.enc` and `backup.enc`
   are AES-GCM with `<org>:<box>:<purpose>` as associated data, and the box id in the archive is the
   old one. `self-restore.ts` decrypts each under the restored box key with the old binding and
   writes it back under the new one. The key is unchanged; only the label it is used with is.
3. **`connectors.enc` is moved aside.** It is not in `FIREWALL_BACKUP_FILES`, so the archive does
   not bring one — and the one on disk was sealed under the box key the restore has just replaced,
   so nothing could ever open it again. It is renamed to `.cc-previous-<ms>` rather than left to
   turn the integrations module off with an alarming line in the log.
4. **The change is settled by the heartbeat, not by the box's report.** The swap restarts the agent,
   so `backup.firewall-restored:<changeId>` may not survive; what always arrives is the box coming
   back with its old backup-key fingerprint. `reconcileFirewallRestore` watches for that, settles
   the change once, and then reconciles: the console's channel and credential rows against the
   `inventory` the restored box reports, a fresh included-AI key (the old gateway key is not
   recoverable from either side), and a `POST /mitm-ca/refresh` to each agent so it re-reads the
   certificate authority — which reverts to the old one, and which an agent created after the
   rebuild would otherwise keep distrusting until it next rebooted. The firewall publishes its CA
   *before* its first beat for this reason: the two used to race, and losing the race meant the
   agents were told to re-read a row that still held the previous box's certificate.

The identity files are never in the archive and never written by a restore: `vm_id`, `vm_hostname`,
the box's vm keypair and the pinned control-plane key. The new box stays the new box in our records,
and every agent's pin of this firewall's key — which is that vm keypair — stays true, which is what
makes the CA refresh above verifiable rather than something the control plane could forge.

### The offline path

`packages/recover` is the only package in this repo published to npm. It exists because the web
restore has one weak point that cannot be engineered away from inside the console: the console is
what shows the owner their firewall's public key, and the browser then seals a data key to it. A
compromised control plane could show its own. The console says so now, in the dialog, and offers
the command line above it.

Four pieces, none of them a second implementation of anything:

1. **The archive file** (`backup-envelope/src/archive-file.ts`). A downloaded archive is
   `CCBKUP01` + a u32 length + a JSON prelude + the object's bytes. The prelude is what used to
   live only in the `backup` row: the stream header, the manifest hash, and the wraps. The S3
   objects are untouched; `downloadArchive` in `backups.server.ts` assembles the file as it
   streams, which is why downloads now go through a route of ours rather than a presigned URL.
2. **The signing key** (`backup-envelope/src/recovery-identity.ts`). X25519 cannot sign, so an
   Ed25519 keypair is derived from the same recovery secret —
   `blake2b("controlclaw-recovery-sign/v1" ‖ secret)` as a `crypto_sign_seed_keypair` seed. One
   secret for the owner, two keypairs. The firewall holds both public halves; they are relayed by
   the control plane (`backup.recovery.propose`, and `backup.recovery.rebind` for a box that was
   rebuilt), which is the one thing it could lie about — hence the fingerprints.
3. **The routes** (`mitm-agent/src/recovery.ts`). `POST /recovery/{hello,firewall-restore,agent-restore}`,
   signed, with a 5-minute replay window. Two separate budgets: 10 SIGNED requests a minute, and a
   15-minute lockout after 5 unsigned or badly signed ones — which holds off a stranger without
   letting them lock the owner out, since a valid signature is never limited and clears the
   lockout. They answer only while the box is in the rebuilt-and-unbound state the web restore also
   requires — checked from what the box actually holds, not from our tables. The restore itself is
   `self-restore.ts` and `POST /backup/restore`: one path, two entry points.
4. **TLS on the same port** (`mitm-agent/src/recovery-tls.ts`). The agent port is plain HTTP behind
   the control plane's JWT, and stays that way. A `net` server looks at the first byte and hands
   `0x16` to an HTTPS server and everything else to the existing one. No new port, no UFW change.
   The certificate is self-signed, generated on the box behind an existence guard like the CA, and
   pinned by the CLI.

`dev-fake-mitm-box.ts` runs the real `RecoveryRoutes` behind real TLS on `127.0.0.1:3100`, so the
whole thing works locally:

```bash
FAKE_MITM_REBUILT=1 npx tsx -r ./scripts/server-only-shim.cjs scripts/dev-fake-mitm-box.ts
# it prints the two fingerprints and the certificate; then, from the repo root:
npx tsx packages/recover/src/index.ts firewall ~/Downloads/<file>.ccbak \
  --firewall 127.0.0.1 --fingerprint <the certificate it printed>
```

### Running it locally

The store is [moto](https://github.com/getmoto/moto), an S3 emulator. MinIO no longer works here:
its container image cannot be pulled and its binary download returns 410. moto is not in
`agentbox.yaml`, since nothing else in the app needs it.

```bash
pip install 'moto[server]'
S3_IGNORE_SUBDOMAIN_BUCKETNAME=true moto_server -p 9100
# in another shell
curl -X PUT http://127.0.0.1:9100/controlclaw-backups-dev
```

`S3_IGNORE_SUBDOMAIN_BUCKETNAME=true` matters once a tunnel is in front: without it, moto reads the
first label of a host such as `abc.trycloudflare.com` as the bucket name and answers
`NoSuchBucket`. The app always sends path-style URLs to a custom endpoint (`/<bucket>/<key>`).

moto keeps everything in memory. When it stops, the bucket and every archive are gone; create the
bucket again after a restart. It accepts any access key and does not check signatures, so it will
not catch a signing bug (the unit tests in `store.firewall.test.ts` cover the URL shape).

Then in `apps/saas/.env`:

```
BACKUP_S3_BUCKET="controlclaw-backups-dev"
BACKUP_S3_REGION="us-east-1"
BACKUP_S3_ACCESS_KEY="controlclaw"
BACKUP_S3_SECRET_KEY="changeme123"
BACKUP_S3_ENDPOINT="http://127.0.0.1:9100"
```

These are the values `backups.e2e.test.ts` falls back to, so the test runs against the same store.
Setting `BACKUP_S3_ENDPOINT` turns on path-style addressing; `BACKUP_S3_FORCE_PATH_STYLE` is not
needed. Restart the dev server after changing `.env`.

To look at the objects (they are ciphertext):

```bash
curl 'http://127.0.0.1:9100/controlclaw-backups-dev?list-type=2'
```

#### With real Hetzner boxes

The agent box uploads to the URL the console presigned, so the store must be reachable from the
internet. Put a cloudflared quick tunnel in front of moto (it is a second tunnel, next to the one in
`VM_CALLBACK_BASE_URL`):

```bash
cloudflared tunnel --url http://127.0.0.1:9100
```

Set the endpoint to the URL it prints, with `https` and no trailing slash:

```
BACKUP_S3_ENDPOINT="https://<name>.trycloudflare.com"
```

Every presigned URL then carries that host, so restart the dev server, and change the endpoint
again if the tunnel restarts with a new name. Backups taken under the old name stay in moto but are
fetched by the new one, which is fine as long as moto itself kept running.

The firewall treats the backup store specially only on the host in its `MITM_BACKUP_HOST`. On a
box built from the role's defaults that is the production AWS bucket, so requests to the tunnel are
ordinary website requests: inspected, and judged by the organisation's Internet access rules (a
site no rule matches is allowed). That is enough for a backup and restore round. To test the firewall's
own backup check (presigned GET/PUT/HEAD only, keys under this organisation's id, https on 443),
point the firewall at the tunnel:

```bash
# on the firewall box
sudo systemctl edit controlclaw-mitmproxy
#   [Service]
#   Environment=MITM_BACKUP_HOST=<name>.trycloudflare.com
#   Environment=MITM_BACKUP_BUCKET=controlclaw-backups-dev
sudo systemctl restart controlclaw-mitmproxy
```

`MITM_BACKUP_BUCKET` is required for a store that is not on AWS: without it the firewall cannot tell
which bucket a path names and refuses every request with "the backup bucket is not configured on
this firewall". On a branch you build boxes from, the same two values are the role's
`controlclaw_backup_host` and `controlclaw_backup_bucket`.

#### Afterwards

- In `apps/saas/.env`, put `BACKUP_S3_ENDPOINT` back to `http://127.0.0.1:9100`, or remove the five
  `BACKUP_S3_*` lines to turn backups off, and restart the dev server.
- Stop the store's tunnel and moto. Nothing is left on disk.
- If you edited the firewall's unit, `sudo systemctl revert controlclaw-mitmproxy` and restart it,
  or delete the pair with `dev:test-org down`.

`scripts/dev-fake-mitm-box.ts` simulates the whole thing: it generates a real keypair, really seals a
small made-up archive with the real envelope, really uploads it, and really refuses to open one that
was sealed for another key. `FAKE_MITM_REBUILT=1` starts it with a fresh keypair, so every existing
backup reads *Needs your recovery key* and the rewrap path can be walked — and it keeps the keypair
it replaced, so `backup.firewall-restore` really brings the old one back and the whole "put the
firewall back" flow works end to end against moto.

### Tests

```bash
pnpm --filter @controlclaw/backup-envelope test   # the envelope, the manifest, the archive file, the retention grid
(cd rust && cargo test -p vm-agent backup)      # archiving and restoring, against a fake store
(cd rust && cargo test -p mitm-agent)             # key custody, codes, the rewrap, the firewall restore, the recovery routes
pnpm --filter @controlclaw/recover test           # the CLI, against a TS stand-in for the recovery routes over real TLS, and an archive the Rust vm-agent sealed
npx tsx -r ./scripts/server-only-shim.cjs "app/(backups)/lib/backups.e2e.test.ts"   # needs moto on :9100
npx tsx -r ./scripts/server-only-shim.cjs "app/(backups)/lib/first-recovery-key.e2e.test.ts"   # Postgres only
npx playwright test --project=backups --project=backups-crypto
```

The envelope's cases live in `packages/backup-envelope/src/vectors.ts` and run **twice**: under Node,
and in a real browser at `/demo/backup-crypto`. The rewrap is the reason — it happens in the page and
nowhere else.
