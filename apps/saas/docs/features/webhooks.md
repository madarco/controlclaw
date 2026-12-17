# Inbound webhooks

Something outside ControlClaw can hand something to one of your agents: a Gmail push when new mail
arrives, a GitHub event, an alert from your monitoring. You register it once in the console and you
get back a URL to give the other service.

**Every delivery arrives at your firewall first.** The firewall checks it is genuine, and only then
does it reach the agent. Nothing about the agent is exposed to the internet, and a delivery that
does not check out never gets near it.

## Adding one

**Firewall → Inbound webhooks → Add.** You pick what is sending to it, which agent it goes to, and
which port on that agent.

Two kinds of check, and they are the only two:

- **Gmail push.** Google signs each push with a token minted for your webhook's exact URL. Your
  firewall verifies that signature against Google's published keys and that the token was for this
  URL and no other.
- **Something else, with a signing secret.** We generate a secret. The other service signs the body
  with it and your firewall checks the signature.

When you add one you get the URL and, for a signing secret, the secret itself. **The secret is shown
once.** It lives on your firewall and nowhere else, and we cannot show it to you again: if you lose
it, change the check and get a new one.

## Confirming it

Adding a webhook opens a new way into your organization, so it takes a confirmation code, the same
way connecting a channel or a model does. Your firewall writes a one-line summary of what is being
asked, sends it with a 6-digit code to the first person approved on one of your channels, and
applies the change only when you type that code back.

The message says exactly what it is confirming. **If it does not match what you asked for, do not
enter the code.**

Some things do not take a code, because they only ever narrow what is possible: turning a webhook
off, removing one, and lowering a limit. A webhook you want off is an incident, and it must not wait
on a channel being up.

An organization with nobody approved on any channel yet has no way to receive a code, so its first
webhook applies without one. The console says so when it happens.

## What the firewall checks, and what it does not

The checks are deliberately generic. Your firewall knows "a signature over these bytes" and "a token
from this issuer for this exact audience", and nothing about Gmail, GitHub or anyone else. Anything
provider-shaped runs on your agent, not on the box that holds your secrets.

Both checks must pass when both are on a registration. There is no "either will do", because two
checks that either may satisfy is one check with extra words.

Every delivery is also:

- **capped** at 256 KB by default and 1 MB at most. More than that is refused before it is read.
- **rate limited**, 60 a minute by default. Refused deliveries are counted separately from real
  ones, so somebody who learns your URL and floods it cannot use up the budget the real sender
  needs.
- **pointed at a narrow range of ports.** A delivery can only reach ports 8700-8799 on your agent,
  which is where a listener that expects one runs. It can never reach the agent's own control port
  or its browser.

## Watching it work

**Activity → Network.** Every delivery is there, and so is every refusal, with the reason in plain
words:

> Gmail push, refused, the token was for a different audience

There is no sender address on those lines, deliberately. The only address your firewall can see is
the proxy's, and a wrong address on a page you read for security is worse than none.

The body is never recorded. Not in Activity, not in our database, nowhere. A webhook body is your
email or your ticket, and it passes through without being kept.

## If your firewall is rebuilt

The secret lives on your firewall and is sealed with that box's key, so a rebuilt firewall does not
have it. The webhook then shows **Needs its secret again**, and deliveries are answered in a way
that makes the other service retry rather than give up. Change the check, get a new secret, and give
it to them.

## Gmail push, specifically

It has a second home. The **Google** page (Integrations → Google) carries a Gmail push row that
shows whether it is set up, how many deliveries it took today, and a switch to pause it — the same
registration as here, listed where the rest of Google is. Registering it there and registering it
here do the same thing. Everything else about webhooks stays on this page.

Gmail push needs two things that are not part of this feature:

1. **A Google account connected to your organization** ([Google account](google-account.md)), which
   needs your own OAuth client.
2. **A Pub/Sub topic and push subscription in your Google Cloud project**, pointed at the URL this
   page gives you, with OIDC enabled.

Once both exist, your agent runs a watcher that Google's pushes are delivered to, and the watch is
renewed automatically every twelve hours (Google expires one after seven days).

## Known limits

- **Gmail push has not been driven end to end yet.** The path through the firewall is tested, with
  a token signed for the exact audience, but a real Gmail push needs a connected Google account and
  that is not buildable until your own OAuth client can be connected. What is untested is Google's
  own claims and whether the watcher accepts its envelope, not the firewall's check.
- **One change at a time** for the whole organization. A second one while the first is waiting on a
  code would overwrite that code.
- **The URL names your firewall.** The other service learns a ControlClaw hostname for your
  organization. If you would rather it did not, a Tailscale Funnel address is the alternative and is
  not built yet.
