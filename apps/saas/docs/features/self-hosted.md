# A self-hosted console

`SELF_HOSTED=true` turns the console into one an owner runs on their own machines, for one
organization. This page covers the settings, the first run, and what is off and why. The plan behind
it is [`docs/plans/oss-fleet-management.md`](../../../../docs/plans/oss-fleet-management.md).

With `SELF_HOSTED` unset the console is the cloud's, unchanged. `SELF_HOSTED=true` on a Vercel
production deployment is ignored (`isSelfHosted()` in `lib/runtime-env.ts`).

## Settings

| Variable | What it does |
| --- | --- |
| `SELF_HOSTED=true` | This page. |
| `SELF_HOSTED_DEV=true` | Also honour the developer switches, and say so on every page. Not for a real install. |
| `BETTER_AUTH_URL` | The console's own address, such as `https://console.example.com`. Sign-in, passkeys and the links in invitations use it. |
| `BETTER_AUTH_SECRET` | The key sessions are signed with. Long and random. |
| `DB_DRIVER=pglite`, `PGLITE_DIR` | The database in a folder, with no Postgres server. Or `POSTGRES_URL` for a Postgres. The console vacuums and backs up the folder every night; Settings → Organization shows the last backup ([`../pglite-backups.md`](../pglite-backups.md)). |
| `JOBS_RUNNER=local` | Background jobs and sweeps inside the console ([`background-jobs.md`](background-jobs.md)). |
| `SMTP_URL` | Email over SMTP, such as `smtp://user:password@mail.example.com:587`. `smtps://` for TLS from the start. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` | The same as separate settings, when there is no `SMTP_URL`. The port defaults to 587. Port 465 means TLS from the start. Any other port must upgrade with STARTTLS: a server that does not offer it is refused, so the password and the sign-in links never go out in clear text. `SMTP_SECURE=true` or `false` overrides the port's rule. |
| `SMTP_REQUIRE_TLS=false` | Allow SMTP without TLS. Only for a mail catcher on the same machine, such as mailpit in a test. |
| `RESEND_API_KEY` | Email through Resend instead, when there is no SMTP setting. |
| `MAIL_FROM` | The sender, such as `Acme Agents <agents@acme.com>`. Needed with SMTP or Resend, unless `SMTP_USER` is itself an address. Without it the console counts as having no email: links go to the log, the pages say so, and the start log says why. ControlClaw's own address would be refused by the owner's mail server. |
| `SUPPORT_EMAIL` | Where agents' bug reports go, and the address a suspended or banned person, or the owner of a box stopped by support, is told to write to (the first one, when there are several). Unset, those messages leave the sentence out: there is no default address. |

Creating agents needs more: the address boxes call back (`VM_CALLBACK_BASE_URL`), the email their
certificates are registered with (`ACME_EMAIL`), and the proxy box's address (`VM_PROXY_IP`). The
console makes its own inert SSH key and default firewall on first use.
See [`docs/plans/own-cloud-key.md`](../../../../docs/plans/own-cloud-key.md). Until they are set, the
New agent dialog names the first one missing and Create stays off.

**Agents in Docker** need no other setting: add this machine or a server over SSH on Private
cloud ([`private-cloud.md`](private-cloud.md)), and New agent offers it under Where it runs
([`docker-agents.md`](docker-agents.md)). On from release 1.57.0, which publishes the box image the
console pulls (`ghcr.io/madarco/controlclaw-box:<release>`). amd64 servers from 1.57.0; arm64 servers
(an Ampere server, a Mac with Docker Desktop) from the first release whose image has an arm64 build.
Update works on those agents from 1.57.0. `DOCKER_AGENTS_ENABLED=false` turns it off.

## In a container

`controlclaw console up` runs the console from its image (`ghcr.io/madarco/controlclaw-console:<version>`)
with these settings filled in: PGlite in a volume, `JOBS_RUNNER=local`, the Docker socket for **This
machine**, and `BETTER_AUTH_SECRET` and `SECRETS_ENCRYPTION_KEY` made on first start into the volume.
It prints the `/setup` link with the token. With no public address, boxes on this machine call it
back privately and their pages are at `<agent>.localhost`
([`docker-agents.md`](docker-agents.md#a-console-with-nothing-public)); agents on other servers need
a public https address (`--public-url`, or `--quick-tunnel` to try it). See
[`docs/standalone/quickstart-console.md`](../../../../docs/standalone/quickstart-console.md).

To open the console and its agents' pages from other devices, turn on **Remote access with
Tailscale** (Private cloud, Remote access): the console, its firewall and its agents join your tailnet at
`ts.net` names, and links for people use the console's `ts.net` address. The boxes' callback does not
change. See [`tailscale.md`](tailscale.md#remote-access-to-a-console-on-one-machine).

## The first run

1. Start the console on an empty database. While there is no account, it prints a line like this
   at every start:

   ```
   [setup] no account yet: open /setup on this console and enter this one-time setup token: 4fQ…
   ```

   Only the newest token works. A restart prints a new one. The token is kept in the console's
   memory only, never in the database or a file.
2. Open `/setup`. Any other page sends you there while there is no account: `/login`, `/onboarding`
   and every console page. `/setup#token=<token>` fills the token in.
