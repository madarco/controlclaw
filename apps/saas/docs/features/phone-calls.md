---
title: Phone calls with Twilio
description: Assign your Twilio number to an agent for voice conversations.
---

Open **Integrations → Phone (Twilio)**. An owner or admin can connect an existing Twilio Account SID and Auth Token, refresh its voice-capable numbers, and assign one number to one agent. You can also follow **Phone** from the agent’s settings.

Your firewall keeps the token encrypted. Account identifiers in the console and confirmation summaries appear as `AC…last4`. The control plane reserves accounts by a SHA-256 hash; it stores only a masked SID for display. Connection credentials travel to the firewall in a sealed, single-delivery command. The agent receives a placeholder that works only through its firewall for permitted voice-call operations. After a firewall rebuild, the page keeps the account’s display information and asks you to enter the token again. A restored encrypted firewall backup can recover the account.

Connection, token replacement, assignment and additions to the caller list require a confirmation code delivered through an approved channel. Read the firewall’s summary before confirming. Before anyone has been approved on any channel, the first setup needs no code. An unreadable channel store or an offline approved recipient does not bypass confirmation. Removing callers and unassigning do not need a code.

Choose a purchased voice-capable number, an agent, and the callers allowed to reach it. Enter callers in international format, starting with `+`. An empty list blocks incoming calls. **Allow every caller** is a separate, coded choice. Caller ID is a phone-network assertion; avoid using a phone conversation alone to authorize sensitive actions.

Assignment replaces the number’s voice webhook and status callback. Numbers attached to a Voice Application or SIP trunk must have that binding removed in Twilio first. SMS settings are unaffected. Setup installs the pinned voice-call plugin with verified npm provenance and integrity, checks its active configuration and signed webhook handling, then writes and reads back the number’s routing. Keep the agent running until setup reports **active**. Use **Retry setup** after starting or updating a stopped or outdated agent. Updating an agent with a number assigned needs no Retry: the agent waits for the update to finish and OpenClaw to come back, then finishes setup by itself, trying up to three more times.

If setup fails, Phone identifies the failed stage when the agent and firewall support it: an incompatible voice runtime, a busy plugin operation, an installation or integrity failure, unavailable gateway, missing model, inactive settings, or missing phone listener. Older boxes show a general setup error. Retry runs setup again with the existing assignment. Installation waits for other OpenClaw plugin operations to finish; it never removes their locks.

Choose **Realtime voice** when assigning a number to speak without a wake name. Select a speech provider and confirm the firewall's summary. Then pick a speech model; each shows its price per minute of call. The gpt-realtime models are billed by use, about $0.04–0.08 a minute (mini about a third of that). An agent that has not been updated offers only GPT-Realtime 1.5. An updated agent also offers GPT-Live 1, the default for new assignments: it listens while it talks, so you can interrupt it at any point, and it costs $0.05 for every connected minute, silence included. Lookups work the same way on GPT-Live: it says it is checking, and the answer follows even if you talk in between. On a call the agent answers every turn by default. **Wake words** (in the assign dialog or the number's Voice settings) make it answer only turns that start with one of its names, which helps on speakerphone or when other people talk nearby; changing them needs no code. With GPT-Live and wake words on, a short rising tone plays when a turn starts with one of the names, and a falling one about 15 seconds after the agent's answer, when it stops listening for a follow-up without the name. AI Gateway is the default when available and can use Included AI credit. Using a ChatGPT/Codex subscription requires selecting it explicitly. Twilio bills the call separately from speech and model use.

Realtime calls support interruption after your speech has been recognized. Say "stop" to stop playback. Recognition and echo checks add some delay; interruption is not immediate at the first sound. Simple replies use the realtime model. Memory and research requests go to your main agent with read-only tools, its configured model and a separate call session. Talking while the agent looks something up does not cancel the lookup: its answer follows once it arrives. After "stop", the answer is kept for your next question instead of being read out. A lookup that takes longer than 30 seconds is reported as failed, and you can ask again. Only one lookup runs at a time: if you ask for something else meanwhile, the agent asks you to repeat it once the first answer is in. A phone caller never gains owner authority, including on an outbound call. Use your approved private channel for messages, file changes, settings and other actions.

If realtime is unavailable, the call uses classic speech. Classic calls take turns: speak, pause, then wait for a reply. If the reply takes longer than about 25 seconds or fails, the agent says it could not get an answer and you can ask again. For classic-only assignments with Included AI, replies use Claude Haiku 4.5 when available on the same credential; other accounts use the agent's selected model. A failed realtime connection can transition once to classic during a call. Revoked permission and exhausted limits end the call instead.

Ask the agent to place outbound calls in **conversation** mode. Choose a **Call limit** from 1 to 60 minutes and **Calls at once** from 1 to 5 when assigning the number. Defaults are five minutes and one call. Edit them in the number's **Voice settings**, without unassigning. Both classic and realtime calls use these limits, including time spent before a fallback. Raising either value requires a 6-digit code, even if the other value is lowered. The firewall lists the old and new values in its confirmation summary. Set up an approved channel before raising a limit above the defaults. Lowering limits needs no code. Saving settings reapplies the plugin and may end active calls. These limits bound duration, not a fixed dollar amount. Configure an AI model before assigning Phone. Notification mode, product recording, call forwarding and SMS are not supported.

