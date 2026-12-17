# Agent size and location

When you create an agent you choose how big its machine is and which city it runs in. Both live
under **Size and location** in the create-agent dialog and in onboarding, collapsed, already filled
in with our recommendation — so if you do not care, you do not have to look. Onboarding opens on the
free trial's EU agent instead when the trial is on offer (Small, or Standard when Small is short) ([onboarding.md](onboarding.md#the-free-trial-default)).

## The sizes

| Size | Memory | Price | Good for |
| --- | --- | --- | --- |
| Small | 4 GB | Included | Chat and light automation. May be slow with the live browser and big models. |
| **Standard** | 8 GB | Included | Room for the browser, coding tools and the gateway at once. **Recommended.** |
| Large | 16 GB | **+$15/month** | Heavy or long-running work, big files, many tabs. |

**Standard is the default, and it is the one to pick unless you know otherwise.** A 4 GB agent
running OpenClaw 2026.9 does not quite fit: the AI gateway alone holds about 1.5 GB, the live browser
adds a few hundred megabytes more as soon as a page is open, and a coding tool on top of that pushes
the box into swap — where it stays, and where everything it does gets slower. 8 GB leaves room for
all three at the same time.

The picker also shows the processors and disk for the size you have selected in the city you have
selected, because those are not the same everywhere. See below.

## Where it runs

Six cities, in four regions:

| Region | Cities |
| --- | --- |
| Europe | Nuremberg and Falkenstein (Germany), Helsinki (Finland) |
| US East | Ashburn, Virginia |
| US West | Hillsboro, Oregon |
| Asia-Pacific | Singapore |

**Your first agent picks the region for your whole organisation, and later agents join it there.**
That is not an arbitrary rule. Your agents and your firewall talk to each other over a private
network that never touches the internet, and a private network of this kind exists in one region
only. So an agent in another region could not reach your firewall, and an agent that cannot reach its
firewall is an agent with no way out to the internet and no way to be reviewed.

The picker says so: once you have a firewall, the cities outside its region are shown greyed out,
with the name of the box that settled it. Moving an organisation to a second region means a second
firewall, which is not something you can do today — ask us.

Within a region you can spread agents across cities freely. Nuremberg, Falkenstein and Helsinki are
one region, so an organisation in Europe has three cities to choose between.

Everything else works the same wherever an agent runs: its address
(`<handle>.vm.controlclaw.com`), its certificate, its backups, the encrypted disk and the way your
other boxes unlock it, and residential browsing. Agents outside Europe answer web requests a little
slower, because the routing layer that hands traffic to them sits in Europe.

## When a size is not available

Hetzner, who we rent the machines from, runs out of a particular machine in a particular city — for
hours or for days at a time. That does not usually reach you, because each size has more than one
machine behind it (see below) and we try them in turn until one is built.

- **Before you submit**, if Hetzner has told us a city is short of the size you picked, we say so on
  the row. It is a warning and not a block, because that signal turns out to be unreliable — we have
  watched Hetzner report a machine as unavailable and then build it without complaint — so we would
  rather try than refuse on its word.
- **When you submit**, if nothing for that size can be built in that city, the create fails plainly:
  **nothing is built and you are not charged**, and the message names what is available — the same
  size in another city of your region, or another size in the same city.

**Your size and your city are never quietly changed.** What can change is which particular machine we
rent to give you the size you asked for, and those are ordered so that a substitute always has the
same memory and at least as much processor and disk. You get the size you picked, in the city you
picked, or you get told.

## What a size actually gets you

A size is a promise about memory. The exact machine behind it depends on the city, because the
cheap machine line we use in Europe does not exist in the US or Singapore. The same Small is 2
processors and a 40 GB disk in Nuremberg, and 3 processors and an 80 GB disk in Ashburn. The picker
reads the real numbers for your selection rather than printing a table, so what you see is what you
get.

The memory never varies. Small is 4 GB everywhere.

## Where to see it afterwards

- **The agent card** carries one line: how big the box is and which city it is in.
- **The agent's settings page**, under **Machine**: the size, the machine it became, its disk and
  the location — plus **Change size**. The disk shown is the agent's own, which after a resize is
  not the disk the machine's name would suggest (see below).
