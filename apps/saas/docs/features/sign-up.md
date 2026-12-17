# Signing up

How a new account is made, by a person or with an agent's help, and what is checked. Signing in to an
existing account is in [`sign-in.md`](sign-in.md).

Every step of a sign-up (the page, the bot check's verdict, the email link, the account, the payment,
the first agent) is recorded for the system admin's funnel: [`signup-funnel.md`](signup-funnel.md).

## Why there is a check

Prod got scripted sign-ups: in 30 hours, 10 of 20 came from `curl` or a headless browser, five of them
in 14 minutes from one actor. The owner's rules:

- No email verification before Checkout, and no visible CAPTCHA for normal people.
- An agent may start a sign-up for a person; the person finishes it in a browser with one click.
- A script alone cannot create an account.

## What is checked

Every call that can create an account goes through one check (`lib/auth.human-check.ts`, rules in
`app/(auth)/lib/human-check.ts`):

| Call | Checked |
| ---- | ------- |
| `/sign-up/email` (the onboarding form, the request page below) | Always |
| `/sign-in/magic-link` | Only for an address with no account: opening that link creates one |
| Google and GitHub | No. The provider's own sign-in needs a person in a browser |
| Our own server code (`auth.api.*`, no HTTP request) | No |

The check:

1. **Vercel BotID** looks at the request. The page's BotID script (loaded from
   `instrumentation-client.ts`) attaches its proof to the sign-up and sign-in calls. A person in a
   normal browser passes and sees nothing.
2. If BotID flags the browser (a headless browser, `curl`, or BotID failing), the call is refused
   with `HUMAN_CHECK_REQUIRED` and the page shows **Confirm you're human**:
   - **With Turnstile keys**: Cloudflare's Turnstile widget. Usually one tick. The page sends the
     call again with the token; the server checks it with Cloudflare's `siteverify`.
   - **Without Turnstile keys**: the page offers to email a
     link. The link carries a secret that only went to that inbox, and it finishes the sign-up
     without Turnstile. A script without the inbox gets nothing. A magic link to a new address is
     the same kind of proof (it creates the account only when opened from the inbox), so it is sent.
3. Off Vercel (a self-hosted `next start`), BotID cannot run. There, Turnstile is asked for every
   sign-up if it has keys, and nothing changes if it has none.

A refused call creates nothing and does not use up a sign-up link. Neither does a sign-up that
better-auth itself refuses (a short password): the link works again. A request for an address that
already has an account is refused before it is used, with "Sign in instead".

### Rate limits

