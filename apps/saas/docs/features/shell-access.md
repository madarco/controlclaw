# Letting ControlClaw support in

Nobody at ControlClaw has a key to your boxes. There is no operator key in any box's
`authorized_keys` — you can check, the setup code is public — port 22 is shut at the cloud
provider's firewall, and each box turns off root login and password login for itself so that an
open port would not be enough. That is the point of the product, and it is also the problem: when
something on a box breaks badly enough, there is no way for us to look.

**Shell access** is the way out of that. You decide, in words, for how long, and you confirm it
with a code sent to you on a channel you already talk to your agent on. Then the box lets us in —
and shuts the door again by itself.

Find it as **Shell access** on an agent's page (`/dashboard/agents/<id>`), and on your firewall's
page (`/dashboard/firewall`). Owners and admins can grant it; members can see every grant and
every login.

## How it goes

1. You pick a box, a window (1 hour, 3 hours, 24 hours, 2 days or 3 days) and write a line about what is wrong.
2. Your firewall writes its own one-line summary — *"Let ControlClaw support open a shell on
   marcobot for 1 day"* — and has one of your agents send it to you, with a 6-digit code, on a
   channel you have connected.
3. You read the message. **If it does not say what you just asked for, do not type the code.**
4. You type the code. Only then does the box mint a key, put it in place and open the port.

Codes last 10 minutes and allow 5 tries.

**There is no shortcut when nobody is approved yet.** Other changes — the first channel, the first
model provider, an agent update — go through on first use if you have nobody set up to receive a
code. This one never does. If you have no channel connected and nobody approved on it, this button
refuses and says so. Connect a channel and approve yourself first. The reason is simple: an
organization that cannot be asked is an organization that cannot say yes, and "nobody could confirm
it" must not turn into "so we let ourselves in".

## What a session can do: everything

Say it plainly, because the console does. **For the length of the window, ControlClaw support has
full root on that box.** Not a narrowed-down account, not a read-only look: root. They can read
every file, change every file, restart anything and install anything.

That is a deliberate change (it used to be a scoped account, and on your firewall an account with
no sudo at all). The old arrangement read as a safeguard and was not one — anyone who can read a
box can read its secrets whatever their privileges — and it meant the one thing this feature exists
for, a box that has stopped responding, was often the thing support could not fix. So the privilege
is now honest and what protects you is the three things that actually do: you have to say yes with
a code, it ends by itself, and every login is on the record.

Root arrives with the window and leaves with it. The box writes the permission when it opens the
door and takes it away when it shuts it — at the deadline, when you press Close now, and on every
reboot.

**On your firewall box that means the secrets.** It is the box holding your channel tokens, your
model provider keys and the certificate authority every one of your agents trusts, and a session
there can read all of them. Granting shell access on your firewall is, in substance, handing those
over. Treat it that way. The console says so before the button, and the confirmation dialog says it
again.

**On an agent box it means the agent.** Everything that machine holds — the agent's files and
conversations, and the browser profile with whatever that agent is signed in to.

## The key is made on your box, not by us

We never hand a box a key that somebody else chose. When you confirm, **the box generates a fresh
ed25519 keypair itself**, keeps the public half in the account we log in as, and hands the private
half back once, through your firewall, to ControlClaw. It is stored encrypted, it is never written
to a log, an event or your activity feed, and there is no way to read it back except the one below,
which tells you when it happens.

When the window ends the key is deleted. Every grant gets its own key; there is no standing key
anywhere.

## It ends by itself

At the moment the box opens the door it also sets its own timer to shut it. Nothing on our side has
to remember: if ControlClaw forgot, or if ControlClaw were taken over entirely, the box still takes
root away, removes the key and closes the port when your window is up. The port is also shut at the cloud
provider's firewall, which is the outer gate, and our copy of the key is deleted.

You can end a session early at any time with **Close now**. It shuts the provider's port and
deletes our key immediately, before the box has even been told.

**Ending the window ends the session, not just the next login.** If somebody at ControlClaw has a
shell open when the time runs out, that shell is closed — and so is anything they started from it
that was still running with root. It would not be much of a deadline otherwise: a terminal opened
in the first minute of a three-day window would outlive the window by as long as nobody closed
it. The box is what does this, so it also happens on a reboot, and it happens on the box's own
timer whether or not ControlClaw is reachable.

