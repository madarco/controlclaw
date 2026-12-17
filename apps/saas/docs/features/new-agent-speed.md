# How long a new agent takes

When you pay and your first agent starts building, two machines are made at once: the agent itself,
and the **firewall** every agent in your organization sends its traffic through. Neither can be
useful until both exist, and the console shows you a checklist while it happens.

This page is about what that checklist is waiting for, and why it is quicker than it was.

## What is actually happening

A new box starts from a **prepared image**: a disk we build in advance with everything that is the
same on every box already installed — the operating system packages, the browser your agent drives,
the agent software itself. Without it a new box would download and install all of that from scratch,
which is most of the wait.

Your box still checks and configures itself on first boot. The image means it usually finds the
work already done — and, since the change below, that it does not spend time proving it again.

Three things changed.

**The firewall is built from the same prepared image as the agent.** It used not to be, so while
your agent was getting ready your firewall was installing its own software from nothing — and your
agent was waiting for it. Now both start from the same disk.

**The image is kept fresh on its own.** An image is only worth what it still contains: the older it
gets, the more your box has to install anyway. It used to be rebuilt by hand, which in practice meant
rarely — the one in use before this change was three weeks old, and boxes built from it were
re-downloading the browser every time. Now it is rebuilt automatically whenever the software it
holds changes.

**A brand-new box no longer re-checks what the prepared disk already has.** It used to ask the
software catalogue about every package again, and reinstall the four search add-ons your agent uses
to look things up on the web, even though the prepared disk already had all of it. Now a box that
was made from the current prepared disk goes straight to the parts that are only about *your* box —
its own name, its own keys, its own encrypted disk, its own certificate — and skips re-doing the
rest. It still looks for each thing first and still installs anything that is genuinely missing, so
nothing is taken on trust. The result is roughly three and a half minutes off a new agent.

The one case where it deliberately does the long version is when your box is **updating**: an update
is the thing that has to be able to repair a box, so it runs everything, every time.

## The last half minute

Once your box has finished setting itself up, your agent itself has to start, and the box waits for
it before it tells the console it is ready. The agent took 15 seconds or so to start, but the box
was checking on it less and less often while it waited: every 1, 2, 4, 8, then 16 seconds. By the
time the agent was up the box was often in the middle of a long wait, and a new agent showed as
ready up to 30 seconds later than it could have. The box now checks every 2 seconds.

The first time you pick a model, your agent restarts once to load it. That restart is now about 8
seconds shorter, and every later start of your agent is about a second and a half quicker.

## The one line you might see

A brand-new agent has to introduce itself to your firewall before the firewall will open its disk.
For about a minute after it was created, the firewall had not heard of it yet, and your Activity
page showed:

> Disk pairing with <agent> waited for it to finish setting up

It was never a problem — the next try worked — but it was a minute of your agent's life spent
waiting, and a line on your Activity page about nothing. Your firewall now asks about new boxes every
few seconds while anything in your organization is new, instead of once a minute, so it usually knows
about a new agent before that agent asks.

## If it takes longer than usual

The checklist says so after three minutes, and it is not an error. A box that cannot finish stays in
*Setting up* rather than pretending to be ready — we would rather show you a box that is honestly not
finished than one that says it is running with nothing behind it.

Nothing about this changes what your agent can do or where its data lives. Your disk is still
encrypted, the prepared image holds no key, no token and no certificate of anybody's, and your box
still generates its own identity the first time it boots.

## For operators

- **`resolveBaseImage()`** (`app/(vm)/lib/hetzner.ts`) picks the most recently promoted live snapshot,
  or the newest candidate when `baseImageLabel()` selects candidates, and falls back to stock
  `ubuntu-24.04` when there is none. A missing or
  broken image costs time and nothing else — there is no second code path.
- **One image, both roles.** `scripts/build-base-image.sh` runs `ansible-pull` twice: the firewall
  role with `ci_test=true`, which installs its packages without wiring any of them up, then the agent
  role for real. `ci_test` is what keeps the firewall's half inert — it gates off `ip_forward`, the
  nft masquerade table, every mitm UFW rule, the dnsmasq config and `Enable and start mitm services`.
  The five package tasks it *also* skips are installed explicitly by the build; that list is a
  bounded duplicate of the role and is allowed to drift, because a missing entry is installed at boot
  exactly as it is today.
- **The build box is never logged into.** It is handed everything in its cloud-config, verifies
  itself, scrubs itself and powers itself off — and **powering off is the only success signal**. A
  box still running when the deadline passes failed a check, and nothing is snapshotted. That is why
  building an image needs no SSH key and no new secret.
- **Build before shipping.** A push to `next` in the production Ansible repo builds a
  `controlclaw-base-candidate` snapshot from that exact commit. Once it passes, the host
  fast-forwards `main` to the same SHA. The `main` webhook promotes the ready candidate by adding
  `controlclaw-base`, with no second build. A push straight to `main` builds first, then promotes.
  Production boxes continue to pull `main`; they never receive `next` as their Ansible branch.
  Dev can try a candidate with `USE_CANDIDATE_BASE_IMAGE=true`, which production ignores.