A Twilio trial can only call verified numbers and plays a trial message. Upgrade your Twilio account for real use. Calls are billed by Twilio. Enable your destination country in [Voice geographic permissions](https://www.twilio.com/console/voice/calls/geo-permissions/low-risk) before placing international calls. A paid account can still reject a call when that destination is disabled. See the [Twilio trial guide](https://www.twilio.com/docs/usage/trials/try-out-voice) and [Twilio console](https://console.twilio.com/).

Phone permits **one assigned agent and one number per Twilio account**. An account is reserved to one ControlClaw organization. Use a dedicated Twilio account: the assigned agent can inspect or end other calls in that account through the permitted call endpoints. Outbound requests reserve a slot on the firewall before reaching Twilio. Inbound and outbound calls share the assignment limit. An uncertain outbound request keeps its slot until its callback arrives or its maximum lifetime expires. Realtime stream tickets are separately bound to the admitted call.

**Unassign and clear routing** immediately removes the firewall credential and blocks incoming delivery. The firewall disables the plugin and clears the voice webhook and status callback it installed. It does not restore your previous routing or release the purchased number. If Twilio cannot be reached, cleanup remains pending and retries; keep the firewall running or clear the webhook in Twilio yourself. Routing changed independently in Twilio is left alone.

Deleting an agent unassigns its number. A firewall with a connected Twilio account stays running after its last agent is deleted. Before explicitly tearing down that firewall, unassign Phone and wait for cleanup. Teardown removes its credentials; the number remains in your Twilio account.

Activity shows call requests, webhook outcomes and realtime stream admission or closure with masked numbers and safe reason codes. It excludes authorization headers, signatures, speech, DTMF and TwiML. Retry delivery is handled by Twilio and the plugin; the firewall does not cache replies. The pinned plugin can answer duplicate call webhooks with a hangup response, so a retry can end a call. Completed status callbacks can return empty TwiML instead.

The firewall clamps duration to 60–3,600 seconds and concurrency to 1–5 independently of the console. It sets Twilio’s [REST call duration limit](https://www.twilio.com/docs/voice/api/call-resource), checks webhook admission, and ends calls at their original deadline. Each realtime call has its own short-lived speech lease.

## Voice settings

Choose **Voice settings** on the assigned number to change, in one save:

- **Realtime voice** or **Classic**, the speech provider and the speech model, with its price;
- the wake words: the switch and the names;
- the call limits: minutes per call and calls at once.

The dialog lists what the save changes and says whether it needs a code. A different speech model
or provider, turning realtime on, or raising a limit needs the firewall's 6-digit code. If one save
mixes these with other changes, you get one code, and the firewall's summary lists every change.
Switching to classic, lower limits and wake words need no code.

Saving sets up the phone plugin on the agent again with the same number and routing. The number
shows **Setting up** until the agent reports the new settings active, about a minute and a half. Calls
in progress end when you save. If the agent is being updated, it finishes setup once the update is
done (no Retry needed), as after any agent update.

Older agents and firewalls cannot change the speech model in place. The number then shows separate
**Limits** and **Wake words** buttons and the line "Update this agent and its firewall to change the
voice here"; until both are updated, change the speech model by unassigning and assigning again.
Press **Update** on the agent and on the firewall, then refresh Phone.

## Call history

Choose **Call history** next to the assigned number on the Phone page, or **Calls** on the agent's page. It opens on the agent itself, in a new tab, through the same browser check as Meetings and Logs, with the agent's own header and sidebar ([Agent pages](agent-pages.md)). Only owners and admins can open it.

At the top, four numbers for the last seven days: how many calls, the talk time, the typical time to
the first answer (the median), and how often realtime voice was used when it was tried, with the
number of calls that fell back to classic.

Calls are grouped by day. Each row shows the direction, the other party's last four digits, the
time, how the call ran, the time to the first answer and the length. A first answer slower than
five seconds is shown in orange. Under the number is how the call ended (Ended normally, Caller hung
up, Agent hung up, and so on) or, when something went wrong, the reason in words.

How a call ran:

- **Realtime**: the realtime voice handled the whole call.
- **Classic**: the assignment uses classic speech.
- **Realtime → classic**: realtime was tried and the call went on in classic speech. The reason is
  shown in words: the stream never reached the agent, the agent refused it (for example because its
  clock is off), the voice plugin refused it or did not answer in time, the realtime voice service
  failed before it spoke, or the connection dropped during the call.

Open a call to see its length and how it ended, the first answer, the caller's turns, the voice
model (or Classic) with the model used for replies, and on an updated agent the voice time (the
seconds GPT-Live billed, or how long a GPT-Realtime voice was connected). A fallback shows as a
banner, and a reply that could not be given in time as a second one. The transcript reads as a chat:
the caller on the left, the agent on the right. **Technical details**, at the bottom, has the raw
codes: the call id, both numbers, the state and end reason, the fallback code and the error codes.

The history and transcripts stay on the agent. ControlClaw's servers never receive them. The agent keeps up to 1,000 call snapshots and drops the oldest. **Delete call** and **Delete all** remove calls and their transcripts from the agent permanently. A call in progress cannot be deleted. A full agent backup taken before a deletion can still contain those calls.

The agent's **Logs** page includes the phone plugin's lines and the agent's phone setup and stream messages. Phone numbers there show only their last four digits, and secrets are masked.

## Disconnect a Twilio account

On the Phone page, choose **Disconnect Twilio account** and confirm. No six-digit
code is needed because disconnecting removes access. The firewall unassigns the
agent, clears the voice routing it installed, and removes the saved Twilio token,
placeholder and webhook. SMS settings and routing you changed yourself stay as they are.

The account becomes available to another organization only after the firewall
confirms cleanup. Keep the firewall running. If cleanup fails, retry disconnecting;
the account stays reserved until it succeeds. An older firewall must be updated
to support this action.
