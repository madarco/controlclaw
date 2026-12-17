# Automatic updates

On the Firewall page, open **Automatic updates** at the bottom (it is folded; a link to `/dashboard/firewall#automatic-updates` opens it). While automatic updates are off, the Overview's update line says so and links there; the cross on it stops the reminder in that browser. Choose a start hour, window length and time zone, then turn on **Update every night**. Your firewall sends a confirmation code through an approved agent channel. Enter it once to allow future nightly updates. While nobody is set to get confirmation codes, no code is sent: the firewall turns them on at once (first use). Turning automatic updates off needs no code.

## On by default

Organizations created from 8 November 2026 have automatic updates on by default, for the firewall and the agents. Older organizations keep what they had.

The console turns them on by itself at the first heartbeat of a running firewall that supports automatic updates, as if the owner had turned on **Update every night**:

- **Nobody gets confirmation codes yet** (a new organization with no channel): the firewall turns them on at once, with no click and no code. This is first use, the same as for the first channel or an agent's first update. The firewall installs only what is pinned on its own disk, so the console chooses when, not what.
- **Somebody gets codes:** the firewall sends that person a code, and the Overview's update line says **Confirm automatic updates** with an **Enter code** button. Updates start once the code is entered. The console asks for one code. If that code expires or is refused, updates stay off and the Overview offers **Turn on** as for any organization.
- **The firewall is on a release older than 9 November 2026 and nobody gets codes:** that firewall refuses to turn them on without a code, so the console waits until somebody is approved on a chat channel, then asks as above. Until then the Overview's update line says automatic updates start once someone is approved on a chat channel.

A request the firewall could not take before sending a code is tried again 10 minutes later. **Keep them off**, in the section on the Firewall page, ends the default before it is used. Turning updates off later ends it too.

**What happens when somebody is added later.** Updates turned on by first use stay on when somebody is added to get codes, like every other change made on first use. Turning them off needs no code; turning them on again then asks for one.

The window starts at 03:00 for 3 hours in the owner's time zone, taken from their browser the first time they open the Overview (UTC until then). Change it on the Firewall page at any time; that needs no code.

While the default waits, the section's summary says "Turning on" and the Overview does not show the "Automatic updates are off" reminder.

The flag is `org_update_settings.auto_update_default`, set when the organization is made (`organizationHooks.afterCreateOrganization`, `app/(vm)/lib/auto-update-default.ts`). The firewall heartbeat runs `proposeAutoUpdateFromBeat`, which takes the default's path (`proposeDefaultAutoUpdate`, `app/(vm)/lib/auto-update.server.ts`) while updates are off. It does nothing unless the firewall is running, supports automatic updates, holds no permission yet, and either lists a code recipient or advertises `update_tofu` (the build that applies on first use). The flag is cleared when the firewall reports that it sent the code, or when someone turns updates on or off by hand. When the firewall turned updates on by first use, the flag stays until the window is next written, so the Overview can still set the owner's time zone once; nothing else reads it once updates are on.

## A new firewall

The standing permission lives on the firewall, not in the console. When the last agent is deleted, the firewall is deleted with it, and the permission goes too. The next agent brings up a new firewall that has none, while the console still has automatic updates on. Without the permission the firewall refuses every nightly run with "Automatic updates are off."

So at each heartbeat of a running firewall that supports automatic updates and reports no permission (`update_state.autoUpdateConfirmedAt` is null), while the console has them on, the console asks that firewall again, as if the owner had turned on **Update every night**:

- **Nobody gets confirmation codes yet** (the usual case: channels are set up again after the agent): a firewall that advertises `update_tofu` writes the permission at once, on first use. Nothing to press.
- **Somebody gets codes:** the firewall sends them one, and the Overview's update line says **Confirm automatic updates** with **Enter code**.
- **The firewall is older and nobody gets codes:** it would refuse, so nothing is asked until somebody is approved or the firewall is updated.