3. Type the token, your name, email and password, and the organization's name. You become its owner
   and land on the console.
4. **In the console's container with the Docker socket** (`controlclaw console up`): the setup also
   adds **This machine** as a Docker server, sets its Agents' pages to **Only this machine** when the
   console has no public address, and starts its check. You land on **Your console is ready**
   (`/dashboard/welcome`), which shows the check, says what nothing public means for the agents'
   pages (`controlclaw console trust-ca`), and opens New agent with This machine picked. Creating
   goes to the agent's page, where its first boot shows. **Skip for now** goes to the console. None
   of this can fail the setup: a problem shows on that page and on Private cloud, in the same
   words. Anywhere else (no container, no socket, Docker agents off) the first run ends on the
   console as before.

After that `/setup` sends everyone to sign in, and nothing creates a second first account: the setup
checks that the database has no user, one setup at a time. If the organization cannot be made, the
new account is removed again, so the setup can be run again rather than leaving an account that can
never sign in.

The token is what stops a stranger from claiming a console that is reachable from the internet before
its owner does. Anyone who can read the console's log can set it up, the same as anyone with root on
the machine.

## The address `/`

A self-hosted console, and any build without the website (the open edition), has no home page. `/`
sends a signed-in person to the console (`/dashboard`) and anyone else to `/login`, which sends a
console with no account yet to `/setup`. The cloud keeps its home page at `/`. The redirect is in
`proxy.ts` and `lib/console-root.ts`. Every page, the docs included, uses the console's favicon (the
outlined shield, `lib/favicons.ts`).

## Confirmation codes and the recovery key

