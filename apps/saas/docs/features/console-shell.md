# The console shell: user menu, sidebar and settings

Everything you reach after signing in — `/dashboard/*` and `/settings/*` — runs on one shell:
the header across the top, the navigation column on the left, and the page itself on a white
card. Settings used to look like a different product; it doesn't any more.

## The user menu

Top right of every console page, next to the notification bell: your name and your avatar (or
your initials, if you haven't uploaded a picture). Click it and you get:

- **Account settings** — your name, avatar and email (`/settings/profile`).
- **Organization settings** — the people in your organization and their roles
  (`/settings/members`).
- **Log out** — ends the session and takes you back to the login page.

That's the whole menu, on purpose. Everything else lives in the Settings group in the sidebar,
where it can be linked to and bookmarked.

## Updates

When any of your boxes has newer software waiting, an **Updates** button with the count appears in
the header, between WebMCP and the bell, on every console page. It opens the same Update everything
window as the Overview's update line. Narrower than 1280px it is an icon with the count as a badge. See
[agent-updates.md](agent-updates.md#updating-everything-at-once).

## The sidebar

Four groups, top to bottom:

| Group | What's in it |
| --- | --- |
| (no label) | Overview, Agents, Firewall |
| Monitor | Activity, Permission requests |
| Configure | Inbound channels, Integrations, Security rules, Egress filtering |
| Settings | Account, Staff, Teams, Billing & plan, Model providers, Secrets |

The Settings entries follow your role: an admin sees everything an owner does except what the
permission table withholds, and an entry you can't use is simply not drawn. Account is always
there — it's your own profile.

## Notes for developers

- The chrome is `app/(dashboard)/components/ConsoleShell.tsx` (header + sidebar + main). The
  data it needs — org name, plan, pending request count, firewall state — is loaded once by
  `ConsoleLayout.tsx`, which the `/dashboard` and both `/settings` layouts render. There is one
  loader, not three.
- The nav lives in `console-nav.ts`. A `permission` on an item hides it from roles that lack
  that permission (`lib/permissions.ts`); the page behind it must still check for itself — the
  nav is presentation, not a guard.
- `UserMenu.tsx` is deliberately self-contained so an organization switcher can sit beside it
  without either one growing into the other.
- Pages use `ConsolePage` (the centred container) and `PageHead` (title, serif accent, sub,
  actions). Colours come from the `ink / ink-2 / line / surface / brand` tokens in
  `app/globals.css`; the old `gray-*` / `bg-white dark:bg-gray-950` pairs are gone from the
  settings pages.
- `/demo/console-shell` renders the whole shell — header, user menu, sidebar and a sample page —
  without a database. `/demo/updates-header` has every state of the header's Updates
  button and of the Overview's update line.
- The update status (`app/(vm)/components/UpdateStatus.tsx`) is one provider in the shell: one plan
  read per page load (at most one a minute), one batch tracker and one dialog, shared by the header
  and the Overview.

## Workspaces is gone

`/settings/workspaces` and `/workspaces` came from the template this app was forked from, back
when ControlClaw was an in-browser IDE. They called an API route that no longer exists, so they
had been broken for a while. Both pages, their sidebars and their dashboard tile are removed.
The `workspace` and `chat` database tables are still there and are not read by anything — see
`docs/backlog.md`.