- **Freshness and rollback.** Every image carries `cc-ansible-commit=<sha>`. The signed GitHub
  webhook starts `rebuild-base-image`; the hourly `base-image-check` Vercel Cron job at :17
  remains the backstop and sends the same event when the tip has no promoted image. Builds run
  one at a time, and a completed image is eligible for promotion only while its commit is the
  current production `main` tip. Promotion keeps the previous live image for rollback. Ops gets
  an email with the image, commit, build duration and rollback instructions, or a failure email
  once per commit. Setup, staging, retention and rollback are in
  [`docs/ops/base-image.md`](../../../../docs/ops/base-image.md).
- **The first-boot fast path.** `roles/controlclaw/tasks/fast-path.yml` decides it, and it needs
  three things at once: `/etc/controlclaw/base-image` (written by the build) names the same commit
  as `git rev-parse HEAD` in the `ansible-pull` checkout; `/etc/controlclaw/release.json` is absent,
  which the scrub guarantees on an image and `release.yml` writes at the end of a successful play;
  and one probe task confirms the thing itself is on disk. Any of the three missing means the full
  role — a stale image, stock Ubuntu, an unreadable marker, and every `cc-reprovision` / Update.
  What it skips is only ever an *install*; the table in
  [`openclaw-service.md`](openclaw-service.md#what-the-fast-path-skips) names each one. It skips
  nothing security-relevant: every UFW rule, the metadata guard, the SSH lockdown, the sudoers, the
  Chrome sandbox assertion, the provenance record and the whole of disk encryption run on every
  boot.
- **Pre-staged search plugins.** `openclaw plugins install` costs ~18s per package, and it is not
  the download — a warm npm cache changes nothing. The build copies the four finished installs out
  of `~/.openclaw/npm/projects` into `/opt/controlclaw/prestage` before it scrubs the home (the home
  is a bind inside the per-box encrypted container and holds the gateway token, so it is never
  baked), and `openclaw-search.yml` copies them back on a first boot. It is a cache: the role still
  asks OpenClaw what it really has and installs anything missing.
- **Fewer apt refreshes.** The play's `pre_tasks` already refresh the package lists; every
  `update_cache: true` in the role after that was a second `apt update` of its own — 17s of every
  provision for Caddy alone. They carry `cache_valid_time` now, and the two that follow a
  newly-added repository line refresh unconditionally exactly when that line is new.
- **Pipelining, and a smaller fact gather.** The play is `connection: local`, whose connection
  plugin declares `has_pipelining`, so a module goes to the interpreter on stdin instead of being
  written to a temp file, chmodded, exec'd and deleted — ~330 times per agent provision.
  `gather_subset: min` drops the hardware, network and virtual collectors, which nothing reads.
- **The unlock beat.** `POST /api/vm-agent/disk` now answers with `nextReportMs` as well as the
  partner list: `DISK_REPORT_FAST_MS` while any box in the organization is under
  `DISK_REPORT_FAST_WINDOW_MS` old, `DISK_REPORT_SLOW_MS` otherwise. A box too old to understand the
  field keeps its own beat, so the two halves can ship separately — and the box half lives in
  `controlclaw-ansible` (`cc-secure-daemon`), which this repo does not own.
- **The agent's bootstrap** (`rust/bins/vm-agent/src/main.rs`) starts probing the firewall's proxy
  port while it is still waiting for the firewall's CA. Both are the same wait on an organization's
  first box; doing them in order meant discovering a proxy that had been up for several seconds.
- **The gateway's own start** (T-102): the vm-agent's reconnect backoff caps at 2 s instead of 30 s,
  `openclaw.service` restarts after 2 s instead of 10, and OpenClaw's compile cache is writable by
  the gateway. Numbers, and what was measured and deliberately left alone, are in
  [`openclaw-service.md`](openclaw-service.md#start-time).
- Where the time actually goes, measured: the PR for T-95, and `scripts/mitm-e2e.ts timings`.

## Bundle cache follow-up

The prepared image now records the SHA-256 of its vm-agent bundle, mitm-agent bundle and
OpenClaw package manifest. On a first boot from that same Ansible commit, the role compares every
shipped agent file with the installed copy, including the file explorer. A missing or changed file
runs the copy again. The vm-agent bundles include jose, so the deployed package has no runtime
dependencies and does not call pnpm or npm. An older staged bundle still gets its dependency install.

The role also uses the OpenClaw version already in a matching image instead of checking npm for a
newer release during first boot. Updates still check and install normally. Search plugins and bundled
skills must still be copied into the new encrypted home, which the image scrub deliberately empties.
Their public package cache remains outside the home. Identity, service configuration, encryption and
security tasks continue to run.

Apply `docs/ansible/T-96-cold-fast-path.patch`, restage vm-agent and rebuild the image together.
The image scrub excludes the two compiled public agent entry points from its PEM-literal scan:
now that jose is bundled, its key parser contains those strings. Actual generated keys remain
under the separately checked key directories. No production image is promoted by this PR.

## Ready pairs (T-96)

The first paid onboarding agent can claim a pre-warmed firewall/agent pair. Targets default to zero.
The pair already has its private network; encryption, identity, hostname and certificate are still
created at claim. See [Ready pairs](ready-pool.md) for operation and failure recovery. Existing cold
provisioning remains the fallback for both boxes.