- **No codes for the console's own Docker boxes.** A firewall that is a container on this console's
  Docker asks for no confirmation code: the console holds that Docker's socket, so it is root there
  already. A change applies at once, the code dialog says "No code needed", and Activity says why.
  The firewall decides this from its own image, never from the console
  ([`security-design.md`](../../../../docs/security-design.md#docker-boxes-of-a-self-hosted-console-no-confirmation-codes)).
  Agents and firewalls on Hetzner keep their codes. A firewall from before this release still sends
  codes to people: update it.
- **The recovery key only when something is encrypted with it.** A Docker box has no encrypted disk,
  so a console with only Docker agents and no encrypted backups never asks for it. Turning backups on
  (Settings, Backups) makes the key and shows it once. An agent on Hetzner asks for it before it is
  created.

## People

- **Sign-up is closed.** An account is created only by the setup, or for an address with a pending
  invitation. That holds for every way in: a password, an email link and Google or GitHub. Others
  read "Sign-up is closed on this console. Ask an owner or admin to invite you."
- **Invitations work as in the cloud.** Owners and admins invite from Settings → Members, with the
  same roles. The invitation page lets a new person create their account with a name and a
  password. The account joins the organization at once. It gets no organization of its own, as it
  would in the cloud.
- **The invitation link is the key**, as in the cloud ([`organizations.md`](organizations.md#accepting)).
  The link ends in `#key=…`, an HMAC of the invitation's id and address with `BETTER_AUTH_SECRET`.
  A password sign-up for an invited address must carry it, and so must accepting. It is not stored,
  and no page, API answer, event or search shows it. The id is not enough; neither is the address. A
  resent invitation gets a new id, so the old link's key stops working with it. The invitation page
  without the key asks for the link exactly as it came. **Email me the link again** writes it to the
  log when there is no email, and the page says to ask the person who invited you.
- **An email link or Google or GitHub for an invited address** needs no key: the link goes to that
  address (or to the log), and the provider must say the address is confirmed. Only the setup and a
  keyed password sign-up are marked confirmed by the console.
- **No account lookup.** An email link asked for an address with no account and no invitation
  answers as a sent link does, and sends nothing. A password sign-up without an invitation says
  sign-up is closed, whatever the address.
- **Agents' sign-up requests** (`/api/signup-requests`, the sign-up MCP server, the sign-up form's
  emailed link) are refused: there is no sign-up for them to start.
- **Accounts start with their email confirmed.** The invitation reached that address, or the owner
  handed its link over. The setup's owner typed theirs next to a token only the log shows. So no
  verification email is sent, and with no email set up nobody is left waiting for one.
- **Sign-in** works as in the cloud: password, email link, passkey, two-factor. Google and GitHub
  work when the owner sets their own OAuth apps (`GOOGLE_CLIENT_ID` and the rest, see
  [`docs/ops/social-login.md`](../../../../docs/ops/social-login.md)).

## One process

Run one console process per database. The setup token and the setup's lock live in the process's
memory, so a token printed by one process does not work on another, and two processes could each let
a setup through at the same moment. PGlite refuses a second process on its folder anyway. With
Postgres, run one console container.

## One organization

The organization switcher shows the organization's name and your role. It has no list and no
"Create organization". The console's `organizations.create` and better-auth's own
`/organization/create` refuse. Members, roles and invitations are as in the cloud.

## Email

The console sends through SMTP when `SMTP_URL` or `SMTP_HOST` is set, else through Resend when
`RESEND_API_KEY` is set. With neither, nothing is sent and the console still works:

- An invitation's link is written to the log (`[invitation] link for <address>: <link>`). The
  Members page says so, and the owner sends the link themselves.
- A sign-in link is written to the log. The sign-in page says no email was sent.
- A password reset link ("Forgot password?") is written to the log (`Password reset link <link>`).
  The page says the link is in the console's log, and to ask whoever runs the console for it.
- Password sign-in needs no email at all.

Other emails (two-factor and password changes, problem digests, backups) are not sent, and the log
says so.

## What is off, and why

| Off | Why |
| --- | --- |
| Plans, the trial, coupons, payment | Nothing to sell. The no-billing side of the seam: one plan, no limits ([`oss-fleet-seam.md`](../../../../docs/plans/oss-fleet-seam.md)). |
| The sign-up wizard | The setup replaces it. `/onboarding` sends people on. |
| The bot checks (BotID, Turnstile, the emailed link) | Sign-up is closed to all but invited addresses, so there is nobody to check. |
| A second organization | One organization per console. |
| Included AI, top-ups, the Overview's AI usage card | Included AI is ControlClaw's own AI credit. Agents use the owner's own model keys (Settings → AI models). |
| The console tour | It walks a new owner through an agent that onboarding is building. After the setup there is none. |

Included AI is off at its two gates: `gatewayKeysConfigured()` is false and `planAiTokens()` is null,
even with AI Gateway settings in the env. So no key is made, no sweep or email runs for it, and every
card that shows it is hidden. The AI usage page still shows what the agents used on the owner's keys.

## Not covered yet

- **The brain** runs on included AI, so it has no model to use on a self-hosted console.
- **The cloud key.** Creating boxes still reads the Hetzner token from the env. Setting it from the
  console is separate work.
- **The cloud keeps `/setup` as a 404.** It exists only on a self-hosted console.

## Code

- `lib/self-hosted/`: the setup token, the first run, the sign-up gate and the words.
- `lib/auth.ts`: `ensureOrganizationForUser` joins the invitation's organization instead of making one,
  and the gate is a better-auth plugin plus `user.create.before`.
- `lib/email.ts`: SMTP, Resend, or the log.
- `lib/self-hosted-context.tsx`: tells client components (the switcher, the sign-in page, the
  invitation page) that the console is self-hosted. `SELF_HOSTED` is read at run time, never built in.
- Tests: `lib/self-hosted/self-hosted.test.ts` (unit, runs in the open build too) and
  `lib/self-hosted/first-run.e2e.test.ts` (the first run on a fresh, empty PGlite folder).

## Standalone parity

None. This is the self-hosted console only. `cc-local` and the firewall's panel have their own first
run ([`docs/standalone/panel.md`](../../../../docs/standalone/panel.md)).