One request per firewall: once the firewall has sent a code, or someone cancelled the request, the console does not ask that firewall again by itself. A firewall that had the permission and then reports none again (its store was reset in place) is asked once more. A request the firewall could not take before sending a code is tried again 10 minutes later, at most six times; after that the button on the pages is the way. The code is the same as any other turn-on; there is no shortcut.

A permission the firewall applied after its last report already counts as held: the console records it from the firewall's answer, so the pages do not ask to confirm again in the minute before the next heartbeat.

Until the firewall has the permission, the console says so instead of "on":

- The Firewall page's **Automatic updates** section reads "Needs confirming", the switch is off, and a notice says "Your firewall needs to confirm automatic updates again." with **Confirm again** (asks the firewall for the permission; a code if somebody gets codes) and **Turn off**.
- The Overview's update line says the same, with **Confirm**.
- An agent's Software section links to it with the same sentence.

The last nightly run shows on the Firewall page with its result: when it failed, the reason follows the date (for example "Failed: Automatic updates are off."). On the Overview, a failed last run with automatic updates on gives "The last nightly update failed:" and the reason, until a later run works or the firewall is given the permission again after it. A run someone cancelled is shown as cancelled, not failed.

The code is `proposeAutoUpdateFromBeat` (and `askAgain`) in `app/(vm)/lib/auto-update.server.ts`; what the pages show comes from `app/(vm)/lib/auto-update-view.ts`.

## How a run works

The window applies to the whole organization. Your firewall updates first. Once it is back and its disk unlock service answers, agents and the brain update in small groups. Chats and network access can pause while boxes install software or reboot.

The run checks Ubuntu packages, Chrome, Tailscale, the configured Node major, Docker and containerd within their configured major versions, and stable OpenClaw patches in its pinned monthly version line. OpenClaw archives are checked against the registry's SHA-512 integrity, and a patch is installed only when ControlClaw's meeting fixes already know its code; a newer one is skipped, and the agent's health check says "a newer OpenClaw patch is waiting for review". If the registry cannot be read, the installed OpenClaw stays; a box without one gets the pinned archive and checksum. A failed OpenClaw upgrade is rolled back, and the agent is started again ([`docs/ops/t-openclaw-autopatch.md`](../../../../docs/ops/t-openclaw-autopatch.md)). Plugins and other explicitly pinned binaries keep their versions until the Ansible release changes them.

On the firewall, the nightly run also installs ClickClack patch releases for [Team chat](team-chat.md). Minor and major ClickClack releases follow the version pinned in Ansible.

Automatic ControlClaw updates install the newest Ansible commit at least 24 hours old. The manual Update button keeps its existing behavior. Every eligible running box is included, even when its ControlClaw commit has not changed, because OS and OpenClaw patches can change independently.

The scheduler checks at eleven minutes past each hour, using your chosen time zone. It starts only during the first hour of the window and runs at most once in 20 hours. Daylight saving changes follow the local clock. A skipped start hour waits until the next night; a repeated hour does not start a second run.

A box that has not started when the window closes waits for the next night. Installation already in progress finishes safely. Required reboots begin only before the deadline; a pending reboot after that waits for another maintenance run. Reboots can take a few minutes to finish. The batch waits for each box to answer after reboot before moving on.

A completed backup less than 24 hours old covers an agent's automatic update. Otherwise the normal backup-before-update hook runs. Ubuntu unattended security upgrades remain a daily safety net, with automatic reboots disabled and needrestart in report-only mode. On a blocked agent, package downloads work during the maintenance run's firewall exception.

The Software section shows whether a reboot is required and when the box last booted. The Firewall page also shows the last automatic run. Disable automatic updates to stop new runs; an installation already underway continues.

Existing firewalls and agents must first receive a manual update that supports this feature. The firewall refuses automatic calls to older agents that would ignore the maintenance mode. The standing permission is encrypted on your firewall, and an unreadable or absent permission refuses automatic runs. The standing permission written on first use is the same permission, in the same place.
