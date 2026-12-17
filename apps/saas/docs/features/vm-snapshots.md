# Whole-server snapshots

A snapshot is a copy of a box's entire disk, kept at the box's cloud provider. It exists so the
people who run ControlClaw can put a box back the way it was — after a bad update, after someone
deleted the wrong agent, before doing something risky on purpose.

It lives in the system admin panel at **`/admin/snapshots`**. Customers never see it, are never
asked about it and are never told when one is taken.

## What it is not

**This is not the customer's backup.** The customer-facing, encrypted backup of an agent's own
content is a different thing, built separately.

The difference that matters: the boxes' disks are **not encrypted yet**, so a snapshot is a
plaintext copy of a customer's disk sitting in our Hetzner project. Anyone who can reach that
project can read it — their files, their agent's memory, the tokens on the box. ControlClaw's
promise that it cannot read customer data does not hold for a snapshot, and will not until the
disks are LUKS-encrypted. See [`docs/security-design.md`](../../../docs/security-design.md).

Take that seriously when you decide to take one, and when you decide how long to keep it.

## What you can do

| Action | Who | What happens |
| --- | --- | --- |
| See the list and the bill | system `owner` or `admin` | Read-only. |
| Take a snapshot | system `owner` | The provider starts copying the disk; the row settles minutes later. |
| Delete a snapshot | system `owner` | The image goes at the provider and stops costing money. |
| Restore a box | system `owner` | **Destructive.** The box's disk is replaced with the image. |

Every action writes an event against the customer's organization, so an operator can tell whose box
it was. Those events are filtered out of the customer's own activity feed (`customerVisibleEvents`
in `lib/events.ts`): the panel promises the customer is not told, and that promise has to hold in
the reader, not just in the dialog copy.

The role is the **system role** on the user (`user.role`) — the same one that opens `/admin` at all,
not a role inside an organization. See [`admin-panel.md`](admin-panel.md). It is read from the
database on every call, so revoking it takes effect on the next click. Every write re-checks it on
the server: hiding the buttons is a courtesy, not the guard.

## Taking one

Press **Take a snapshot** on a box's Snapshots card.

By default the box **keeps running**. The provider reads the disk while it is being written to, so
the image is *crash-consistent*: it is the disk as it happened to be, the same as if you had pulled
the power out. A journalling filesystem comes back from that; a database mid-write may not.

Tick **Stop the box first** to power it off, take the image and start it again. That gives a clean
image at the cost of a few minutes of downtime for the customer — their agent stops answering. The
box shows as `off` in the console while that happens, the same as any other pause.

A box that is **already off** is imaged as it is: no power cycle, and it is left off afterwards.
Waking up a box the customer deliberately paused would be worse than a slightly slower snapshot, and
its disk is quiescent anyway, so the image is as clean as a stopped one.

Either way, the row says which one was used, because the two are not the same promise.

Taking one is refused while anything else is happening to the box: another snapshot in flight, an
update waiting for the customer's confirmation code, or an action the provider is already running.

## What it costs, and how long it is kept

Hetzner bills snapshots **per GB of image size per month** — EUR 0.0119/GB/month excluding VAT
(price checked 2026-09-21). A 20 GB agent box is about 24 cents a month. The price lives in one
constant, `HETZNER_SNAPSHOT_EUR_PER_GB_MONTH`, with the date it was last checked next to it.

The bill keeps running whether or not the server still exists, which is why two limits apply:

- **Three per box.** When a fourth becomes usable, the oldest image is deleted. Only finished
  snapshots count, so one that is still being taken can never cost you the last good one.
- **Fourteen days.** A nightly job deletes expired images at the provider and marks the row
  `expired`. The row itself stays, so you can see that something existed and what happened to it.

Neither limit touches a **failed** snapshot, because a failed row is not a copy anybody is keeping.
If the provider gave up part way, or refused to vouch for the image, the image may still exist and
still be billing — the row says so, and the **delete** button on a failed row is what clears it. The
"check the provider" button on a box's card finds anything with no row at all.

Both numbers are constants (`SNAPSHOT_CAP_PER_VM`, `SNAPSHOT_TTL_DAYS`); the page states whichever
is in force rather than hard-coding them.

## Restoring a box

This is the destructive one. The box's disk is replaced with the image and everything written since
is gone.

Guards, all checked on the server:

- system `owner` only;
- the box's name typed back exactly;
- nothing else running on the box;
- the image must be finished, and must carry this environment's labels for this box.

The box keeps its **server** — the same machine, so the same IP address, the same hostname and the
same identity keys on its disk. It comes back as itself and registers again through the normal
`/api/vm-agent/ready` callback, exactly as it does on first boot. Nothing in the control plane
declares it healthy: the row goes to `initializing` and the box's own agent moves it to `running`.
If it never does, the box did not come back and the row says `initializing` until you look.

A restore names its own minimal cloud-init so the original provisioning does not run again. The
image is already a provisioned box; re-running `ansible-pull` with a bootstrap token that was
consumed months ago would only cause trouble.

**A box that has been deleted cannot be restored in place** — there is no server left to rebuild.
Its snapshot is still there and still says which box it came from; creating a new server from the
image is a different operation and is not built yet.

## The two automatic snapshots

Both are **off** unless an operator turns them on, because both cost money on every customer action
and neither is something the customer asked for. One environment variable:

