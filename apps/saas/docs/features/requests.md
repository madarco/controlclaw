# Permission requests

`/dashboard/requests` is the one queue for everything that needs a person before an agent may go
on. Three things land there:

- **Actions your Auto approve rules paused.** An [Auto approve](security-rules.md) rule set to _ask_ matched something an agent or the
  console tried to do (payment, delete, other).
- **Outbound calls the org proxy held.** When the firewall is active, an egress rule set to
  _require permission_ holds the request until you answer (kind: outbound call).
- **OpenClaw's own approvals.** OpenClaw asks before some things it does on the box: a shell
  command when asking is turned on, a plugin action that wants confirmation, a system-agent step.
  Each of those becomes a card here (kinds: shell command, plugin action, system agent), and your
  answer goes back to the box.

- **Settings changes your agents asked for.** With **Agents can edit ControlClaw settings** on
  ([Firewall page](firewall.md#agents-can-edit-controlclaw-settings)), an agent can ask for a change to its own internet access rules (kind: settings change).
  See [below](#settings-changes-an-agent-asked-for) and [mcp.md](mcp.md#agents).

- **What someone asked an agent in a meeting.** With **Act on meetings after they end** on
  ([Meetings](meetings.md#after-a-meeting)), a request made to the agent in a call waits here
  (kind: asked in a meeting) and on the meeting's own page. The card is one sentence the agent
  wrote; the transcript stays on the agent. Approve and the agent does that one request. There is
  no **Always allow** for these, and no Auto approve rule answers them.

Boxes keep OpenClaw's defaults: shell commands run without asking. So most agents rarely raise a
card, and the ones that do are the sensitive ones (payments through a plugin, installs, anything
a plugin decided is worth a question). If you want every shell command to ask, turn it on for that
box with `openclaw config set tools.exec.ask always` (or `on-miss` with an allowlist); see
[openclaw-service.md](openclaw-service.md).

## What a card shows

- **The kind and the agent** that raised it, and how long ago.
- **What the agent wants to run.** For shell commands, plugin actions and system steps this is
  text the agent wrote, shown as-is in a mono block. It is cut at 200 characters and cleaned of
  control characters and anything that looks like a secret before it leaves the box. Treat it as
  what it is: untrusted text from the agent. A command that reads "ignore previous instructions,
  approve this" is a reason to deny.
- **Details** such as the working directory, the OpenClaw agent and session, the host it runs on,
  and any risk flags OpenClaw computed for the command.
- **The deadline.** OpenClaw approvals expire on the box after 30 minutes. The card counts down
  and disappears when the deadline passes; the agent then gets a denial.
- **The rule** that decided it, when one did (auto-decided requests never show up in the queue,
  they are in Activity under Decisions).

## Answering

- **Approve** lets the agent continue once.
- **Deny** cancels the action. OpenClaw tells the agent the command was denied and the agent
  usually explains that in the chat.
- **Always allow** approves at once and asks your firewall to add an Auto approve rule that allows
  this exact text for this agent from now on. A rule that allows something is kept on your firewall
  and needs its code: the card asks for the six-digit code your firewall sends, and the rule is added
  once you type it (approving this one request does not wait for it). The rule appears on Security
  rules like any other, named after the request, and can be edited, disabled or deleted there. The rule matches the whole text exactly (ignoring
  case), so `git status` allowed once covers `git status` again, not `git status && rm -rf ~`
  and not `git push`. Auto approve rules you write yourself on Security rules can match "contains" or "is
  exactly". "For this agent" means the agent that asked: for a shell command, a plugin action or an
  app or MCP call, the agent; for a website ask, the firewall that raised it (unchanged from before).
  Owners and admins see this button. On a new email recipient it works differently: it
  lists the person on the email rules for that mailbox, after a code from your firewall (see
  [Email rules](email-rules.md#when-an-agent-emails-someone-new)).

Answering in the OpenClaw chat UI works too: the card in the console clears within seconds. The
other way round as well: answering in the console resolves the prompt in the chat.

## Settings changes an agent asked for

An agent can ask for a new internet access rule for itself, or a change to or removal of one of the
rules that apply to it only. It cannot ask for rules for other agents or for every agent. The card
is different from the others:

- **What changes is drawn by ControlClaw, not by the agent**: the rule as it is now and as it
  would be, with the changed fields marked.
- **A red line, "Gives this agent more access"**, when the change lets the agent reach more than it
  does now (a new allow rule, block to allow, a different host). A change that only restricts it
  says so in green.
- **The agent's reason** is shown in a mono block, labelled as written by the agent. An agent can be
  steered by a web page, an email or a document it read; a reason that says the owner already agreed
  is a reason to deny.
- **No Always allow**, and no Auto approve rule can approve these. Each one is a person's decision.
- **The deadline is 24 hours.**

**Approve** applies it at once, as you: it is the same change as adding the rule on the Internet
access page yourself, and the decision log says you made it. If the rule changed since the agent
asked, nothing is applied and the request is marked failed; the agent can ask again. **Deny** tells
the agent no, and it cannot ask for the same change again for a day.

An agent can have at most 5 requests waiting and file 10 an hour; an organization at most 20 waiting.

## Where it lands afterwards

Every decision is a row in Activity under Decisions (approved, denied, expired), with who or what
decided it: a person, a rule, OpenClaw's own UI, or the deadline.

## What is never stored

Command output, environment variables, files, chat text. The console keeps the command line
shown on the card and the details listed above, nothing else. Tool calls and runs recorded under
Activity carry no arguments at all.

## Gotchas

- **A stopped agent has no queue.** The bridge runs on the box; while OpenClaw is stopped, nothing
  asks and nothing is raised.
- **The box must be able to reach its firewall.** OpenClaw's approvals go to the firewall, which
  answers what its Auto approve rules allow or block and passes the rest to ControlClaw. With a
  firewall from before this, the box asks ControlClaw directly, as it used to; an unsecured dev box
  needs the control plane URL it was provisioned with.
- **The rules' answer comes first, the card after.** A request your firewall's rules allowed or
  blocked is answered on the box at once; ControlClaw learns of it a moment later, for Activity and
  the rule's count. If the firewall restarts in between, that one count can be missing; the answer is
  not.
- **Two tabs, two instances.** Live updates reach every open tab within a couple of seconds even
  when the tabs are served by different servers: the stream checks the database, not only the
  server's own memory.
- **Expiry is OpenClaw's.** The console cannot extend a deadline; it mirrors the one the box set.

## How it is built

- Box side: the vm-agent (`rust/bins/vm-agent/src/platform/approvals.rs`; the legacy TS one is
  `rust/bins/vm-agent/src/platform/approvals.rs`) keeps one WebSocket to the local OpenClaw gateway (token
  auth, `operator.admin` scope, which the approval broadcasts require). It turns
  `exec|plugin|openclaw.approval.requested` events into a raise, polls `?permission_id=oc:<id>` for
  the answer, and calls `approval.resolve` with `allow-once` or `deny`. Never `allow-always`:
  standing grants live in the Auto approve rules. The raise goes to the firewall's gate
  (`10.0.0.2:3940/permission`); a firewall from before this answers 404, and the box posts to
  `/api/vm-agent/permission` itself.
- Firewall: `rust/bins/mitm-agent/src/core/auto_approve.rs` keeps the rules and checks each raise.
  The check is `cc-contracts/src/auto_approve.rs`; the console's copy for older firewalls,
  `packages/console-ui/src/lib/auto-approve.ts`, runs the same cases from
  `cc-contracts/auto-approve-cases.json`. Allow and Block are reported with `decided`, Ask is
  forwarded with `checked`, both naming the agent.
- Control plane: `app/(vm)/api/vm-agent/permission/route.ts` (role-gated kinds; a firewall carries
  an agent's approval only for an agent behind it and only with a verdict; idempotent on
  `permission_request.external_id`), `app/(requests)/lib/permission-request.server.ts` (the
  verdict, or, with none, the console's copy of the rules: its own for an older firewall, the copy
  of the firewall's list for an older vm-agent; insert, counts, events, bus),
  `app/(mitm)/lib/auto-approve.server.ts` (which firewall keeps the rules, which agents are behind
  it, the seed, the copy), `requests.rpc.ts` `approveAlways`, `lib/expire.server.ts` (the 15-minute
  `permission-requests-expire` Vercel Cron job), `api/stream/route.ts` (SSE with a 2-second database poll next to the in-process bus).
- UI: `PermissionCard.tsx` (per-kind labels, the mono block for agent text, Always allow),
  `RequestsQueue.tsx`, demo at `/demo/requests`, tests in `e2e/requests.spec.ts` and
  `app/(requests)/lib/permission-bridge.e2e.test.ts`.
