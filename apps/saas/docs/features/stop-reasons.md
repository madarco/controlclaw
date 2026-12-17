# Why an agent is stopped

A stopped agent or firewall says why: who stopped it, or that nobody did. The words are on the agent
card and in the Agents list, in the header and on the Home tab of the agent's page, in the health
check on its Doctor tab, on the Firewall page, and in the admin panel.

| What happened | What it says | What it offers |
| --- | --- | --- |
| A person pressed Power off or Stop (also over MCP) | Stopped by Jordan, 14 Nov. Their note, if they wrote one, is on the card and on the Home tab | Start |
| The agent stopped itself over its own MCP | Stopped itself, 14 Nov | Start |
| ControlClaw support stopped it from the admin panel | Stopped by ControlClaw, 14 Nov | The support address. The admin's note stays in the admin audit |
| The plan ended | Stopped: the plan ended | Billing |
| The organization is suspended or banned | Stopped: organization suspended (or banned) | The support address |
| ControlClaw took a snapshot with the server off | Stopped for a snapshot | Nothing: it starts again by itself |
| Run OpenClaw doctor is running | Running OpenClaw doctor | Nothing: it starts again by itself |
| The emergency stop | Stopped by kill switch (unchanged; from the kill switch's own state) | The Kill switch panel |
| Nobody here stopped it | Stopped unexpectedly | An agent: Open Doctor. The firewall: Power on, Hard reboot and its Logs |

An agent stopped before this existed has no reason recorded and reads "Stopped", as before.

Power off has a **Note (optional)** field. Stop (OpenClaw only) has no dialog and takes no note in
the console; over MCP, `agents_stop` and `agents_pause` take `note`.

## Stopped unexpectedly

The console finds two kinds.

**The server is off and nobody stopped it.** Every stop the console makes writes its reason before
it asks Hetzner to power off, so a server that Hetzner has as off with no reason was stopped
elsewhere. The console looks only when a box has gone quiet:

- the Problems sweep (every five minutes), for an agent its firewall can no longer reach, and for a
  firewall that stopped checking in;
- the agent's page, which reads Hetzner while the box is listed as running;
- the Firewall page, which reads Hetzner while the firewall does not report.

A row that changed in the last three minutes is left alone (a stop may be on its way). Hetzner's
own record of power actions then says which of the two it was:

- **powered off at Hetzner**: the last power action is a power-off or a shutdown, made with the
  project's token or in the Hetzner console, and not by ControlClaw;
- **shut down by itself**: no such action. Someone ran `poweroff` on the box, or it halted.

A crash that leaves the server on is not seen this way: Hetzner still has it as running. That one
shows as "unreachable" (the firewall cannot reach it) and, while the server answers, as OpenClaw
down. When the box is heard from again (its firewall reaches it, or the firewall checks in), it is
set back to running and the reason goes: it was started outside the console.

**OpenClaw is down on a running server.** The agent's minute sample already says whether OpenClaw is
running, crashing, failed or stopped. Crashing and failed were problems before. Stopped is a problem
now too, when nobody stopped it on purpose: no reason from the console, no emergency stop, no doctor
run. The agent's own watchdog starts an OpenClaw that has been stopped for five minutes and not by
the console, and the problem waits five minutes too, so a plain stop from a shell on the box is
mended before it is reported (seen on a dev pair: stopped at 12:45:38, started by the watchdog at
12:51:08, no problem). What is reported is an OpenClaw that will not run: a config it refuses, a
crash loop. When a model change stops OpenClaw to save a sign-in, the stop counts as on purpose for
10 minutes, not an hour. If OpenClaw is ever left stopped after such a change, the watchdog starts
it within about 10 minutes ([T-famfix](../../../../docs/ops/t-famfix-model-sign-in-and-reconnect.md)). When an Update ended in the six hours before (a confirmed one, or
new software the agent reported), the problem says "since the last update".

What it cannot tell apart: a crash from a hang (both are "unreachable"), and a power-off by a person
in the Hetzner console from one by another script with the project's token (both are "at Hetzner").

## Problems and the daily email

- **The agent's server stopped unexpectedly** (`stopped_unexpectedly`, error, opens at once): for an
  agent it opens Doctor, for the firewall the Firewall page. It closes when the box is started or
  heard from again. It is in the daily email.
- **OpenClaw down** (`openclaw_down`) gains two wordings: "OpenClaw stopped, and nobody stopped it
  from ControlClaw" and "OpenClaw hasn't run properly since the last update". Both open Doctor.

Deliberate stops are never problems.

## Doctor or not

An agent that stopped unexpectedly, or is broken after an Update, offers its Doctor tab: the card's
Fix, the Home tab's Open Doctor and the problem's link. The Doctor tab's health check has Start for
a server that is off, and Run OpenClaw doctor and Doctor for an OpenClaw that will not run.

Doctor runs **on the firewall**. When the firewall itself is stopped, Doctor cannot run: the Firewall
page offers Start, Hard reboot and the firewall's Logs instead, and the firewall's problem opens the
Firewall page.

## How it is built

- `vm.stop_reason` (jsonb, migration `0143_vm-stop-reason`): `{ kind, layer, at, by?, note?, how? }`.
  `layer` is `server` (powered off) or `openclaw` (only OpenClaw, the server runs). One column read
  by every surface, rather than joining the events, `org_billing`, `organization_suspension` and the
  admin audit on every card.
- Written by `runPauseVm` (`pause.server.ts`; person, agent or admin), `vm.stopVm`, the billing stop
  (`billing-expiry.server.ts`; plan ended, suspended, banned), the snapshot stop and Run OpenClaw
  doctor. Cleared by Start, Resume, Restart, the billing restart, the snapshot's restart, a minute
  sample that has OpenClaw running (an OpenClaw reason only), and a box heard from again.
- `stop-reason.ts`: the words, pure. `stop-reason.server.ts`: the writers, `noticeServerOff` and
  `noticeServerBack`. `hetzner.ts`'s `lastPowerActionIsOff` reads the server's actions.
- The event `vm.stopped_unexpectedly` records each finding.

## Gotchas

- **A person who stops a box at Hetzner** (not in the console) gets "Stopped unexpectedly". That is
  the point: the console did not stop it.
- **"Since the last update"** reads a confirmed Update, or new software the agent reported. An
  agent's first report within an hour of its row being made is not counted (its software is as new
  as the box); a box rebuilt into an old row (a ready-pool fallback, a rebuild) counts its first
  report as an update, and an OpenClaw update reported in the first hour is missed.
- **Power on of the firewall** sets it running at once; until it checks in (a minute or two) the
  sweep may watch "firewall down", which opens only after five minutes, so nothing is shown.
- **A box stopped while the console was down**, or a power-off the console did not wait for, is found
  only once the box goes quiet and the sweep runs: up to about ten minutes.
- **The Problems sweep runs on Vercel Cron**, so locally run `pnpm cron run problems-sweep`.
- **A firewall whose server is off** reads as stopped on the Overview's firewall notice ("Firewall is
  stopped") and on the Firewall page's hero, which says why. Power on there sets it running again.
  The sidebar still reads it as "starting", as before.
- **Activity** shows each finding ("…'s server was powered off at Hetzner") and each OpenClaw doctor
  run.
