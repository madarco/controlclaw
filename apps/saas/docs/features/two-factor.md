# Two-step sign-in

A password can be guessed, and an inbox can be read. Two-step sign-in adds something the person
signing in has to *hold* — a phone running an authenticator app, or a device with a fingerprint
reader — so knowing the password, or getting into the email, is no longer enough on its own.

It is off for everyone until somebody turns it on. An owner can then require it of everyone in the
organization.

**Settings → Security** (`/settings/security`), or the avatar menu → Security.

## Turning it on

1. **Set up authenticator app.** Any app that does six-digit codes works — 1Password, Bitwarden,
   Google Authenticator, Apple Passwords, Aegis.
2. Scan the QR code. If the authenticator lives on the same device you are reading this on, there is
   nothing to point a camera at, so the key is printed underneath to copy instead.
3. **Type the code the app shows.** This step is not a formality: two-step sign-in is not switched on
   until a code checks out. A key copied wrong, or a phone whose clock has drifted, fails here rather
   than after you have signed out and can no longer get back in.
4. **Save the backup codes.** See below.

From then on, signing in asks for your email or password as usual, and then for a code.

## Backup codes

Ten one-time codes, shown once, when you turn two-step sign-in on. Each works exactly once, and only
in place of a code from the app.

They are shown once because they are stored the way a password is — scrambled, not readable — so
nobody can print them again afterwards, us included. That is what the "I have saved these codes" tick
box is for: it is the last moment the codes exist in a form anyone can read.

Keep them somewhere you can reach **without your phone**. A screenshot in the phone's photo roll is
no use the day the phone is gone.

**Generate new codes** replaces the whole set, and asks for a current code first. A fresh set of
backup codes is itself a working second factor, so handing one out on nothing but an open session
would be a way straight past the check. Every old code stops working immediately, including ones you
never used. Do it if you think somebody else has seen them, or when you are running low —
the page says how many are left. You are emailed when the set is replaced, because burning somebody
else's way back in is something an intruder would do.

Once in a while the page says it cannot count them. That is not the same as having none: the codes
are stored scrambled, and if that stored copy cannot be read here, it says so rather than telling you
you have none when you may well have ten. Generate a new set if you are not sure.

## Passkeys

A passkey is your fingerprint, your face, or a hardware key. The device checks it is you and then
signs you in; there is nothing to type and nothing to copy.

**A passkey counts as both steps.** The authenticator will not release a passkey until it has checked
the person in front of it, so signing in with one is not asked for a code afterwards.

**Sign in with a passkey** is on the sign-in page itself, above the password box — you do not type
an email first, because the browser already knows which passkeys it holds for ControlClaw. It is
also offered on the second-step screen, for when you got there by another route.

Add, rename and remove them on the same page. If you already have an authenticator app, adding or
removing a passkey asks for a code first — a passkey signs you in on its own, so creating one is
setting up a second factor, and that should not be something an open browser tab can do by itself.

(An account whose *only* second step is a passkey is not asked for anything when it adds another.
Proving a passkey would mean a second device prompt in front of the first; it is on the list rather
than pretended away.) A passkey that syncs (through iCloud Keychain, Google
Password Manager, 1Password and so on) works on every device signed in to that account; one that does
not is tied to the single device it was made on, and the list says which is which.

An unnamed passkey is labelled with the app or device it came from where that can be worked out. Many
platforms deliberately do not say — Apple's never does — so "Passkey" is a normal thing to see, not a
sign anything went wrong. Rename it to whatever helps you recognise it.

## Signing in

After your password or magic link, ControlClaw asks for the second step. On that screen you can:

- type the six-digit code from your authenticator app;
- **use a backup code** instead, if you do not have your phone;
- **use a passkey**, which replaces both steps.

Every way in asks. A magic link emailed to you does not skip the second step — if it did, anyone who
could read your email would be back to needing only one thing.

Codes are rate-limited. Ten wrong ones in a row locks the account for fifteen minutes, whichever way
they were sent, so a stolen password cannot be paired with guessing at six digits.

## Turning it off

**Turn off** on the Security page. It asks for a current code as well as your password, and the code
is checked on the server — and rate-limited there — before anything changes: a session someone else has stolen must not be
enough to remove the protection that session was supposed to be protected by. There is no way round
it — the underlying switch is not reachable from a browser at all (see below).

You are emailed whenever two-step sign-in is turned on, turned off, or reset. The turn-on note is a
receipt; the other two matter more, because turning it off is exactly what somebody who had taken over
your account would do, and that email may be the only way you find out.

## Requiring it for everyone

Owners only, on the same page: **Require it across the organization**.

- **A passkey counts.** Somebody whose second step is a hardware key or a fingerprint has already
  done the stronger thing, and the requirement is satisfied — it does not also demand a phone app.
- You must have two-step sign-in on your own account first. Otherwise the first thing the switch would
  do is lock out the person who flipped it.
- While it is on, two-step sign-in cannot be turned off from inside the organization — an owner
  lifts the requirement first. Otherwise turning it off would gate the owner on the very page that
  would let them undo it.
