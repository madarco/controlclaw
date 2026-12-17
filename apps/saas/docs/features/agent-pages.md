# Agent pages

Some pages open on the agent itself, in a new tab, at `https://<agent>.ccl.bot/__cc/...`:
**Meetings**, **Calls**, **Screen** (the agent's live browser), **Files**, **Logs** and the
**WhatsApp** link code.
They hold what people said or wrote to the agent, so they are served by the agent and read with
this browser's pass on it, never through ControlClaw's servers. The console sends the browser
there; it cannot show them inside its own pages, because the agent's pass is a cookie the browser
only sends to the agent's own address.

## What they look like

Every agent page has the console's look: the same colours, the Inter font, light or dark from the
system setting, and a header and sidebar like the console's.

- **Header.** ControlClaw, where you are (agent › page), and **Back to console**, which goes to this
  agent's page in the console (`/dashboard/agents/<id>`). On a phone the header shows the agent's
  name instead of ControlClaw, and the button reads **Console**.
- **Sidebar.** At the top, a card with the agent's name and address, and under it
  **Running · OpenClaw <version>** when the agent's OpenClaw answers and its version is known. Then
  the agent's pages, in this order:
  - **Meetings**, when meetings are on for the agent or it has saved meetings, with a red **live**
    mark while a meeting is on. (It used to follow only the meetings setting, so an agent with
    meetings off but saved meetings showed Meetings only while its page was open.);
  - **Calls**, when phone is set up or there are calls in the history;
  - **Screen**, **Files** and **Logs**, on every agent;
  - under **Waiting for you**, **Link WhatsApp**, while a WhatsApp link is waiting to be scanned;
  - under **Help**, **Doctor**, with a mark that says it leaves the agent: Doctor runs on the
    firewall, so the entry goes through the console, which opens the firewall's Doctor page with
    this agent selected. `/__cc/doctor/...` on the agent redirects there too. See
    [agent-doctor.md](agent-doctor.md#where-to-find-it).

  The page you are on is always listed. Each entry follows the same rule on every page: it does not
  depend on which page you opened first. At the bottom, a note says the pages are served by the
  agent and never pass through ControlClaw.
- **On a phone** the sidebar is a row of tabs under the header. It scrolls sideways, and a fade at
  its right edge shows there are more tabs. The card, the group names and the note are left out.

The sign-in pages (**Opening the agent**, the six-digit code, "This agent is private") have the
same header but no sidebar: they come before the agent has let the browser in.

A sidebar link only works if your pass covers that page. Meetings, Calls and the WhatsApp code need
an owner or admin who opened them from an enrolled browser; Files and Logs need any pass. A link
your pass does not cover shows "private" and a button back to the console, where pressing the
page's button there signs you in for it.

## How it works

- The header, the sidebar and the frames are one small package, `packages/cc-shell`, which the
  firewall's pages use too. Its Rust twin is `rust/crates/cc-shell`, which both the agent and the
  firewall serve it from; fixture files in `packages/cc-shell/fixtures/` keep the two byte for byte
  the same (both test suites compare with them). `rust/bins/vm-agent/src/boxside/shell.rs` holds the agent's side: its
  pages, its console links, where its stylesheet is. `index.ts` tells it which pages the agent has
  (`setShellNav`).
- The pages use the console's own stylesheet. `apps/saas/scripts/build-box-files.mjs` builds
  `/__cc/files-ui/tw.css` from `apps/saas/app/globals.css`, scanning the shell package as well as
  the page bundles, and copies Inter next to it. Nothing loads from another site.
- `/__cc/shell.js` sets dark mode before the page paints.
- "Back to console" uses the address the agent was set up from (from its config API URL): the
  console in production, the developer's tunnel on a dev agent.

Gotchas:

- The pages keep their own content security policies (scripts only from the agent itself). The
  stylesheet and font are on the agent too, so nothing was loosened for the shell.
- **Screen** is a page in the shell, at `/__cc/browser` (the path the console's Screen button and old
  links use). The live view is drawn in the main panel by noVNC's own client, which the page loads
  from the agent (`/__cc/novnc/core/rfb.js`) only once the browser holds a view pass; see
  [agent-browser.md](agent-browser.md#screen-in-the-agents-pages). A browser holding only a view pass
  (opened from the console's Screen button, not signed in to the agent's other pages) sees the
  pages every agent has in the sidebar, not Meetings, Calls or WhatsApp: the view pass's cookie is
  only sent under `/__cc/novnc`, so the page cannot tell it from a stranger.
- After sign-in the browser lands on the page it was opened for. The ticket names the page
  (`next: "files"`, and so on), and the agent turns that into the path from its own sidebar table
  (`LOGIN_PAGES` and `loginLanding` in `cc-shell.ts`), never into a path the ticket carries. The
  sign-in page's script also refuses any address that is not a path on the agent itself. A new
  page that a console button opens needs its name in `LOGIN_PAGES` and in the firewall's `NEXT`
  table (`rust/bins/mitm-agent/src/core/access.rs`).
- A page added under `/__cc/` should use `shellPage` (signed in) or `shellBarePage` (before sign-in),
  and its classes must be ones the stylesheet build scans.

## The firewall's pages

The firewall serves a few pages of its own, at `https://<firewall>.ccl.bot/__cc/...`: **Logs**,
**Doctor** (starting a repair, and its chat), **Website logins**, **Content rules** (what the
content rules stopped, `docs/features/content-rules.md`) and the **AI review history**. They
are on the firewall for the same reason the agent's pages are on the agent: what they show or take
(journals, a problem description, a password) never passes through ControlClaw's servers.

They look like the agent's pages (`theme/Firewall Pages.html` is the design):

- **Header.** "Firewall", the firewall's address, and **Back to console**. It goes to the Firewall
  page, except from Website logins (Settings, Secrets), Content rules (Security rules), Doctor's
  start page (Agents) and a Doctor chat (that agent's page).
- **Sidebar card.** The firewall, its address, and "Running · 1.58.2" (the release in
  `/etc/controlclaw/release.json`; just "Running" without one).
- **Sidebar.** Logs, Content rules, then **AI review** (listed only while that page is open: the
  console opens it for one agent), then **Set up**: Website logins, then **Help**: Doctor. Each is
  listed only if that firewall serves it. Content rules shows "2 held" while messages wait for Send
  or Don't send (the firewall keeps them in memory, so the count costs nothing), and only to an owner
  or admin, who can open Content rules: a member opening Logs or a Doctor chat does not see it. On a phone the
  sidebar is a row of tabs under the header.

The design also shows "1 service failing" on the card. That needs the services' state from systemd
on every page load, so it is not there: the Logs page shows it.

A sidebar link goes through the console and comes back. Each firewall page has its own short pass,
which the firewall only gives for a request the console signed, so the firewall cannot move a
browser from one of its pages to another by itself. You may see the console's address for a moment.
If the console cannot open the page for you (you are a member, or the firewall is not answering),
you land on the console page that has the same button and says why.

On a **standalone firewall** there is no console: Back to console goes to the local panel (Logs to
the Overview, Website logins to Logins, Content rules to Security rules), and a sidebar link goes to
the panel's `/open/<page>`, which asks the firewall for a one-time link (you must be signed in to the
panel) and goes on to the page. The standalone firewall has Logs, Content rules and Website logins;
Doctor and the AI review history are SaaS only.

### The minimal layout

A page opened for one thing has no header and no sidebar: the ControlClaw mark, one card, the form
or the message, and a line under the card: "Served by your firewall, <address>. It never passes
through ControlClaw." A message that the page did not open has an **Open the console** button
(**Open the panel** on a standalone firewall); "Opening…" has a spinner. It is used for:

- the **login an agent asks for in a chat** (the link opens the Website logins page with
  `?request=...`), which is usually opened on a phone;
- every "Opening…", "could not open" and "expired" message of the firewall's pages, Team chat's
  included.

### How it works

- `rust/bins/mitm-agent/src/core/fw_shell.rs` draws the shell from `rust/crates/cc-shell`.
  `core/pages.rs` tells it the firewall's address, the console's (or panel's) address and which
  pages exist (`set_fw_shell`); a part that has a count for its entry registers it (`set_badge`).
- The pages the firewall draws without React (Content rules, AI review history, Website logins,
  Doctor chat) share `core/fw_kit.js`: page head, stat tiles, cards, pills, day headings, segmented
  buttons, in the classes of the agent pages' `box-kit` (now `packages/console-ui/src/kit/box-kit.tsx`,
  which the firewall's React pages, Logs and Doctor start, use). It is served at
  `/__cc/doctor/ui/kit-<hash>.js` and each page loads it before its own script.
- Demos: `/demo/firewall-logs`, `/demo/doctor-start` and `/demo/fw-pages/...` draw each page in the
  firewall's frame with fake data (`app/demo/_fw/`).
- One stylesheet for every firewall page. `apps/firewall-panel/scripts/build-fw-files.mjs` builds it from the
  console's `globals.css`, with Inter inside it, and the mitm-agent's build puts it in the daemon's
  one file. The firewall serves it at `/__cc/doctor/ui/shell-<hash>.css`, and the dark-mode script
  at `/__cc/doctor/ui/shell.js`. Both are public and under `/__cc/doctor/`, which Caddy on every
  firewall already passes to the daemon, so the Ansible role did not change.
- The console routes behind the sidebar: `/dashboard/firewall/logs/open`, `/logins/open`
  (`app/(mitm)/lib/firewall-page-entry.ts`) and `/dashboard/doctor/firewall`.

Gotchas:

- The Website logins page allows no inline styles and no inline scripts: its policy is
  `style-src 'self'; font-src data:` (the font is inside the stylesheet). Markup added to it must
  use classes only. Doctor's chat and the review history have the same rule now.
- The stylesheet build finds classes by reading the files listed in `SOURCES` in
  `apps/firewall-panel/scripts/build-fw-files.mjs` (it scans the Rust agent's page sources too). A new static page of the firewall has to be added there, or the classes
  only it uses have no CSS.
- The Doctor terminal is not in the shell: it is a full-screen terminal, as the live browser is on
  the agent. Team chat itself is ClickClack's own app.
- A firewall on software from before this change keeps its old pages until it is updated.
