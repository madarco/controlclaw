# Confirming an update with the recovery key

Updates need a confirmation code, and the code reaches you through one of your agents' channels
(Telegram, Slack, WhatsApp). If every agent that runs one of those channels is down, nobody can send
you the code, and that includes the code for the update that would bring the agent back. This is the
way out.

## What you see

You press **Update** on an agent, on the Firewall page, or **Update everything**. Instead of "Enter
the code we sent you", the dialog says **Nobody could get the code**, shows why (usually "OpenClaw is
not running on this box"), and offers **Can't get the code? Use your recovery key**.

Drop the `controlclaw-recovery-key-….txt` file you saved when you turned on backups, or paste the
`ccrk1 …` key, and press **Open**. The dialog then shows what your firewall locked in, in its own
words ("Update the software on your firewall"). If that is what you asked for, press **Confirm**.

If you would rather not paste your key into a web page, open **Rather not paste your key here?** and
run the command it shows on your own computer:

```bash
npx @controlclaw/recover answer <the long string the dialog shows>
```

It asks for the key there, prints the same summary and a 16-letter answer. Type the answer into the
dialog and press **Confirm**.

Afterwards the Activity feed says **confirmed with the recovery key**, and once any of your agents
can send messages again, you get one: "a change to … was confirmed with your recovery key". If you
did not do that, somebody else has your key: make a new one in Settings → Backups.

## When it is offered

- Only when the firewall **tried** to send a code to somebody you approved and every attempt failed.
  It is not a way to skip codes: when a code went out, the recovery key cannot stand in for it.
- Only when your organization has a recovery key (you set one when you turned on backups).
- Only for updates: an agent, the firewall, and Update everything. Other changes still say the
  agent has to be running.
- Only to owners and admins.

The answer works once, for that one change, for ten minutes, with five tries — the same as a code.

## How it works

The firewall makes a random answer and locks it with your recovery key's public half, which it
already holds for backups. Only your key opens it. The firewall keeps a hash of the answer and checks
what comes back, exactly as it checks a code. ControlClaw passes the locked answer and your reply
along and cannot read the first or forge the second. The full reasoning is in
[`docs/security-design.md`](../../../../docs/security-design.md) § Confirming a change with the
recovery key.

## Gotchas

- **On a dev pair** the firewall's dev route normally hands the code back to the control plane. When
  a real approved person was tried and could not be reached, and the org has a recovery key, the
  recovery key wins instead, so this path can be tested on a dev pair.
- **The key file you drop is read in the page** and only the key goes into the paste box; the key is
  cleared from the page as soon as the answer is out.
- **A firewall restart** drops the pending answer, as it drops a pending code. Start the update again.
- `npx @controlclaw/recover answer` needs a version of the CLI published after this feature.
