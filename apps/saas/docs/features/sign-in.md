# Signing in

How people get into the console: the sign-in page, Google and GitHub, email links, passwords
(forgot, reset, change, set), passkeys and the second step, and what happens the first time
somebody proves an address nobody had confirmed. Two-factor itself is in [`two-factor.md`](two-factor.md). Creating an account, the check that a person
is doing it, and agents asking for one, are in [`sign-up.md`](sign-up.md). Switching
Google or GitHub on, and their redirect URIs, is in
[`docs/ops/social-login.md`](../../../../docs/ops/social-login.md).

## The pages

They share one look with onboarding (`app/(auth)/components/AuthShell.tsx`): the rail on the left
with the brand, and the form on the right. On a phone the rail is hidden and the brand sits in the
top bar. They follow the console's light or dark setting.

| Page | What it is for |
| ---- | -------------- |
| `/login` | Sign in to an existing account. |
| `/onboarding` | Create an account (step 1), then set up the first agent. `/signin` and `/register` lead here. |
| `/login/two-factor` | The second step, for accounts with two-factor on. |
| `/login/forgot-password` | "Forgot password?": asks for the address and emails a reset link. |
| `/login/reset-password` | Where the reset link lands: the new password, twice. |
| `/login/confirm-address` | Where an email link to an unconfirmed account lands first (see below). |
| `/invite/<id>` | An invitation; sends the visitor to `/login` and back. |
| `/onboarding/request/<id>` | A sign-up an agent asked for, or the emailed link that finishes a flagged sign-up ([`sign-up.md`](sign-up.md)). |
| `/oauth/consent`, `/oauth/organization` | Connecting an MCP client ([`mcp.md`](mcp.md)). Signing in for it happens on `/login`. |

## What `/login` offers

From top to bottom:

1. **Continue with Google / Continue with GitHub**, only for the providers that are switched on.
2. **Email me a link** (the default) or **Use a password**, one email field for both. The link signs
   in an existing account, or creates one for a new address.
3. **Sign in with a passkey**, which needs no email at all.

`?returnUrl=` (a same-origin path) is where to go after signing in, `?email=` fills the address, and
`?from=invitation` changes the heading for someone who was invited. Without `returnUrl` the console
opens.

## Google and GitHub

- **A new email** gets a new account and its own organization, exactly like an email sign-up, and
  goes to onboarding. Invitations still work: from an invitation, the person comes back to it.
- **An email that already has an account** signs in to that account, and Google or GitHub is added
  to it. From then on either way works.
- The provider must say the email is verified. Google always does for Gmail and Workspace; on
  GitHub, the address has to be verified in GitHub's email settings. Otherwise the page says so and
  nothing is created.
- If the account here has an email that was never confirmed (someone signed up with a password and
  never opened the confirmation email), it is not joined. The page asks them to sign in with an
  email link once; that confirms the address (and removes what a stranger may have added, see
  below), and Google or GitHub works after that.
- The account's name stays as it is; the provider's name is used only for a new account.

## Two-factor

Two-factor applies to Google and GitHub too. After the provider sends the person back, an account
with two-factor on gets no session: it is sent to `/login/two-factor`, and the session starts only
after the code (or a passkey). better-auth's own two-factor plugin only guards password sign-in;
the extra hook in `lib/auth.two-factor.ts` covers the provider callback (`/callback/:id`), magic
links and email confirmation. The page to return to after the code is kept in the browser, because
the provider's callback does not carry it.