```
VM_SNAPSHOT_HOOKS=            # unset, false, off → nothing (the default)
VM_SNAPSHOT_HOOKS=pre_update  # before an in-place update of an agent or the firewall
VM_SNAPSHOT_HOOKS=pre_delete  # before a box is deleted
VM_SNAPSHOT_HOOKS=all         # both
```

**Before an update.** Taken when the update is proposed, not when the customer types the
confirmation code — so the image is of the disk as it is now, and it has the whole round trip with
the customer in which to finish copying. An update nobody confirms leaves a snapshot that retention
throws away on its own. If the snapshot cannot be taken, the update goes ahead anyway.

**Before a delete.** This one changes the shape of the delete, and you should know how. A provider
locks a server while it images it, so the server cannot be deleted until the image is finished. With
the hook on, deleting an agent marks it `deleting` and returns straight away; a background job waits
for the image and then finishes the teardown — the server, its firewall, the row, the billing count
and, if it was the org's last agent, the org's firewall box. The customer sees the agent go from
their console at once.

The teardown runs **whether the image succeeded or not**. The customer asked for the box to go, and
a server nobody wants must not keep billing because an image failed. What it will not do is try to
delete a server whose image is *still being copied* — the provider has that server locked and the
delete cannot succeed — so if the copy is still going after twenty minutes the teardown is left to
the nightly sweep, which settles the snapshot first and then finishes the box. The same sweep picks
up any box left `deleting` for over an hour for any other reason.

The snapshot outlives the box on purpose. That is what lets an operator bring a deleted agent's disk
back — within the 14 days, after which it is gone like everything else.

## Several control planes, one Hetzner project

Several control planes can share one Hetzner project, and that is the single most important thing
about how this is written. Every list is a
label selector built from ids in this database — `managed-by`, the organization, the environment,
and the box when one is named. There is no code path that lists every image in the account and none
that finds an image by its name. Before deleting or restoring, the provider re-reads the image and
refuses unless its labels name this organization, this box **and this environment**.

The environment label is `VM_SNAPSHOT_ENVIRONMENT` when set, otherwise `VERCEL_ENV`, otherwise
`development`. Set it explicitly if you run more than one control plane against the same project.

This also means an image belonging to another environment — or the `controlclaw-base` build cache,
or anything made by hand in the Hetzner console — is invisible to this feature and cannot be touched
by it.

The same applies to the **rows**, because deployments can share a database as well as a project.
So the nightly sweep, the per-box cap
and the poller all filter on the environment, and deleting or restoring somebody else's row is
refused with "that snapshot belongs to the *x* deployment; act on it from there". The image's labels
alone could not catch this: a production row and a production image agree with each other perfectly,
whichever control plane happens to be holding them.

## Where things are

| Path | What |
| --- | --- |
| `app/(vm)/lib/snapshot-provider.ts` | The provider interface, the labels, the cost, the retention rules. No provider, no database. |
| `app/(vm)/lib/snapshot-provider.hetzner.ts` | The Hetzner implementation. |
| `app/(vm)/lib/snapshots.server.ts` | The orchestration: the rows, the guards, the reads. |
| `app/(vm)/lib/snapshot-hooks.ts` | The two automatic snapshots. |
| `app/(vm)/lib/inngest/snapshot.ts` | Following a snapshot to the end (Inngest). |
| `app/(vm)/lib/snapshot-teardown.server.ts` | The deferred teardown, and finishing teardowns that were left behind. |
| `app/(cron)/lib/jobs.ts` | The nightly sweep, `prune-vm-snapshots` on Vercel Cron at 04:20 UTC ([`docs/ops/cron.md`](../../../docs/ops/cron.md)). |
| `lib/events.ts` | `customerVisibleEvents`, which keeps `admin.*` and `vm.snapshot.*` out of customers' own feeds. |
| `app/(vm)/rpc/vm-snapshot.rpc.ts` | The API, system-role guarded. |
| `app/(admin)/components/AdminSnapshots.tsx` | The page's table and the per-box card. |
| `lib/db/schema/vm-snapshot.ts` | The `vm_snapshot` table. |

Another provider fits by adding an implementation of `SnapshotProvider` to the map in
`snapshots.server.ts`; nothing that calls it changes. On AWS that would be EBS snapshots for taking
one and either a replaced root volume or an AMI for restoring.

### Mounting the card on a box

```tsx
import { VmSnapshotsCard } from "@/app/(admin)/components/AdminSnapshots";

<VmSnapshotsCard vmId={vm.id} vmName={vm.name} />;
```

It fetches that box's snapshots itself, so it needs nothing else. Pass `initial` if the page already
has the list from the server.

## Checking it against the real thing

```bash
cd apps/saas
npx tsx -r ./scripts/server-only-shim.cjs scripts/hetzner-snapshot-check.ts
```

Needs `CONTROLCLAW_HCLOUD_TOKEN`. It creates the smallest server it can, snapshots it, lists it by
label, rebuilds the server from the image, then deletes the image and the server — touching only the
things it created, by the ids Hetzner handed back, under its own `snapshot-check` environment label.
It prints how long each step took, and if it dies half way it tells you what to clean up. A few cents.

The tests that do not need a token:

```bash
npx tsx "app/(vm)/lib/snapshots.test.ts"                                     # scoping, cost, retention
npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/snapshots.e2e.test.ts"   # needs the local Postgres
```