Close now does the same, with one honest caveat: it deletes our key and shuts the provider's port
straight away, but ending a shell that is *already* open is something only the box can do, so that
part waits for the box to get the message. If the box is unreachable — which is the situation this
feature exists for — its own timer is what ends the session.

**A restart ends it too.** If the box reboots while a session is open — because you restarted it,
or because the provider did — it comes back with the key gone, the root permission gone and the
port shut. A window you
agreed to is not something a restart should quietly extend, and a reboot is the last moment anyone
should want a door opening again on its own. The box tells us when it comes up, so the console
shows the grant as closed with the reason rather than counting down to a deadline that stopped
meaning anything. If support still needs to get in, let them in again.

## The account we log in as is not the one your agent runs as

A session lands in an account called `ccsupport`. It exists for this and nothing else: no process
runs as it, it has no password, and outside a window it has no key either, so there is nothing to
log in to.

Your agent runs as a different account, and that one's permissions do not change while a grant is
open. It matters because the agent is a program on the internet: if root followed the grant into
the account the agent runs as, then for a day or three any way into that program would also be a
way to root. It does not, so it is not.

## On a locked box, there is much less to see

This is the one piece of good news in this page, and it is new.

Your boxes' disks are encrypted ([Disk encryption](disk-encryption.md)), and a box that has not opened
its disk yet — the case where you are most likely to need us — is a box where **there is nothing of
yours to read.** The operating system is there, the logs are there, the reason it did not come up is
there. Your agent's files and conversations, your tokens, your keys: all still ciphertext, on a disk
the box itself cannot open until one of your other boxes or your recovery key opens it.

So a rescue session on a locked box is the version of this feature we are happiest about. It is also
why granting shell access still works on a box in that state: we deliberately did not make the SSH
door depend on the disk being open, because that would take the tool away exactly when it is wanted.

The flip side is unchanged and worth repeating: **once the disk is open, a session sees everything
above.** Encryption protects a disk at rest, not a running box.

## You are told when we use it

A grant says we *may* come in. It does not mean we have. When somebody at ControlClaw actually
takes the key:

- it is written to our own audit log, with who took it and when;
- **every owner of your organization gets an email** — *"ControlClaw support accessed marcobot"* —
  naming the box, the time, and the reason you gave when you granted it;
- a line appears on your **Activity** page.

And separately from all of that, **every SSH login on the box is reported** — read off the box's
own sshd log, not from anything we say about ourselves. One line on your Activity page per session,
with the account, the fingerprint of the key that was used and the address it came from. A login
with a key no grant of yours installed would show up there exactly the same way.

The page also shows, while a grant is open, how many times the key has been taken and when it was
last taken.

## What this does not solve

**A box whose agent is dead cannot do any of this.** Minting a key and opening a port are things
the box does; a box that is not running, or whose agent process is gone, cannot be asked. That case
is still provider-level rescue — a console session or a rescue-mode boot at the cloud provider,
done by us, with no code from you. [`docs/security-design.md`](../../../../docs/security-design.md)
has always said we hold that ability, because we provision the machines.

What this feature changes is everything *short* of that. The ordinary case — a box that is up and
misbehaving — no longer needs the extraordinary tool. It becomes something you said yes to, that is
written down, and that ends on its own.

**Shell access is not available on an unsecured development box.** Those have no firewall behind
them, so there is nothing to send you a code, and this is never granted without one.

## For operators

- The page is `/admin/support-access`: every grant across every organization, which box, who
  granted it, until when, and whether the key has been taken. System `admin` can read it; only a
  system `owner` can take a key.
- Taking a key writes the `admin_audit` row, emits the customer's `ssh.accessed` event and sends
  the owners' email **before** it returns the key. If the email fails it is not silent — a second
  audit row records that the owners still have to be told by hand.
- The key is shown once, with the `ssh -i …` line to run. It is not stored anywhere you can get it
  back from after the window ends.
