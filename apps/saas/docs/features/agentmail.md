---
title: Agent email with AgentMail
description: Give an agent an inbox, claim the account, and move an address between agents.
---

AgentMail gives each agent its own `name@agentmail.to` address. Your agent can send email through the bundled AgentMail skill. Email it from an allowed sender address and the email channel starts a conversation; the agent replies in the same thread.

Open **Integrations → AgentMail**, or follow **Email** on an agent's page. Choose the agent and edit its email username. The first time, confirm an owner email you can read. Choose **Give this agent an email**.

AgentMail sends a claim code to the owner email. Enter that code on the page. You can also sign up at [the AgentMail console](https://console.agentmail.to) with the same email and choose **Check again** in ControlClaw. There is no second ControlClaw confirmation code.

Before claiming, the account cannot receive email or create more inboxes. It can send only to its owner, up to ten messages a day. ControlClaw waits for the claim before activating your agent's email. A claimed free account currently includes three inboxes; AgentMail can change its limits, and the page shows the limits returned for your account. Manage your plan or upgrade at the AgentMail console.

## Who can email the inbox

Who can write to an inbox is set under **Email** in **Security rules**, together with whom your agents may email. See [Email rules](email-rules.md). The AgentMail page shows each inbox's current list and links there (**Email rules**, under Your inboxes, and **Who can email** on each inbox). Adding a sender needs a confirmation code; removing one does not. When email rules arrived, each inbox's existing list was moved there unchanged.

Use the address your mail app actually sends from. For example, an email sent to `you+agents@gmail.com` may receive a reply from `you@gmail.com`. Add both if you want both to be allowed, or add the whole domain. ControlClaw does not remove plus-tags or otherwise normalize addresses. Mail must also pass DMARC to reach the agent, so a forged sender address is held back even if it is on the list.

The channel replies to allowed senders in the existing thread. The separate CLI skill can send new messages when you ask the agent to do so; sending to someone new follows the outgoing email rules.

## An existing account

If your email already has an AgentMail account, open **Use an existing AgentMail account** and paste an API key from its console. Your firewall checks the account and lists the inboxes that key can access. Choose an agent beside an unassigned inbox.

An organization or pod key lets the firewall make separate inbox keys. An inbox key gives access to that inbox only. The imported key needs API key read permission so the firewall can verify its scope. To create and revoke agent keys, an organization or pod key also needs API key management permissions. A restricted inbox key without permission to revoke itself cannot complete an unassignment; import an organization key first.

One AgentMail organization can be attached to a ControlClaw organization. A key from another AgentMail organization is refused with an explanation, without replacing the existing account.

## Moving or deleting an inbox

Choose **Unassign**, then choose another agent. ControlClaw revokes the previous agent's inbox key and issues a new key when you attach the inbox again. If you imported only an inbox key, paste a fresh key before reattaching it.

Deleting an agent keeps its inbox and mail. Its inbox appears as unassigned. If it was your last agent, ControlClaw keeps the firewall holding the AgentMail account, so the credentials survive. That firewall continues to use hosting resources. An owner can use **Firewall → Tear it down now** to stop those resources and discard its keys. This keeps mail at AgentMail, but you must import a key or restore a firewall backup to reconnect.

**Delete inbox** is separate. You must type the full address in the confirmation dialog. It permanently deletes the inbox and its mail at AgentMail.

To move an inbox to another ControlClaw organization, unassign it first, then import a key in the destination organization. The destination must use the same AgentMail organization.

## Where the key lives

The firewall encrypts the AgentMail organization and inbox keys in its own store. Each agent holds a placeholder instead of a key. The firewall replaces that placeholder only on AgentMail API and WebSocket requests from that agent. Copying the placeholder to another agent does not give it access.

The console stores account and inbox metadata, including your owner email, each inbox's address, and its allowed senders. It does not store mail, message subjects, or API keys. Pasted keys and claim codes travel in the encrypted part of a command, which is wiped when the firewall picks it up. Activity shows request metadata with addresses and message IDs removed from paths.

Setup can take a few minutes while OpenClaw starts the email plugin (about six on a 4-core agent; the agent waits up to 15). The inbox stays pending until the agent confirms that the settings are active.

Receiving uses a WebSocket connection. There is no public webhook endpoint to configure. AgentMail needs an updated agent with the pinned plugin installed; if setup fails, update or start the agent and choose **Retry setup**.