- **Admin pages** show both for every box, including firewalls.

An agent created before this feature shipped shows `4 GB` and its region, because a city was never
recorded for it. Those are all in Nuremberg.

## Changing size later

You can. **Machine** on an agent's settings page has a **Change size** button: pick a size, read what
it will do, and your agent goes away for a few minutes and comes back bigger or smaller.

**It is the memory that changes, and only the memory.** The disk stays exactly as it is — same size,
same contents, same encryption, same everything on it. So does the city, the address, the
certificate, the backups and the conversations. What moves is how much memory and how many
processors the machine has.

**It takes a few minutes and the agent is offline for them.** It shuts down properly first, its
machine is changed, and then it starts again and unlocks its disk from your firewall exactly as it
does after any reboot. **Two to ten minutes**, and the spread is real: changing the machine takes
about a minute either way, and the rest is how long your firewall takes to notice your agent is back
and open its disk for it. Measured on a real pair: 1 minute 41 seconds one way, 9 minutes 29 the
other. While it is happening, the agent card and its settings page say **Resizing — back in a few
minutes** rather than pretending it is paused.

**The bill follows it, prorated.** Going up to Large adds $15 a month from the moment it comes back;
coming back down takes it off. Stripe works out the part-month.

**There is no confirmation code.** Codes exist for changes that could undo the promise that we
cannot read your data — a new channel, a new recovery key, new software on a box. A resize is none
of those, so it is a confirmation step and not a code.

### Going back down is usually possible, and sometimes it is not

This is the one surprising part, and it is worth a paragraph.

**We never grow the disk**, on purpose. Hetzner will happily make the disk bigger when it changes a
machine, and if it does, that machine can never be made smaller again — a disk cannot shrink without
destroying what is on it. So we always say no to the bigger disk, and your agent keeps the disk it
was created with whatever size it is. That is what lets you go Standard → Large → Standard and back
again as often as you like.

