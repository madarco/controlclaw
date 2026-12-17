# Organizations, members and invitations

Every agent, firewall, rule and invoice in ControlClaw belongs to an **organization**. A user can
belong to several: the console always works on one at a time — the *active* organization — and the
switcher at the top of the sidebar moves between them.

## Switching and creating

The organization block in the console sidebar lists every organization you are a member of, with
your role in each, and marks the active one.

- **Switching** calls `organizations.setActive`, then reloads the console. The session cookie
  carries the active organization, so everything on screen — agents, activity, firewall, billing —
  is re-rendered for the one you switched to.
- **Create organization** asks for a name. You become its owner, it becomes active immediately, and
  it starts empty: no agents, no firewall. The console shows the empty states until you create the
  first agent; the firewall appears with it. It has no plan either: the switcher shows "No plan
  yet", and no agent can be created until an owner or admin picks one ("Pick a plan" in the switcher
  menu, or Billing). See [`billing.md`](billing.md#no-plan-yet).

A new organization created this way does **not** send you through the signup wizard. Only the
organization created at signup carries an onboarding draft.

### Why switching moves the team too

The session stores an active organization *and* an active team. Better Auth's `setActive` only
moves the organization, so `organizations.setActive` also points the session at a team you belong
to inside the target organization. Both go through Better Auth endpoints, which rewrite the session
cookie — a direct database update would leave the cookie cache serving the old organization for up
to five minutes.

## Roles

Three roles, defined once in `lib/permissions.ts` and mirrored to the browser through
`lib/auth.client.ts`.

| Can…                                                    | Owner | Admin | Member |
| ------------------------------------------------------- | :---: | :---: | :----: |
| See the console, agents, activity and requests           |   ✅   |   ✅   |   ✅    |
| Open an agent's UI and read its logs                     |   ✅   |   ✅   |   ✅    |
| Create, destroy, start, stop and pause agents            |   ✅   |   ✅   |   —    |
| Approve or deny permission requests                      |   ✅   |   ✅   |   —    |
| Change channels, model providers and integrations        |   ✅   |   ✅   |   —    |
| Change the firewall, egress and security rules           |   ✅   |   ✅   |   —    |
| Manage teams, secrets and billing                        |   ✅   |   ✅   |   —    |
| Invite members                                           |   ✅   |   ✅   |   —    |
| Remove members                                           |   ✅   |  ✅ ¹  |   —    |
| Change a member's role                                   |   ✅   |   —   |   —    |
| Rename the organization ²                                |   ✅   |   ✅   |   —    |
| Organization settings                                    |   ✅   |   —   |   —    |

¹ An admin never acts on an owner: no role change, no removal. An admin does manage other admins —
they can invite one and remove one. Only an owner hands out the owner role, and an organization
always keeps at least one owner.

² Settings → Organization. Members see the page read-only. See
[`organization-settings.md`](organization-settings.md).

A member's console is the read-only one. The sidebar drops Firewall, Channels, Integrations,
Security rules and Egress filtering, and its Settings group is down to Account and a read-only Organization; the Overview loses
its New agent button and the quick actions for those pages; an agent's settings page renders with
every control disabled; and the request queue shows "Waiting on an owner or admin" instead of
Approve/Deny. Typing one of the dropped URLs redirects to `/dashboard` (or `/settings/profile` for
a settings page) — `requirePagePermission` in `lib/page-guard.ts`. Pages that exist only to show an
agent's own state (its Model and Channels pages) are not redirected: they render read-only, the
same panels the agent's settings page embeds. Every mutation is checked again in its own
procedure, so hiding a control is never the only thing standing between a member and a change.

## Inviting

Settings → **Staff** is where members and pending invitations live.

1. **Invite member** → email address + role. The invitee lands in the organization's first team
   unless a specific team is picked.
2. They get an email (Resend, see [`docs/email.md`](../../../docs/email.md)) with a link to
   `/invite/<id>#key=…`, valid for 7 days. The key is what accepting needs (see below).
3. **Pending invitations** on the same page lists everything still open, with **Resend** (issues a
   fresh link, the old one stops working, the expiry restarts) and **Revoke** (the link stops
   working immediately). The full history, including accepted and revoked invitations, is under
   Settings → Invitations.

### Accepting

The invitation link never signs anybody in. It ends in `#key=…`: an HMAC of the invitation's id
and address with `BETTER_AUTH_SECRET` (`lib/invitation-key.server.ts`). The key is not stored, and
no page, API answer, event or search shows it. It is only in the email (or a self-hosted console's
log), and after `#`, so it never reaches the server when the page is opened. A mail scanner
opening the link changes nothing.

Accepting needs all three: signed in, an account whose address is the invited one (read from the
database), and the key. So a member who knows an invitation's id, or who signs up with a
colleague's address, cannot take the colleague's invitation. Accepting with the key also confirms
the address: no confirmation email is needed.

What the visitor sees at `/invite/<id>` depends on who they are.

| Visitor                                | What happens                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Signed in with the invited address     | **Accept invitation** → they join, and the organization becomes their active one.                  |
| Signed out (existing account)          | **Sign in to accept** → `/login` with the address prefilled → back to the invitation → Accept.      |
| Signed out (no account yet)            | Same link: signing up, or the email link, creates the account, then they return here and accept.    |
| Signed in as somebody else             | A note naming both addresses, and a sign-out button.                                               |
| The link without its `#key=…` part     | The page asks for the code from the email: open its button again, paste the code printed under it, or **Email me the link again**, which sends it to the invited address only. |
| Expired, revoked, accepted, or unknown | A plain message saying which, with a link to sign in or to the homepage.                            |

The email prints the key as a code under its button too, for mail gateways that rewrite links and
drop the `#` part; the page has a field to paste it. Resend's click tracking must stay off for our
domain for the same reason ([`docs/email.md`](../../../docs/email.md)).

The page keeps the key in the tab (`sessionStorage`, `app/(auth)/lib/invite-key-store.ts`) while the
visitor signs in or signs up, since that comes back to `/invite/<id>` without the `#` part. It is
forgotten on accepting, on signing out, when the invitation is no longer open, and when the tab
closes. An email link opened in a new tab therefore lands without it: the page asks for the code,
and opening the invitation's button again brings it. **Email me the link again** sends the same
invitation's link at most once every ten minutes, and answers the same whether or not the
invitation is open. Owners and admins can also **Resend** from Staff. Invitations sent before
links carried a key need one of the two.

`members.accept` (the invitation page) is the one way to accept. better-auth's own
`/organization/accept-invitation`, `reject-invitation` and `get-invitation` know nothing of the key,
so they are refused for everyone (`lib/auth.invitation-reads.ts`). `members.accept` reads the session
from the database, not the cookie's five-minute copy. If the session is gone, it says "You were
signed out in this browser. Sign in again to accept." and offers to sign in. There is no MCP tool
that accepts an invitation: the key is in the invitee's email.

Accepting adds the membership and a team membership, marks the invitation accepted, and records an
`iam.member.added` event on the activity feed. Accepting twice is harmless.

**A squatter who signed up first.** Anyone can sign up with a password for any address; the
account can sign in before the address is confirmed, and can add a passkey, two-factor, API keys
and MCP connections. A member who learns of a colleague's invitation could do this to take it. They
cannot accept (no key), but the colleague must still get in, and the member's ways in must go.

If the squatter's account was never confirmed, the colleague's first email link already removes
every way in, before any invitation is accepted, and is not asked for the squatter's second factor
([`sign-in.md`](sign-in.md#an-address-somebody-else-signed-up-with)). What follows covers an
account whose address was confirmed anyway (before that change, or by the squatter's own inbox).

So an account is **made for an invitation** (`lib/auth.made-for-invitation.ts`) while all three hold:

- it was created after the earliest invitation ever sent to its address (any status, any
  organization). A squatter must learn of the invitation first; nobody can make an old account young;
- it has never accepted an invitation. Once its owner has, with the key, it is settled for good;
- it is less than 30 days old. This bounds an invitation planted before the owner ever signed up.

For such an account only:

- An email-link sign-in is not asked for the second factor: the two-factor may be the squatter's,
  and the inbox is the person the invitation was for. That session is marked for an hour. Every
  other confirmed account is challenged as always, so an attacker who holds only the inbox of an
  older confirmed account gets nowhere.
- When that session accepts an invitation with the key within the hour, every other way into the
  account goes, in the same transaction as the membership: the password and linked sign-ins,
  passkeys, two-factor and its backup codes, API keys, MCP access and refresh tokens, consents and
  the apps the account registered, and its other sessions. The current session stays. The page says
  once what was removed and to sign in with email links from now on. This holds whether or not the
  squatter got the address confirmed (by a "Verify your email" link the colleague or a mail scanner
  opened). After the hour nothing is removed.
- The account's other organizations: the untouched one from its sign-up is deleted, and the page
  says so. Untouched means the account is its only member, it has no Stripe customer, free months
  or used trial, and no row in any table that points at an organization other than the ones a
  sign-up makes (members, the default team, update settings, the sign-up funnel). Every such table
  is found from the database's foreign keys and asked in one query, so a table added later is
  covered too. Every other membership stays, with an operator event
  (`admin.invited_account_claimed`) for us to look at: taking the account out could leave
  agents with no member or no owner, and it may be the person's own organization. Agents are never
  stopped.

An account accepting in a session it signed in to otherwise (its password, its passkey) loses
nothing: whoever holds that session made the account.

**Removed sessions are dead at once.** The session cookie carries a signed copy of the session for
five minutes. The console's session hook (`customSession` in `lib/auth.ts`) checks that the session
row still exists, and so does every better-auth endpoint except the ones a browser uses to sign in
again, where an old cookie is normal (`lib/auth.live-session.ts`). So a removed session cannot add
two-factor, a passkey or an API key, or invite anybody. An MCP access token already handed out stops
at its next call: the MCP server reads the consent behind it on every call (`lib/mcp/caller.ts`),
and the consent is removed.

**What this leaves open.**

- An account squatted before any invitation to its address existed (a known future hire): it is not
  made for an invitation, so the colleague's email-link sign-in is asked for the squatter's
  two-factor and nothing is removed. The squatter still cannot accept.
- The 30-day cap: a squatted account older than 30 days is no longer made for an invitation. The
  colleague then gets the squatter's two-factor challenge and needs support. The squatter still
  cannot accept.
- An invitation planted before the owner signs up: for the account's first 30 days, until it first
  accepts an invitation, its owner's inbox alone gets past its two-factor.
- One whose owner signed in by email link more than an hour before accepting keeps whatever the
  squatter set up.
- An organization the squatter's account was in, other than the untouched one from sign-up, stays
  with the account (an operator event says so).
- Somebody invited who signs up on their own, sets up a passkey, two-factor or API keys, then
  signs in by email link and accepts within the hour loses those (the page says so). Nothing tells
  them apart from a squatter. Signing in with their password or passkey instead keeps everything.
- The key lives in the tab (`sessionStorage`). An email link that opens in a new tab lands without
  it, and the page asks for the code; opening the email's button again brings it.
- With no `BETTER_AUTH_SECRET` (better-auth refuses to start in production without one), links
  have no key and no invitation can be accepted.

**Who sees invitations.** Pending invitations (address, role, id) are for owners and admins.
`members.listInvitations` and the MCP tool ask for that. better-auth's
`/organization/list-invitations` refuses a plain member, for the organization the endpoint itself
uses: `organizationId`, else the active one; it ignores `organizationSlug`.
`/organization/get-full-organization` still answers a plain member (members and teams), with the
invitations left out. The `iam.invitation.sent` and `iam.invitation.revoked` events, which every
member reads on Activity, carry the address but no longer the invitation's id. Events recorded
before that change still hold it.

A new user who signs up from an invitation also gets a personal organization of their own, named
after their email address. A session needs an organization and a team before an invitation can be
accepted, so the personal one is created first and the invited one is joined right after — which is
exactly what the switcher is for.

That personal organization is the only one that carries an unfinished onboarding draft, and the
console sends its owner into the signup wizard. So a session never *starts* there when the user
belongs to somewhere else (`resolveStartingContext`), and the wizard itself offers a way back to
another organization when there is one.

## Where it lives

| Path                                          | What                                                              |
| --------------------------------------------- | ----------------------------------------------------------------- |
| `lib/permissions.ts`                          | Roles, the permission matrix, who may act on whom                 |
| `lib/page-guard.ts`                           | `requirePagePermission` — the redirect for whole pages            |
| `lib/auth.ts`                                 | Session: the role and teams of the **active** organization        |
| `app/(iam)/lib/organizations.rpc.ts`          | `list`, `setActive`, `create`                                     |
| `app/(iam)/lib/members.rpc.ts`                | Members, invitations, accept                                      |
| `app/(iam)/components/OrgSwitcher.tsx`        | The sidebar block (demo: `/demo/org-switcher`)                    |
| `app/(auth)/lib/invite-acceptance.ts`         | Validating and accepting an invitation                            |
| `app/(auth)/invite/[id]/`                     | The invitation landing page                                       |
| `lib/auth.invitation-reads.ts`                | better-auth's invitation lists: owners and admins only            |
| `lib/invitation-key.server.ts`                | The key in every invitation link                                  |
| `lib/auth.made-for-invitation.ts`             | Made for an invitation: email link skips 2FA, session marked      |
| `app/(auth)/lib/invite-key-store.ts`          | The key in the tab while the invitee signs in                     |
| `lib/auth.live-session.ts`                    | Removed sessions cannot add a way in on the cookie's copy         |
| `app/(user)/components/MembersPage.tsx`       | Settings → Staff                                                  |
| `app/(iam)/components/OrganizationSettings.tsx` | Settings → Organization: rename (`organizations.rename`)        |
| `app/(dashboard)/components/console-nav.ts`   | `navItemsFor` — the nav entries a role may see                    |

## Gotchas

- **The role is per organization.** `getSession()` resolves it from the membership in the active
  organization; no membership there means no access (403), not a default role. Switching
  organizations can change what the same user is allowed to do.
- **`session.activeTeamId` is NOT NULL.** Anything that creates a membership must create a team
  membership too, or the user will not be able to switch into that organization.
- **Removing a member** drops their teams in that organization only — they keep the others.
- **A role change can take up to five minutes to reach the other person's open tabs.** The session
  is cached in a cookie (`session.cookieCache` in `lib/auth.ts`) and the server trusts that cache.
  The exception is a session with *no* role, which is always re-read from the database: that is how
  someone removed from the organization they were working in is moved to another one they belong to
  instead of being left on an error page.
- **A user whose last organization is taken away** has no usable session. `getSession()` refuses
  (403) and `getSessionIfExists()` reports none, so public pages still render.
- **Seeded accounts**: `owner@test.example.com` owns Solo Organization *and* Test Organization
  (so the switcher has two entries), `admin@test.example.com` is an admin of Test Organization,
  and `member@test.example.com` is its read-only member.
