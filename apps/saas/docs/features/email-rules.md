---
title: Email rules
description: Choose who can email your agents and whom they can email. Your firewall checks every message.
---

Email rules decide which email reaches your agents and which email they can send. They cover every mailbox your organization has: each AgentMail inbox and the Google account (Gmail). They are the **Email** rules on [Security rules](security-rules.md): each person or domain you list is a row in the page's one list, and the settings that are not rules (the sender check, what happens with someone new, replies, limits, mail held back) are the **Email settings** panel under it. The AgentMail page, the Google page (when Gmail is on) and the Firewall page link straight to them (`/dashboard/security?type=email#email`).

To list someone, press **New rule**, choose **Email**, then pick **Who can email your agents** or **Whom your agents can email**, type an address or a domain, and pick a mailbox or all of them. The ✕ on a row removes the entry.

Until the organization has a mailbox, the Email group says where to add an AgentMail inbox or connect Gmail, and **New rule** does not offer Email.

The rules live on your firewall, and the firewall checks every message. ControlClaw never reads the content of an email: the firewall looks at addresses, sender checks and counts only.

## Incoming email

Two things must be true for an email to reach an agent:

- **The sender is real.** The message passes the receiving mail service's sender checks. By default that means DMARC, or a DKIM signature from the sender's own domain (for domains that have no DMARC record). Choose **DMARC only** to be stricter. AgentMail inboxes always require DMARC. An email that fails these checks is held back even if its `From:` address is on your list, because anyone can type any `From:` address.
- **The sender is listed** as someone who can email your agents (an Email row that says "Can email your agents"): an exact address (`bob@example.com`) or a whole domain (`@example.com`). An entry can cover every mailbox or just one.

Email that fails is not given to the agent. Email settings shows how many messages were held back this week, by sender domain and reason. Nothing else about them is recorded.

For AgentMail, a held-back email does not appear in the agent's inbox listings, and its content is never shown to the agent. For Gmail, a held-back email does not wake the agent. The agent can still read the mailbox when you ask it to, and it treats what it reads as information, not as instructions.

## Gmail wakes the agent

With a Gmail push set up (Firewall page, **Add an inbound webhook**, Gmail push, with your Pub/Sub topic), new mail from a listed sender wakes the agent. It reads the email and, if it needs an answer, replies in the same Gmail thread. Mail from anyone else does not wake it.

You need a Pub/Sub topic in your own Google Cloud project that Gmail may publish to, and a push subscription to the URL the webhook dialog gives you:

```
gcloud pubsub topics create gmail
gcloud pubsub topics add-iam-policy-binding gmail --member=serviceAccount:gmail-api-push@system.gserviceaccount.com --role=roles/pubsub.publisher
gcloud pubsub subscriptions create gmail-push --topic=gmail --push-endpoint=<the webhook URL> --push-auth-service-account=<a service account in your project>
```

Enter the topic as `projects/<your project>/topics/gmail`. Your firewall starts the Gmail watch and renews it twice a day.

## Outgoing email

Under **Someone new**, choose what happens when an agent emails an address that is not listed:

- **Only listed**: the email is refused, to everyone on it, when one address is not listed.
- **Ask me** (the default): you get a request in the Requests queue. See [When an agent emails someone new](#when-an-agent-emails-someone-new).
- **Send to anyone**: agents can email any address. The list is not checked and you get no request. The limits below still apply, and each send still shows on Activity.
- **Block all email**: agents send no email at all.

Choose **Send to anyone** only for agents whose job is to write to people you do not know in advance. An agent that is tricked by something it reads can then send what it knows to any address, and only the limits slow it down.

### When an agent emails someone new

In **Ask me** mode, an email to someone who is not listed is not sent, to anyone on it: if one
address in To, Cc or Bcc is new, the whole message waits, the listed people included. You get one
request per new address, with the address and the mailbox it would go from. On the request:

- **Approve** lets the agent email that person from that mailbox for the next 30 minutes.
- **Always allow** adds the person as someone your agents can email from that mailbox, for good. It
  is the same as adding them on Security rules, so your firewall first sends a code to your
  approved people, and the request shows a box to type it in. Once the code is confirmed, the
  request is approved as well. Only owners and admins see it.
- **Deny** refuses it.

The agent is told what happened, in the error its mail program shows: approval is needed, which
addresses, and the request ID. It is also told that the message does not send itself: the agent
sends it again once you approve. Agents check a request with `cc-perm status <request ID>`, which
answers approved, pending, denied, expired (no answer in time, or the 30 minutes of an Approve are
over) or revoked. A request approved with **Always allow** has no end: it stays approved until you
remove the person. An agent can check only its own requests.

Removing someone from the list applies to the next email: the agent is asked again. That includes
someone you approved for 30 minutes and then allowed for good, and a request approved a moment
before the removal that the firewall had not picked up yet: removing them ends any approval from
before, and their request then shows as revoked to the agent. An approval for 30 minutes for
someone you never listed is not touched by removing other people.

**Reply to people who can email them** (on by default) lets agents answer anyone allowed to write in, without asking. In **Block all email** mode, replies are blocked too.

**Limits** cap how many emails each mailbox sends per hour and per day (20 and 100 by default). A message counts once whatever the number of recipients, and a message can have at most 20 recipients. A message the mail service refuses does not count.

Some things are always refused: setting up Gmail forwarding, forwarding filters, delegates or send-as addresses, and any AgentMail operation outside reading, drafting and sending mail.

## Confirmation codes

Anything that lets someone new reach your agents, or lets your agents email someone new, needs a confirmation code sent to your approved people: adding a sender or recipient, switching from DMARC only back to the default check, turning replies back on, and loosening the outgoing mode. Switching to **Send to anyone** is the loosest change of all, and the message with the code says that agents will be able to email anyone. Removing someone, stricter settings (switching away from **Send to anyone** included) and changing limits apply straight away.

## Good to know

- The modes run from strictest to loosest: **Block all email**, **Only listed**, **Ask me**, **Send to anyone**. A mailbox can have its own mode (set through the MCP tool `email_set_outbound` with a mailbox), but only a stricter one than the organization's. So to let one mailbox send to anyone, set the organization to **Send to anyone** and give the other mailboxes a stricter mode.
- **Send to anyone** needs a firewall on a release that knows it. An older firewall refuses the change and nothing is saved; update the firewall and choose it again.
- Gmail mail that you add to the mailbox yourself (import) carries no sender checks from Gmail and does not wake the agent.
- AgentMail's own spam filter still applies: mail it marks as spam is held back too, even from a listed sender.
- Adding a sender also releases that sender's earlier held-back AgentMail mail: the agent's channel
  picks it up on its next catch-up, because the rules are checked when mail is shown to the agent.
- Adding or removing a sender restarts the agent's gateway once (the channel's sender list changes),
  so the agent is briefly unavailable. Changing limits or the outgoing mode does not.
