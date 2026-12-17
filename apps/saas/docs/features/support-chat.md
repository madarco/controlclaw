# Support chat (Chatwoot)

A chat bubble in the bottom right corner of every page, public and console, that opens a
conversation with ControlClaw support. It is Chatwoot's website widget, on our Chatwoot inbox.

## When it shows

- **Only after the visitor accepts the cookie banner.** It sends who the visitor is to a third party,
  like the Google tags, so it sits behind the same banner (`ConsentGate`, see [consent.md](consent.md)).
  Before that, and after a Reject, the SDK is not fetched at all. Reject also clears its `cw_*`
  cookies.
- **Only where the banner is on** (`NEXT_PUBLIC_CONSENT_BANNER`, set on Vercel production only). On
  previews and in dev there is no banner and no chat; set it to `1` in `.env` to test the chat locally.
- **Only when `NEXT_PUBLIC_CHATWOOT_WEBSITE_TOKEN` and `NEXT_PUBLIC_CHATWOOT_BASE_URL` are set.**
  Dev, Vercel previews, tests and self-hosted builds leave them unset and get no widget and no
  request to Chatwoot.
- **Not on these pages**, where it would sit in the middle of someone else's flow:

  | Path | Why |
  | ---- | --- |
  | `/oauth/*` | The MCP sign-in, organization picker and consent pages, and an integration's OAuth callback. A short step a client opened, then closes |
  | `/logins/r/*` | The redirect to a website login an agent asked for. The page leaves for the firewall at once |
  | `/demo/*` | Component demos, dev only |

  Nothing in the app is rendered in an iframe and there are no print views, so nothing else is left
  out.
- **Hidden while the cookie banner is open** (after "Cookies" reopens it), because on a phone the
  bubble covers the Accept button.

Chatwoot is the only support chat: Intercom was removed (owner, 2026-12-04). Without the Chatwoot
token there is no chat. The health check's **Contact support** opens the chat with the topic "My
agent's health check found a problem." set on the conversation; without the chat it is an email to
support.

The local panel and the standalone firewall (cc-local) are not this app and never load the widget.

## Configuration

| Variable | Where | What |
| -------- | ----- | ---- |
| `NEXT_PUBLIC_CHATWOOT_BASE_URL` | Vercel, build time | The Chatwoot server, `https://app.chatwoot.com` |
| `NEXT_PUBLIC_CHATWOOT_WEBSITE_TOKEN` | Vercel, build time | The inbox's website token. It is public, every page carries it |
| `CHATWOOT_HMAC_TOKEN` | Vercel, server only, runtime (not a Docker build argument) | The inbox's identity validation secret (Chatwoot: Inbox settings, Configuration, Identity validation). Never put it in a `NEXT_PUBLIC_` variable |

`NEXT_PUBLIC_*` values are baked in at build time, so a change needs a redeploy.

## Who support sees

For a signed-in visitor the widget asks the server once per page load, after the visitor has
accepted the banner (`support.chatwootUser`, an oRPC call), and sends it with `setUser`. The root
layout reads only the env, so pages without the chat pay nothing for it.

- the user id (Chatwoot's identifier), name and email,
- custom attributes on the contact: `org_id`, `org_name`, `plan` (`none` without a live
  subscription), `agents` (the organization's agents, deleting ones left out), `role` (owner, admin
  or member), and `current_page`, which follows the visitor as they move around.

The organization is the one active in the console when the page loaded. Chatwoot keeps a visitor who is not
signed in as an anonymous contact.

## Identity validation

With `CHATWOOT_HMAC_TOKEN` set, the server computes `identifier_hash` = HMAC-SHA256 of the user id,
keyed with that secret, hex encoded, and the widget passes it to `setUser`. With identity validation
turned on in the inbox, Chatwoot refuses a `setUser` without a matching hash, so nobody can open a
conversation as another user from the browser console. The secret itself never reaches the browser.

Chatwoot checks every hash it is sent, enforced or not. A hash made with the wrong secret makes it
refuse the `setUser`, and the visitor stays anonymous. On the live inbox with a fake secret, the
contact kept no identifier and no email. So copy the secret exactly, and if signed-in visitors show
up anonymous in Chatwoot, check it first.

Without the variable, the widget still loads and still names the visitor, unverified. Turn on
"Enforce identity validation" in Chatwoot only after the variable is set and deployed, or every
signed-in visitor's `setUser` is refused.

## Signing out and shared computers

The SDK keeps the conversation in its `cw_*` cookies. Signing out (the user menu or the WebMCP
tool) calls `$chatwoot.reset()` once the sign-out succeeded. And when a page loads after a signed-in
user's page for somebody else, or for nobody (a session that expired), the widget clears those
cookies before Chatwoot starts, so the next person on the same browser starts a new conversation.

A visitor who chats before signing in keeps that conversation when they sign in: Chatwoot attaches it
to the user they become.

## Look and placement

- Bottom right, Chatwoot's standard bubble. Its colors follow the console theme (light or dark),
  including when the theme is switched on the page.
- Toasts are bottom right too. While the bubble is on screen they start 96px from the bottom so the
  bubble does not cover them (`data-support-chat` on `<html>`, rule in `globals.css`).
- "Contact support" in an agent's health check opens the chat when it is loaded, and falls back to
  email otherwise.

## Code

- `app/(support)/lib/chatwoot.server.ts`: `getChatwootConfig` reads the env (root layout);
  `getChatwootUser` reads the session, the org, plan and agent count, and computes the hash.
- `app/(support)/lib/support.rpc.ts`: `support.chatwootUser`, which the widget calls.
- `app/(support)/components/ChatwootWidget.tsx`: loads the SDK with `next/script` (lazyOnload), calls
  `setUser`, keeps `current_page` and the colors up to date, hides the bubble where it does not belong.
- `components/consent-gate.tsx`: mounts it after Accept.
