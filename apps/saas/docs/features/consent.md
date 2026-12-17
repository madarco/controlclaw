# Consent, and what we send to Sentry

Two things that used to be true and are not any more: every visitor to controlclaw.com loaded third
parties' tags and a support chat before being asked, and Sentry replayed a tenth of console sessions
unmasked with `sendDefaultPii` on. T-67 is the fix for both, on the owner's defaults.

The console no longer loads Google Tag Manager, Google Analytics, the Google Ads tag or Intercom at
all (owner, 2026-12-04). What is left behind the banner is the support chat, Chatwoot.

## Where the banner is on

The banner shows only where `NEXT_PUBLIC_CONSENT_BANNER` is `1` or `true`. Any other value, or no
value, turns it off. The variable is set on Vercel production only, so previews, `vercel dev` and
local dev have no banner.

Where it is off, the support chat is off too. The gate renders nothing: no banner, no Chatwoot, and
the **Cookies** link in the footer and on `/privacy` is gone. The chat loads only after a visitor
accepts, and with no banner nobody can accept.

The value is read once, in `lib/consent.ts` (`CONSENT_BANNER_ENABLED`). It is a `NEXT_PUBLIC_`
variable, so it is fixed at build time: changing it on Vercel needs a redeploy.

To test the support chat or the banner locally, set `NEXT_PUBLIC_CONSENT_BANNER=1` in `.env` and
restart the dev server. `playwright.config.ts` sets it for the dev server it starts, so
`e2e/consent.spec.ts` runs; the spec skips itself when the variable is off.

## What a visitor sees

A banner, the first time, at the bottom of every page including the console. Two buttons, the same
size and the same weight, one next to the other: **Reject** and **Accept**. The asymmetric version
of this — a filled Accept next to a grey text link — is the pattern regulators keep fining people
for, so the two are deliberately the same element with the same classes.

Until one of them is clicked, nothing optional is loaded. Not deferred, not loaded-but-inert: the
`<ChatwootWidget>` is not in the tree at all.

The choice can be changed at any time from **Cookies** in the footer, or from the same link in the
Cookies section of `/privacy`. Both reopen the banner, which shows what the current answer is.

Withdrawing it does more than stop rendering. Unmounting the chat leaves its script and iframe where
they are, so going from Accept to Reject clears its cookies (and the old Google and Intercom cookies a
visitor may still have) and reloads the page. The reload is the only thing that reliably gets the
script and the iframe out. Another tab answering counts too, through a
`storage` listener.

**The console has no footer**, so the link is not there. `/privacy` is, and it is where the
explanation is anyway. Putting it in the console's user menu is the obvious home for it, and the
console shell belongs to T-71 — worth doing when that lands.

## Where the chat loads

The support chat loads on every page, the console included, except the few listed in
[support-chat.md](support-chat.md), and only after a visitor accepts. It is the one thing behind the
banner, so the banner stays.

## What is behind the banner, and what is not

| Behind it | Not behind it |
| --------- | ------------- |
| Chatwoot ([support-chat.md](support-chat.md)) | The session cookie, and the short-lived cookie an agent box issues |
| | Vercel Analytics and Speed Insights — no cookie, nobody identified |
| | `js.stripe.com` — it is what makes a payment form safe to show |
| | Sentry — error reporting, see below |

Sentry not being behind it is the owner's call and it is written into the privacy page rather than
left implied: we would rather know when the product breaks than find out later. What follows is the
price of keeping it.

## Sentry

| Setting | Was | Is | Why |
| ------- | --- | -- | --- |
| `sendDefaultPii` | `true` | `false` | No IP address, headers, cookies or request body attached to an event. All three runtimes (client, server, edge) |
| `replaysSessionSampleRate` | `0.1` | `0` | A tenth of ordinary console sessions were being recorded. The console shows a chat, files, a terminal and a live browser, so that was a copy of a customer's work |
| `replaysOnErrorSampleRate` | `1.0` | `1.0` | Unchanged. The replay worth having is the one attached to a crash |
| `maskAllText`, `maskAllInputs`, `blockAllMedia` | off | on | What makes the remaining error replays safe to keep |
| `consoleLoggingIntegration` levels | `log`, `warn`, `error` | `warn`, `error` | A `console.log` in the console can carry a model response or a file an agent is working on. This one is a judgement call, not in the owner's list — one line to put back |

Error reporting itself is untouched: stacks, messages and our own tags all still arrive.

## How it is built

`lib/consent.ts` holds the stored answer and the reopen event. `components/consent-gate.tsx` is the
only place the optional tags are mounted, and the banner that decides whether they are; it is
rendered once, from the root layout.

**The answer lives in `localStorage`, not a cookie**, and that is not an oversight. Boxes and the
console share `controlclaw.com` as their registrable domain until T-69, so a page on any box can set
a cookie the browser then sends to the console (`lib/auth.cookies.ts` has the long version) — which
would let a box answer this question on a visitor's behalf. `localStorage` is scoped to the exact
origin, so `controlclaw.com` is the only thing that can write it. A consent choice is per-browser
anyway; there is nothing a server needs to do with it.

The cost is that the answer is not available during server rendering, so the gate renders **nothing**
until it has mounted. That is the right way round: a first paint with no banner and no tags is
correct, and a first paint with tags would not be. A returning visitor never sees the banner; a new
one sees it a frame after hydration, by which time no tag has loaded.

Every read and write is wrapped, because `localStorage` throws outright in some locked-down profiles.
Unreadable means undecided, which means nothing optional loads.

## Gotchas

- **The choice is per browser, not per account.** Signing in on another machine asks again. Storing
  it on the account would mean a signed-out visitor still needs somewhere local to keep it, so there
  would be two answers to keep in step.
- **Clearing site data resets it**, and the banner comes back. That is the same for every
  implementation of this and it is the honest behaviour: we have no record of the answer, so we
  cannot restore it.
- **GTM is the whole Google surface.** Anything added inside the tag manager arrives under this
  consent and needs nothing done here — and equally, nothing added there can escape it.
- **A new marketing page that should be measured has to be added to `GOOGLE_TAG_PATHS`.** Nothing
  else gets the Google tags.
- **Adding a third-party script means adding it to the gate**, not to the root layout. A script in
  the layout loads for everyone, which is the state this feature exists to end.