- Turning it on signs nobody out and suspends no account. People who already have it notice nothing.
  Anyone who does not is sent to the Security page the next time they open the console, and cannot go
  anywhere else — or do anything else — until they have set it up. Switching to another organization
  still works, though: the requirement belongs to the organization that set it, and somebody who is
  also in another one is not that organization's to hold.
- The list underneath shows everyone in the organization and whether they have it on, so you can see
  where you stand before you turn it on — and the confirmation says how many people it will affect.

## Lost the phone and the backup codes

With either one you can get in yourself. With neither, ask ControlClaw: an operator can clear the
second factor on your account, after which your next sign-in needs only your password or a magic link,
and you can set a new authenticator app up.

A reset clears the authenticator secret and every backup code. **Passkeys are left alone** — those are
a credential you still hold, and a lost phone is no reason to throw away the hardware key in your
pocket.

Every reset is recorded, and the account holder is emailed that it happened. That email is the point:
it is how the real owner of an account finds out if the request did not come from them.

## What shows up in Activity

Under **Activity → Decisions**:

- every sign-in, and which step got you in — an authenticator code, a backup code, a passkey, or a
  single factor;
- two-step sign-in being turned on or off;
- the organization requirement being turned on or off.

A sign-in on an account that *has* two-step sign-in but got in without a second step reads differently
from one on an account that has none. The first would mean a way in had slipped past the check, and it
is worth being able to spot at a glance.

## For developers

Better Auth's `twoFactor` (in core) and `@better-auth/passkey` plugins, wired in `lib/auth.ts`. The
tables are in `lib/db/schema/auth.ts` and migration `0066`; they are hand-written rather than
generated, so they have to be kept in step with the plugin by hand — the column lists come from the
schema inside the installed package, not from the published documentation, which lags it.

**The part worth knowing about.** The stock plugin guards only password sign-in: its hook matches
`/sign-in/email`, `/sign-in/username` and `/sign-in/phone-number`, and nothing else. Every other way
of getting a session walks past it, including the magic link that most people here sign in with.
`lib/auth.two-factor.ts` raises the same challenge on the paths the plugin skips, reusing the
plugin's own cookie and verification rows so `/two-factor/verify-*` completes those challenges
unmodified.

It matches a **list** of sign-in paths, and the list is the interesting part. `newSession` does not
mean "somebody signed in", it means "the session cookie was written" — which also happens when a
session is refreshed near its expiry, when you change your name or your email, and when you switch
organization. An earlier version matched by exclusion and so fired on all of those: saving your own
name deleted your session and asked for a code. Underneath the list there is a second test that does
not depend on it being complete — a request that already carried a session for the same user is not
somebody signing in — and `lib/auth.two-factor.test.ts` fails if a session-refreshing path is ever
added to the list.

Two deliberate exemptions from the challenge: a passkey sign-in (both factors at once), and operator
impersonation, which would otherwise ask an operator for the customer's code.

**Turning it off is not a public endpoint.** `/two-factor/disable` and
`/two-factor/generate-backup-codes` are refused to anything arriving over HTTP
(`guardTwoFactorChanges`), and reached only through `(iam)/lib/two-factor.rpc.ts`, which checks a
current code first and writes the activity row and the email afterwards. Better Auth checks only the
password on those two, and this app sets `allowPasswordless: true` because most accounts never set
one — so without the guard a stolen session could switch two-factor off with an empty request body.

**Adding a passkey is enrolling a second factor**, so `/passkey/verify-registration` and
`/passkey/delete-passkey` demand a current code from accounts that have an authenticator app. It
cannot go through our own RPC the way `disable` does — a WebAuthn credential only exists in the
browser — so the code travels in a header and is checked in a `before` hook. Without it, a stolen
session on a two-factor account could register an authenticator of its own and sign in as that
person for ever.

**The organization requirement is enforced twice**, in `ConsoleLayout` for what a page renders and
in `authedProcedure` for what a call may do. A redirect alone would leave a tab that was already
open able to keep working. Both use the same predicate and exempt the same one page, so they cannot
disagree — an earlier version exempted billing from the page gate but not the call gate, which made
the billing page load with every request on it refused.

**The code check in front of those two is rate-limited by us**, not by the plugin. Better Auth only
counts failures and applies its lockout when the verification is a *sign-in* (`isSignIn =
!session.session`), so a check made with a live session — which is exactly what this is — is not
throttled by it at all, and six digits would be brute-forceable by anyone holding a session cookie.
`requireCurrentCode` keeps the count in the plugin's own `failed_verification_count` and
`locked_until` columns, so the two share one budget.

**API keys are not affected.** A key is a separate credential with its own scope, issued by someone
who had already signed in under whatever factors were required at the time; two-step sign-in guards
the creation of *sessions*, and a key is not one. Revoke the key to end its access.

Turning two-factor on and off happens directly between the browser and Better Auth — only the library
holds the secret — so `(iam)/lib/two-factor.rpc.ts` is told afterwards, and that is what writes the
activity row and sends the email.