- **The close ends live sessions.** `cc-ssh-close` finishes by terminating everything the
  `ccsupport` account has running: `loginctl terminate-user`, then a sweep over `/proc` for any
  process whose `loginuid` is that account's, then `pkill -KILL -u ccsupport`. The middle one is
  the load-bearing one — `pam_loginuid` stamps `loginuid` at login and the kernel will not let it
  change across `setuid`, so it still finds a process that ran `sudo -i` and is now uid 0, which
  `pkill -u ccsupport` cannot see. Removing the sudoers drop-in only stops the *next* `sudo`;
  this is what stops the one that already happened. It is safe to do only because `ccsupport`
  runs nothing else — the same line against `controlclaw` would kill the agent.
- The box-side pieces are `cc-ssh-open` and `cc-ssh-close` in the Ansible repo, behind a narrow
  sudoers rule. `cc-ssh-open` takes the window in seconds as its only argument and the public half
  of the key on stdin; it writes `/etc/sudoers.d/controlclaw-support-root`
  (`ccsupport ALL=(ALL) NOPASSWD: ALL`, validated with `visudo -cf` before it goes anywhere sudo
  reads), installs the key in `/home/ccsupport/.ssh/authorized_keys`, opens 22 and arms the timer.
  It is all-or-nothing: a step that fails takes the drop-in and the key back out, so a failed open
  never leaves a box half-granted. `cc-ssh-close` removes the drop-in **first**, then the key, then
  the port. Neither script sees the private half.
- **`ccsupport`, not `controlclaw`, and that is the point.** The agent runs as `controlclaw`, whose
  sudo is the scoped list in `tasks/user.yml` and does not widen while a grant is open. Handing
  `NOPASSWD: ALL` to that uid would hand it to an internet-facing daemon for the length of the
  window, and a drop-in that failed to come off would hand it to it for good. `ccsupport` runs
  nothing, so the same accident grants nobody anything. It is also why the agent no longer writes
  `authorized_keys`: `/home/ccsupport` is a directory it cannot write, and the public key goes to
  `cc-ssh-open` on stdin instead.
- **What that does not stop.** Anything running as `controlclaw` can call `sudo cc-ssh-open` for
  itself — that rule is on the box, not behind the HTTP auth — mint a key and log in over loopback.
  A compromised agent is therefore still one step from root on its own box. What it cannot do is be
  quiet about it: the login is read off the box's own sshd journal and lands on the owner's
  Activity page whether a grant exists for it or not, which is the same property that catches a key
  the control plane never handed out. Closing it properly means `cc-ssh-open` verifying the
  firewall-signed token itself; that is in the backlog, not here.
- **Re-provisioning sweeps a stale grant.** `ansible-pull` removes the drop-in when no
  `cc-ssh-close.timer` is armed, so a window that ended badly — a close that could not run, a disk
  restored from a snapshot — does not leave a standing root grant behind. A live grant is left
  alone.
- **A reboot ends a grant, and the control plane hears about it.** `cc-ssh-close-at-boot.service`
  runs `cc-ssh-close` on every boot, before the agent starts (`Before=controlclaw-agent.service`,
  and the firewall box's equivalent). The agent then reports its own view of the session in its
  ready report, and `/api/vm-agent/ready` settles any grant the box no longer holds: closed, with
  the reason, the provider's port-22 firewall removed and our copy of the key deleted. Before that
  the grant sat "open" in the console for the rest of its window, offering a key that opened
  nothing. An `ssh` field absent from a ready report means a box too old to say, and changes
  nothing; a grant opened *after* the reading was taken is skipped, because a box answers the
  firewall while its own bootstrap is still running and a report in flight must not close a
  session that was granted a moment later.
- A grant is unaffected by the box's own SSH lockdown (`ssh-lockdown.yml`, `ssh_debug: false`). That
  lockdown empties **root's** `authorized_keys` and refuses root and password logins; the grant's key
  goes to the `ccsupport` account and `PubkeyAuthentication` stays on, so `ssh ccsupport@…` is
  still the way in. You log in as `ccsupport` and `sudo` from there, never as `root` directly —
  `PermitRootLogin no` stays exactly as it is, which is also what keeps one journal line per
  login.
- **Boxes built before 2026-09-26 still have the owner's personal key and the old sshd config.**
  Their firewalls no longer allow 22, so nobody can reach it, but the key is on the disk until the
  box is rebuilt or re-provisioned. The sentence at the top of this page is true of every box built
  after that date and of any older box that has since been re-provisioned.
