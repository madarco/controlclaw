# Internet access: site rules and which box they apply to

The Internet access page (`/dashboard/internet`) holds the site rules your firewall reads before any
of your boxes reaches a website. The same rules are the **Websites** rules on
[Security rules](security-rules.md), in one list with the Messages, Email and Auto approve rules:
you can add, edit, switch, turn off and delete them from either page, with the same dialog, and a
line under this page's title links there. The residential exit and incoming webhooks are only here. This note covers who a rule is for, how to see the rules for one
box, and the brain's own rules. The exit card on the same page is in
[residential-exit.md](residential-exit.md).

## How rules are read

The firewall reads rules in order, lowest **Order** first, and the first one that matches decides.
Two rules with the same order are read oldest first. When nothing matches, the site is allowed and
logged.

## Which box a rule applies to

Every rule has an **Applies to** setting in the new-rule and edit dialog:

- **All boxes** (the default). The rule applies to every agent, and to the brain.
- **One box**: any of your agents by name, or your brain if you have one.

Each row in the list shows this as a small label next to the rule's name: "All boxes", or the box's
name with an agent or brain icon. A rule for a box that is no longer offered (one being deleted, for
example) says "One box".

## Seeing the rules for one box

The **Show** menu above the list filters it to one box (on Security rules, the **Agent** filter does
the same). You then see what the firewall actually
reads for that box: its own rules and the rules for all boxes, together, in the firewall's order.
The label on each row tells you which is which.

The choice is kept in the address as `?box=<id>`, so you can send someone a link to it.

## Your brain's rules

When your organisation has a brain, ControlClaw gives it its own rules: it may reach the AI Gateway,
for search, the certificate authorities that renew its HTTPS certificate, and the Ubuntu package
mirrors, to download its daily security updates (GET and HEAD only). Everything else is
blocked. They are not in the full list. Pick your brain in the **Show** menu to see them, in order,
with the brain's other rules and the ones for all boxes. Each is marked **Managed**.

These rules are managed by ControlClaw. You can't edit, turn off, reorder or delete them, and the
server refuses those changes too, not just the page.

You can still scope a rule of your own to the brain. It is read **after** the brain's rules (yours
start at order 0; the brain's sit below 0), so it can't open a site they block, or change what they
allow. The dialog says so when you pick the brain.

A rule for **all boxes** reaches the brain too, but the same way: after the brain's own rules, so
it changes nothing for the brain. Filter the list to your brain to see the whole order.

## Rules for your providers and channels

ControlClaw adds an allow rule by itself for each thing you set up that an agent has to reach, so it
keeps working if you block every other site (a `*` block rule of your own):

- a model provider your firewall took (a key, the ChatGPT sign-in, or the included AI): its host,
  for every agent;
- a Telegram, Slack or WhatsApp connection, an AgentMail inbox, or a Google account with Gmail, on an
  agent: their hosts, for that agent.

Each rule is one exact host (for example `api.anthropic.com`, `api.telegram.org`), never a wildcard.
The list, with the reason for each host, is in `rust/crates/cc-contracts/managed-egress.json`. The rules
say what added them and are marked **Managed**. You can't change, turn off or delete them; they go
when the provider or the channel is removed. They are read before yours (order -5), so a rule of yours
for one of those hosts is not reached: to stop an agent reaching its provider or channel, remove it.

They are not rows in the database. The console makes them from your settings each time the firewall
or a page reads the rules (`app/(mitm)/lib/managed-egress.server.ts`), so they cannot fall out of step
with them. Their ids start with `managed:`.

Your firewall marks each request such a rule let through (`managed` in its record). AI Log Review
skips the ones that carry your own key or token, which the firewall put in: the model calls carry the
agent's whole conversation, and a bot's polling is the same request every few seconds. It still reads
a request on those hosts sent with a key the firewall did not put in (someone else's bot or account),
anything refused there, and your own rules for the same host.

## Gotchas

- A brain rule is recognised by two things together: it is scoped to the brain box, and its order is
  one of the two the brain's rules are written at (-20 for the allows, -10 for the block). A rule you
  scope to the brain yourself is never mistaken for one of them.
- Without a brain, the page has no brain option and nothing else changes.
- The counts above the list show only when there are rules. They count what is listed, so the brain's rules count only when the brain is
  picked.
- **Check each request with the AI** (under **Advanced** on an Allow rule) marks the rule
  **Checked by the AI**, the same words a Messages rule with a sentence carries on Security rules.
  The two checks differ: when the AI cannot answer, a website request goes through under the rule's
  Allow, while a message is stopped. See
  [Security rules](security-rules.md#two-kinds-of-ai-check). The optional note is now labelled
  **What the AI should look for**.