What can grow is the agent's own storage inside that disk: **Add storage** on the agent's page
makes it larger, up to what the disk can spare
([details](disk-encryption.md#making-an-agents-storage-larger)). A Small agent's 40 GB disk has no
room for that; an 80 GB disk allows about 57 GB.

The cost of that is a rule about *going down*: Hetzner will only move a machine onto a type whose
disk is at least as big as the one it already has.

For an agent created Small or Standard this is never a problem — every bigger size has a bigger
disk, and coming back down lands on exactly the machine it started as.

It matters for an agent that was **created** Large, because a Large machine comes with a large disk
and it keeps it. A Large created in Singapore is a 320 GB machine, and so is one created in Europe
on a day the cheap machine line had run out. No Standard machine has a 320 GB disk, so that agent
cannot be made Standard. Ever. A Large created in Europe on an ordinary day is a 160 GB machine and
*can* come down, onto one of the larger Standard machines.

The picker works all of this out for your particular agent and says it plainly on the row, with your
disk's actual size in the sentence, rather than letting you find out from a resize that fails. When
a size really is out of reach, the way down is the old one: create a new agent at the size you want
and start it from this one's backup, then destroy this one.

### When it does not work

**The size you asked for is sold out.** Hetzner runs out of a machine in a city for hours at a time.
We try each machine that provides your size in turn, exactly as we do when an agent is created; if
none can be had, **your agent comes back at the size it already was** and nothing is changed or
charged. The same is true of any other failure along the way: the agent is always brought back up.

**Your agent is busy.** A resize is refused while an update is waiting for its code, while a restore
is being written, or while a snapshot is still being copied — all three would lose the machine out
from under them if it rebooted. The dialog says which one and you can come back after.

**Your agent is paused.** Resume it first. A resize brings it back up when it is done, and silently
un-pausing something you paused on purpose is not a thing we want to do.

**One at a time.** An agent can only have one resize in flight.

### What you cannot resize

**Your firewall.** It is not a workload — it terminates TLS, runs the rule engine and holds your
certificate authority — so it is the smallest machine by design and does not grow with your agents.
Taking it down would take every agent's internet with it, so there is no control for it.

**The city.** That is still create-a-new-one-from-a-backup. Your agents and your firewall share one
private network, and a private network lives in one region.

## What it costs

Each agent's server is billed at what it costs us, the server plus its public address, × 1.3, and the
price depends on where it runs. A Standard server is $13.77 a month in Germany or Finland, $96.32 in
Ashburn or Hillsboro and $50.82 in Singapore. The full table is on [/pricing](/pricing), read from
Hetzner's price list.

- **Your plan includes some of it.** Solo includes the first agent in the EU if it is Small or Standard
  ($19 or $24 in all). Team includes five agents in the EU up to Standard; a Large one in those five
  adds the difference, $11.05. Every other agent is the extra-agent fee plus its server.
- **Changing size changes the bill** from the moment the agent comes back. The Change size dialog says
  by how much, for your organization: a Solo first agent going from Small to Standard is $5 more.
  During the free trial nothing is charged, and the dialog says the new price applies when the trial
  ends.
- **On your bill** each server is its own line ("Standard server, EU"). Billing lists every line.
- Every plan can pick every size and every city. The free trial is one Small or Standard agent in the EU.

How the bill is worked out is in [billing.md](billing.md).

## For developers

| File | What it holds |
| --- | --- |
| `app/(vm)/lib/box-sizes.ts` | The catalogue: sizes, their candidate server types, the six locations, the network zones, and the per-plan entitlement. Shared with the browser. |
| `app/(vm)/lib/capacity.server.ts` | The live Hetzner lookup: which server type a size becomes in a location, and whether it is in stock. Cached for a minute. |
| `app/(agents)/lib/placement.server.ts` | Assembles the picker's options, and validates what the browser sent. |
| `app/(agents)/components/PlacementPicker.tsx` | The picker, shared by the dialog and onboarding. |
| `app/(vm)/lib/provisioning.ts` | `orgPlacement` (the zone pin), the candidate retry loop and the out-of-stock refusal. |
| `app/(payments)/lib/size-billing.ts` | What a size adds to the bill, and the Stripe price ids. |
| `app/(payments)/lib/billing.ts` | `syncAgentBilling` — the plan quantity and the Large add-on item. |
| `infra/stripe/main.tf` | The Large add-on product and its monthly/yearly prices. |
| `app/(vm)/lib/resize.ts` | Changing size: the disk rule, target selection, the rows the dialog renders. Pure. |
| `app/(vm)/lib/resize.server.ts` | The refusals, the one-at-a-time gate, the workflow and its rollback. |
| `app/(vm)/lib/inngest/resize.ts` | The durable wrapper. `retries: 0` — the function owns its own recovery. |
| `app/(agents)/components/ResizeDialog.tsx` | "Change size": the rows and the confirm step. |

Three things to know before changing any of it:

1. **A size is a list of server types, not one, and the create call decides.** `cx23`/`cx33`/`cx43`
   exist in eu-central only, and the two halves of the `cpx` line are sold in opposite places.
   `createServerForSize` asks for each candidate in turn and stops at the first Hetzner builds.
   **Do not filter on Hetzner's `available` flag** — it under-reports badly (measured: it called the
   entire `cx` line empty in Nuremberg and Falkenstein while building every one of them), and acting
   on it would put customers on machines 3–4× the price for the same size. It is a hint in the UI and
   nothing more.
2. **Every candidate must be in the `vm_server_type` enum**, or provisioning succeeds at Hetzner and
   then fails on the insert, after the money is spent. `box-sizes.test.ts` asserts it.
3. **x86 only.** The base image is an x86 snapshot. An arm type would boot the stock Ubuntu fallback
   and take ten minutes instead of one, so `capacity.server.ts` filters the arm line out entirely.
4. **A resized box's disk is not its type's disk.** `change_type` is sent with `upgrade_disk: false`,
   so a `cx43` box that used to be `cx33` still has 80 GB while the catalogue row for `cx43` says
   160. Read `vm.disk_gb` (the measured `server.primary_disk_size`), never the catalogue, wherever a
   disk is shown or compared — it is also what decides which sizes the box can still be moved to.
   `docs/infrastructure.md` §2.7 has the rule and the budgets.

The demo page with every state — sold out, US machines, a pinned region, a failed stock lookup — is
`/demo/agent-sizes`. Changing size afterwards has its own: `/demo/agent-resize`.