Two exceptions. The first proof of an address nobody had confirmed is not asked for the code: the
two-factor is removed with the account's other ways in (see below). And an email link that signs in
to an account made for an invitation is not asked for the code. Such an account was created after an invitation to its address, has never accepted one
and is under 30 days old, so its two-factor may be a squatter's, and the inbox is the person the
invitation was for ([`organizations.md`](organizations.md#accepting),
`lib/auth.made-for-invitation.ts`). Every other account is challenged.

## Passwords

- **Forgot password?** On `/login` under the password field. `/login/forgot-password` emails a link
  to set a new one (better-auth's reset, `lib/auth.password.ts`). The page says the same whether the
  address has an account or not, and the email goes after the response, so its timing does not say
  either (each request for an address with an account still stores a link, which takes one write).
  At most one email a minute per account, counted by emails sent, so somebody who keeps asking cannot
  stop them: the inbox always holds a link from the last minute or two. Ten requests an hour per
  network, counted by better-auth in each server instance's memory, so it slows one client down and
  no more. WebMCP: `auth_request_password_reset`.
- **A browser whose session just ended** (a reset or a password change on another device) can still
  ask for a reset and use the link: those paths accept an ended session's cookie, like the sign-in
  ones (`lib/auth.live-session.ts`).
- **The link** works once, for an hour, and lands on `/login/reset-password`. Saving the new
  password ends every session of the account, sends a "Your password was reset" email, and records
  `iam.password.changed`. Two-factor and passkeys stay: the next password sign-in still asks for the
  code. A reset proves the address, so for an account that was never confirmed it confirms it, and
  first removes everything a stranger may have added (see below; the page lists it before saving).
- **Settings, Security** has a Password section. **Change password** asks for the current one, signs
  out the other devices and keeps this one. **Set a password** is for an account with none (it
  signed up with a link, Google or GitHub). With two-factor on, both ask for a current code, like
  the other changes on that page. Both send an email and record `iam.password.changed`. Ten wrong
  current passwords lock changing it for 15 minutes. better-auth's `/change-password` is refused to
  the browser, so the code is always checked (`(iam)/lib/password.rpc.ts`).
- **Self-hosted with no email:** the reset link is written to the console's log, and the page says
  so ([`self-hosted.md`](self-hosted.md#email)).
- **No MCP tool** changes or sets a password: a password should not pass through an AI client or an
  agent. The reset is an email flow a person finishes.

## An address somebody else signed up with

Sign-up does not confirm the address. So anybody can sign up with a password for another person's
address, and add a passkey, two-factor, API keys and connected apps (MCP).

The first time somebody proves the address of such an account, every other way into it goes
(`lib/auth.unconfirmed-account.ts`): the password and linked Google or GitHub sign-ins, passkeys,
two-factor and its backup codes and trusted devices, API keys, MCP tokens and consents and the apps
the account registered, every session, and the invitations the account sent that are still pending.
It runs when the person presses Continue (or saves the new password), and again in the request that
signs them in: once before better-auth runs, so it starts clean (a two-factor turned on in between
would otherwise ask the owner for a code they do not have), and once after, keeping only their new
session (a reset keeps the new password). After the first run nothing new can start without the
inbox. If the last run fails, the owner is still in, and an operator event
(`admin.unconfirmed_account_sweep_failed`) says so.

A request that passed its check just before a removal, or a password reset, and writes just after
it takes itself back (`lib/auth.in-flight.ts`). A password sign-in reads the password row again
after making its session; if it is gone or changed, the session is deleted and the answer is 401.
Registering a passkey, making an API key and turning on two-factor check after the write that the
caller's session still exists and that no removal or reset ran meanwhile; otherwise the write is
undone. A sign-in with a passkey, by finishing the second factor, or with Google or GitHub is
refused when the account's ways in were removed or reset after the request started. Each of these writes waits on the account's row while the removal holds it, so either the
removal sees the write or the write sees the removal. The same covers any reset: a sign-in with the
old password that lands after "every device was signed out" is refused, also on an account with
two-factor on (the check runs before the two-factor plugin turns the sign-in into a challenge). A
reset ends every session and every second-factor challenge in one transaction that holds the
account's row. Undoing two-factor takes back only what that request turned on: a code checked for an
account that already had two-factor keeps it. A refused second-factor sign-in also loses the device
it asked to trust. The times compared are the database's, not a server's. That proof
is not asked for the second factor. Then the address counts as confirmed, and this never happens
again for the account. The proofs:

- **An email link, or the "Verify your email" link**, opened in a browser not signed in to the
  account. It first shows `/login/confirm-address`, which lists what goes and what stays, and offers
  to sign in with the password instead. Nothing is removed until the person presses **Continue and
  sign in**. A mail scanner that opens the link changes nothing and confirms nothing.
- **The same links in the browser signed in to that account** only confirm the address. Whoever is
  signed in there also holds the inbox.
- **A password reset** removes them as it saves the new password. The reset page lists them first.
- Google and GitHub are not a proof here: they are refused for an unconfirmed account (see above).

What stays: the account's organizations, agents, billing and data. The page names each organization
with other people in it, and says how many agents, model keys, channels, SSH keys and connected apps
the organizations hold, whenever they hold any, asking the person to check or delete them before
using them: a stranger may have invited somebody, created an agent, paid with their own card, or
connected their own model key or Telegram bot. An agent's own pages keep their own sign-in cookie
for 12 hours on the agent (`rust/bins/vm-agent/src/boxside/session.rs`), apart from the console's
session, so a stranger who had an agent's pages open keeps them up to 12 hours after the removal.
Agents are not stopped. None of that is undone, because the person may have set it up themselves, and
removing a member or an agent can break an organization others use. An `iam.sign_ins_removed` row
goes on the Activity of each organization, and an operator event
(`admin.unconfirmed_account_claimed`) for each one with other members or cancelled invitations.

Everything takes effect at once: the console and every better-auth endpoint read the session row,
so a cached cookie or a second tab is dead; the MCP server reads the consent on every call; an API
key is checked against its row.

A person who signed up with a password, never confirmed the address, and later signs in with an
email link from another browser sees their own password on the list. They can sign in with the
password instead and keep it, or continue and set it again in Settings, Security.

**The inbox wins: the owner's decision (2026-12-03).** On an account whose address was never
confirmed, whoever proves the mailbox removes its two-factor and passkeys, as above. What it costs:
on such an account, two-factor does not protect against a stolen mailbox. Somebody who can read
the inbox can open an email link, press Continue and be in, with the two-factor gone. A confirmed
account is not affected: an email link to it still asks for the code. A real person who signed up
with a password gets out of that state by confirming the address in the browser they are signed
in to (the notice below), which removes nothing.

**Confirming while signed in.** A signed-in account whose address was never confirmed sees a notice
in the console's banner row (when no other banner is showing) and on Settings, Security: "Email me
the link" sends the confirmation link, to be opened in that same browser. There it confirms the
address and removes nothing.

**The two pages carry the link's token in their address.** Each drops it from the address bar once
loaded, and keeps it out of the referrer, the support chat, and Vercel Analytics and Speed Insights
(`lib/token-pages.ts`). Google's tags load on the home page only.

**An operator's "Mark email verified"** in the admin panel removes nothing, and the dialog says so.
For an account somebody else may have made, the address's owner signs in with an email link
instead.

## Errors

A failed Google or GitHub sign-in comes back to the page it started from with `?error=` and
`?provider=`, and the page shows one sentence (`lib/social-providers.shared.ts`):

| Code | Shown when |
| ---- | ---------- |
| `access_denied` | The person cancelled at Google or GitHub. |
| `account_not_linked` | An account with this email exists but its email is not confirmed. |
| `unable_to_get_user_info` | The provider gave no verified email. |
| `account_already_linked_to_different_user` | That Google or GitHub account is on another account here. |
| anything else | "Couldn’t sign you in with …" |

## For agents

The WebMCP tool `auth_sign_in_with_provider` opens the Google or GitHub page on the sign-in pages;
the person finishes there. It fails when that provider is off.