- better-auth's limiter stays (on in production): 3 calls per 10 seconds on sign-up and sign-in
  paths, and now 10 email sign-up calls per hour per IP (the confirm step's refusals count too). It
  counts per server instance, so on Vercel it only slows one network down; the check above is what
  stops scripts.
- Sign-up requests (below): 5 per network per hour, 20 per day, and 3 per address per day, counted
  in the database.

## People

- **The usual case**: `/onboarding`, Create account. Nothing is shown.
- **A flagged browser**: Confirm you're human under the form, then the account is created and the
  wizard goes on. Without Turnstile keys: "Email the link to …", then the request page below.
- **Email link sign-in** (`/login`, Email me a sign-in link) for a new address: the Turnstile step
  above the button. Without Turnstile keys the link is sent, since opening it proves the inbox.
- **Invitations** go through `/login` and work the same way.
- **Connecting an MCP client** with no account: the client opens `/oauth/login`, which sends the
  person to `/login`. An email link to a new address creates the account and lands straight on the
  consent page (`/oauth/consent`), skipping onboarding; the account's organization still has an
  unfinished onboarding, which the console opens next time. "Create an account" on `/login` goes to
  `/onboarding` and loses the connection; the person connects again afterwards.

## Agents

An agent can ask for an account for a person. It never creates one and never sees a password.

1. The agent calls `POST /api/signup-requests` with `{ email, name, requestedBy? }`, or the
   `signup_request` tool on the MCP server at `/api/mcp/signup` (no account, no OAuth).
2. ControlClaw stores a request (one hour, single use), emails the person a link, and answers with
   the request's id, a link to the same page, and what to do next. The answer is the same whether or
   not the address has an account; in that case the email says "sign in instead".
3. The person opens the link: `/onboarding/request/<id>`. It says an agent asked, the name the agent
   gave itself (in quotes, as untrusted text) and when. They choose a password, or Google or GitHub,
   and press **Create my account**. The same check as above applies.
4. The agent polls `GET /api/signup-requests/<id>` (or `signup_request_status`) until it says
   `completed`, then connects to `/api/mcp` with the normal OAuth flow. The person approves it in the
   browser they are already signed in to.

The emailed link is the agent's link plus `?k=<secret>`. Only the emailed one stands in for Turnstile
when there are no keys; the agent's link alone does not, since the agent knows it.

The public guide for agents is `/docs/sign-up-for-agents` (`content/docs/sign-up-for-agents.mdx`).

### Why not device authorization (RFC 8628)

better-auth's device authorization plugin lets a device get a session after a person approves it on
another device. It assumes the person already has an account and gives out a better-auth session, not
the MCP server's OAuth tokens (which carry the organization and are tied to a consent). The request
here makes the account and then hands over to the OAuth flow MCP clients already use.

## WebMCP

| Tool | What it does now |
| ---- | ---------------- |
| `auth_sign_up` | Fills the name and email on `/onboarding` and answers "waiting for the person to choose a password and press Create account". It no longer takes a password or creates the account. |
| `auth_send_magic_link` | Unchanged for an existing account. For a new address on a flagged browser, it answers that the person has to press the button on the page. |
| `auth_sign_in`, `auth_sign_in_with_provider`, `auth_sign_out` | Unchanged: signing in creates nothing. Google and GitHub need the person at the provider anyway. |
| Onboarding tools | Unchanged: they run after the account exists. |

## MCP parity

- **Public MCP**: `signup_request` and `signup_request_status` on `/api/mcp/signup`, a separate server
  with no sign-in. They cannot sit on `/api/mcp`: a client that gets anything but a 401 there never
  starts OAuth.
- **Agents' MCP**: nothing. An agent of an organization is already inside one; a person who needs an
  account of their own is invited (`members_invite`, a request a person approves).

## Standalone

cc-local and the standalone panel have no public sign-up: the panel's admin is made with its setup
token on first run. Nothing here applies to them. If the panel ever gets self-service accounts, it
would need its own check, since BotID only runs on Vercel.

## Setup for the owner

### BotID

- Nothing to set: `withBotId` in `next.config.ts` adds BotID's paths, and BotID's basic check runs on
  every Vercel plan at no charge.
- **Deep Analysis** is a switch in the Vercel dashboard (project → Firewall → Configure → Vercel BotID
  Deep Analysis). It is billed per call to the check on Pro and Enterprise. The code does not ask for
  it, so turning it on in the dashboard is the whole change.
- `proxy.ts` leaves BotID's path (`/149e9513-…/`) alone, or a signed-out visitor's challenge script
  would be redirected to `/login`.

### Turnstile

1. Cloudflare dashboard → Turnstile → **Add widget**. Name "ControlClaw sign-up", hostname
   `controlclaw.com`, widget mode **Managed**. Pre-clearance: no.
2. Copy the site key and the secret key into the Vercel project, **Production** only:

   ```bash
   cd apps/saas
   vercel env add TURNSTILE_SITE_KEY production
   vercel env add TURNSTILE_SECRET_KEY production
   vercel --prod   # or redeploy the latest production deployment
   ```

3. Previews and local dev need nothing: Cloudflare's test keys (`1x00000000000000000000AA`, which
   passes without a click) are used there. `TURNSTILE_SITE_KEY=off` tries the no-keys path.

Until the keys are there, a flagged person finishes from an emailed link (above).

## Trying it

- Locally, BotID always says "human". `HUMAN_CHECK_DEV_VERDICT=bot` in `.env` makes it flag every
  sign-up. Cloudflare's `3x00000000000000000000FF` site key (with the `1x…AA` secret) makes the widget
  ask for a click instead of passing at once.
- `/demo/sign-up-check` shows every state of the step and the request page.
- Tests: `app/(auth)/lib/human-check.test.ts` (the rules) and `human-check.e2e.test.ts` (the real
  handler, BotID forced to "bot", Cloudflare faked).
- CI's e2e build (`isE2eBuild`) skips the check: its specs sign up with `page.request`. The flag never
  holds on a Vercel production deployment or an app URL other than localhost.
