# The agent's browser

Every agent runs a real Chrome. Not a screenshot service and not a headless scraper — a browser
window on a virtual screen on your own box, which you can watch and use from the console with
the **Screen** button on your agent.

The point is logins. Sign into a site there once, by hand, the way you would on your laptop, and
the session stays in that browser's profile. When the agent goes to the same site later, it is
already signed in, because it is the same browser.

## What you see

- A **Screen** button on the agent's card, in its header and in its actions. It opens the agent's
  **Screen** page, in a new tab on the agent's own address (`https://<handle>.<domain>/__cc/browser`),
  with the agent's other pages in the sidebar and its Chrome window, live, in the main panel.
- Click in it, type in it, use the address bar, scroll, fill a form, solve a login prompt. It is a
  real browser, not a picture of one.
- Above the picture: **Live** (or Connecting, Disconnected, Not signed in), **You can use it** /
  **Watch only**, and **Full screen**. Watch only stops your mouse and keyboard reaching the browser;
  the picture keeps updating. After the connection drops, **Reconnect** brings it back.
- **Full screen** hides the sidebar and the header and gives the whole screen to the browser. **Esc**
  or **Exit full screen** brings them back. Where the browser has no full-screen mode (Safari on an
  iPhone), the picture fills the window instead.
- The picture is scaled to fit the panel. Click in it before typing: the keys go to the agent's
  browser while the picture has focus (a coloured outline shows it).
- After 12 hours, or in another browser, press Screen again. A browser that is not signed in sees
  **Not signed in** and a button to the console's Screen for this agent.
- If the box is paused or still being set up, the Screen button is greyed out — there is nothing
  running to look at.
- `/dashboard/agents/<id>/browser` still exists, so old links and bookmarks work: it has the same
  button.

Why a tab and not a panel in the console: it used to be shown inside the console, and that stopped
working in Safari for agents on `ccl.bot`, which is a different site from the console
([Agent access](agent-access.md#why-there-are-two-domains)). In a tab of its own the agent's page
works in every browser.

Ask your agent to go somewhere and you will watch it happen in that same window: the pointer
moves, pages load. That is the whole idea. If the agent were driving a second, invisible browser,
nothing you signed into would be any use to it.

## Logins and what persists

The profile lives on your box, in the agent's home directory. It survives a restart of the
browser, a restart of the agent, and a reboot of the box. It does **not** survive destroying the
agent — the box and everything on it is deleted, which is the same promise the rest of the
product makes.

ControlClaw never sees what is in that profile. The cookies, the saved passwords and the browsing
history are on your box, behind your box's own login. What travels over the wire to your console
is a picture of the screen and your keystrokes going the other way.

A practical note: this is a shared browser, not yours. Anyone in your organization who can open
the agent can open the browser, and the agent itself uses it unattended. Sign it into the
accounts you are happy for the agent to act as, and no others.

## It looks like an ordinary browser

Sites can usually tell when a page is being driven by a script, and many of them act on it:
a login that works by hand fails for the agent, or a page answers with a challenge that never
ends. That is not really about the browser being a browser — it is about the marks the
automation leaves on it.

This one leaves none of the usual ones. It is a normal Google Chrome with a normal window on a
normal screen, and the way the agent drives it does not announce itself to the page. On the
public bot checks every automation question comes back clean: no webdriver, no headless, no
remote-control flag, and graphics that work.

What it does not buy you:

- **CAPTCHAs still exist.** Anything that asks a human to prove something still asks. The
  browser is on screen and yours to drive, so you can answer it yourself — that is the point of
  the Screen page.
- **The box is still a datacenter**, unless you change where it leaves from. Your agent browses
  from a server in Germany, with a server's IP address, a UTC clock and an English locale. That
  combination does not look like anyone's laptop, and a site that scores those together will
  still find it odd, whatever the automation looks like. If that is the thing standing in your
  way, you can send chosen sites out through your own residential proxy account instead, at the
  cost of those sites no longer being inspected. See
  [residential-exit.md](residential-exit.md).
- **The graphics are software.** There is no GPU on your box, so pages that ask what card you
  have get a software renderer. Common on servers, rare on laptops.
- **A site can still say no.** Terms of service are not a fingerprint. If a site does not want
  to be used by software, looking like a person does not make it allowed.

Sign in by hand once, from the Screen page, and the agent inherits a session that site already
trusts. That works better than any amount of disguise.

The same box on a public bot check, before and after this landed. Every automation row was
already clean; what changed is that graphics now work, so the browser stopped looking like a
machine with no screen.

## Getting in

Two checks, and passing them opens the screen only, not OpenClaw.

1. **Your firewall lets this browser through.** Pressing Screen sends you to the agent's own
   address with a one-minute note from ControlClaw saying who you are. Your organization's firewall
   checks that this browser is one it knows. A new browser gets a code first, over your approved
   channel (see [Devices](devices.md)). Only then does the firewall hand the agent a one-shot pass,
   signed with a key ControlClaw does not hold. ControlClaw alone cannot open the screen for anyone.
2. **A view pass.** The box swaps that one-shot pass for a cookie that is good for 12 hours and
   that only opens the live-browser route. A link to the browser cannot be spent on OpenClaw, and a
   link to OpenClaw cannot be spent on the browser.

Be clear-eyed about what a view pass is worth, though. It is not a peephole: it is a keyboard and
a mouse on a real browser running on your box, signed into whatever you signed it into. Treat it
as you would treat handing someone your laptop — which is why the only people who can get one are
members of the organization that owns the agent.

Everything behind the scenes — the VNC server, the WebSocket bridge, the browser's own debugging
port — listens on the box's loopback interface only. Nothing is reachable from the internet
except through your box's normal HTTPS address, after that check.

## The same screen, from inside OpenClaw

OpenClaw's own sidebar has a **Systems** entry. It used to say the machine had not reported a
desktop. It now shows one: the same 1280x800 screen the Screen page shows, with the same Chrome
on it. Pick the machine in the list and the desktop appears in the page. Watch it, click in it,
type in it.

One screen, two doors. What you do in Systems shows up in the Screen page and the other way
round, and two people with both open are sharing one mouse. Screen is one click from the agent
in your console; Systems is already in front of you when you are talking to the agent in its own
UI.

It gives the agent nothing it did not have. OpenClaw can screenshot a desktop and click around
it only when it started that desktop itself. This one is the browser's screen, attached from
outside, and OpenClaw refuses to drive it. The agent still works the page through the browser
tool.

The same box's Systems tab before and after this landed.

## Screen in the agent's pages

The Screen page used to be a front door ("Opening the browser") that then left for noVNC's own page,
with no header or sidebar. Now the live view is in the page:

- The page loads noVNC's client from the agent itself (`/__cc/novnc/core/rfb.js`) and connects to the
  same WebSocket bridge (`/__cc/novnc/websockify`). Both are behind Caddy's view check
  (`/__cc/verify-view`), exactly as noVNC's own page was. Nothing is framed, so `X-Frame-Options: DENY`
  and the refusal of framed requests stay as they were, and the Ansible role did not change.
- A ticket from the console's Screen button (`#t=...`) is swapped for the view pass first, as before.
  With no ticket (the sidebar, an old link, a reload) the page simply tries to load the client: if
  Caddy refuses it, the browser is not signed in.
- **Watch only** is noVNC's own `viewOnly` switch.
- The page's address bar from the design was left out: the agent has no cheap way to know which
  site its browser shows.

## Gotchas

- **The box refuses to be framed now.** `/__cc/browser` answers `X-Frame-Options: DENY`, and a framed
  navigation is not admitted at `/__cc/verify-view`. A box updated to this vm-agent cannot be shown
  inside any page, the console included; a box still on the older one can, but the console no
  longer tries.
- **One window, one watcher's worth of bandwidth.** Several people can open the view at once and
  all of them drive the same window. That is occasionally useful and usually confusing.
- **The cap follows the box's size.** The browser may use 42% of the box's memory before it is
  slowed into swap and 54% before it is stopped: 1.6 GB and 2 GB on a 4 GB box, 3.2 GB and 4.1 GB on
  an 8 GB one. At the first limit browser steps take seconds instead of a fraction of one; far past
  it they fail with OpenClaw's own timeouts (20 s for a screenshot, 60 s for other actions) and the
  agent carries on. Long research across many sites wants the 8 GB box.
- **It is capped, on purpose.** Measured on a real CX23 with two pages open: Chrome's processes
  report about 1.5 GB of resident memory between them (shared pages counted more than once, so
  the true figure is lower), the X and VNC side another ~220 MB, and OpenClaw ~550 MB. A browser's
  appetite is set by whatever page you open, and it shares the box with your agent, so the
  browser is given a hard ceiling and the box is given swap. If you open enough tabs, the browser
  is what stops — the agent keeps answering, and the view comes back on its own. Whether the
  smallest box should simply be bigger is a separate question, and an open one.
- **The browser restarts with the box.** After a reboot the view will not reconnect on its own;
  press Reconnect.
- **Screenshots of a tab that is not in front.** The browser has a window, and Chrome stops answering
  screenshot requests for a tab once another tab is in front of it. The agent's `browser` tool is
  covered: a hook keeps every tab drawing while a screenshot is taken, without switching tabs.
  `openclaw browser screenshot` on the command line is not, so run `openclaw browser focus <tab>`
  first. See [the operator note](../../../../docs/ops/t-browsershot-background-tab-screenshots.md).
- **A stopped OpenClaw does not stop the browser.** The two are separate services. Stopping
  OpenClaw stops the agent answering; the browser window stays as you left it.
- **A stopped browser empties the Systems tab.** The desktop OpenClaw shows there is the
  browser's screen. Stop browser-stream and Systems goes back to "no desktop available", even
  though the agent is fine.

## How it works

```
console (controlclaw.com): Screen, inside the click
  └─ new tab → https://<handle>.<domain>/__cc/open#i=<60s open intent>
        │  box page binds the tab, then POSTs to the firewall's /__cc/open
        │  firewall: enrolled browser (or a code) → 303 https://<handle>.<domain>/__cc/browser#t=<ticket>
        │  vm-agent: POST /__cc/view-session  → __Secure-cc_view cookie (12h, Path=/__cc/novnc)
        ▼
     the Screen page imports /__cc/novnc/core/rfb.js and opens wss://…/__cc/novnc/websockify
        │  Caddy: forward_auth → vm-agent /__cc/verify-view, then strip /__cc/novnc
        ▼
     websockify 127.0.0.1:6080 ──▶ x11vnc 127.0.0.1:5900 ──▶ Xvfb :1 (1280x800)
                                     (no password)                │
                                                        Google Chrome (headful)
                                                                  │  CDP 127.0.0.1:9222
                                                            OpenClaw gateway
                                                                  │  desktop.host
                                                                  ▼
                                   x11vnc 127.0.0.1:5901 (VncAuth) ──▶ the same Xvfb :1
```

- **Ticket**: EdDSA JWT signed by the org's firewall with its box key, `{ iss: "fw:<id>", vmId,
  purpose: "browser-view", c, deviceId, jti, exp: 60s }`, bound to this browser through `c` (see
  [Devices](devices.md)). The console asks for it with `openAgentBrowser` in
  `app/(vm)/rpc/vm.rpc.ts`, gated on the `openAgent` permission, so a read-only member can use it;
  that returns an open intent, not the ticket. The distinct `purpose` is what stops a view ticket
  being spent at `/__cc/session`, and vice versa. A ticket the control plane signs is refused.
- **View cookie**: `__Secure-cc_view`, HS256 with the same per-box secret as the OpenClaw
  session, stamped `aud: "view"` so neither cookie is accepted in the other's place.
  `Path=/__cc/novnc` and `SameSite=None` — `__Host-` is not an option, because that prefix
  requires `Path=/` and a cookie that breaks the prefix rules is silently never stored at all.
  Not `Partitioned`, which is moot now that the view is always top-level. `SameSite=None` is kept
  for boxes whose console still framed them; it can become `Lax` once no box runs a vm-agent from
  before the new-tab change.
- **Origin check**: `SameSite=None` means a browser attaches the view cookie to requests *any*
  page makes, and `frame-ancestors` does not cover WebSockets — neither Caddy nor websockify
  looks at the Origin. So `/__cc/verify-view` refuses a request whose `Origin` is not the box's own
  (the console's too, since it no longer frames the view). Without it, an attacker page visited by someone with a live view session could
  open `wss://<handle>.<domain>/__cc/novnc/websockify` and get keyboard and mouse on
  the agent's Chrome. A browser always sends `Origin` on a WebSocket handshake and on every
  CORS-mode fetch; an absent one is a plain navigation, or a client with no cookie to steal.
  `Sec-Fetch-Site: cross-site` is refused too, independently — nothing legitimate reaches this
  route cross-site, and that check still holds if the origin list is ever wrong.
- **Framing**: none. `/__cc/browser` and the `/__cc/verify-view` denial are `X-Frame-Options: DENY`,
  and `@controlclaw/origin-guard` no longer has a framed-navigation exception
  (docs/plans/browser-enrollment.md §9, step 1). The console opens the view with
  `OpenScreenButton` (`app/(agents)/components/`), which opens the tab inside the click and then
  points it at the link `openAgentBrowser` returns.
- **OpenClaw**: `browser.attachOnly` with `profiles.openclaw.cdpUrl = http://127.0.0.1:9222`. The
  `cdpUrl` is set on the profile and not only at the top level, because the top-level value
  reaches the default profile through a fallback that any persisted profile beats silently.
  `attachOnly` is the only thing stopping OpenClaw launching its own invisible Chrome when CDP is
  briefly unreachable.
- **Playwright is aliased to patchright.** OpenClaw attaches with
  `playwright-core`'s `chromium.connectOverCDP`, and Playwright announces itself on the wire:
  measured with a proxy in front of CDP, the attach sends `Runtime.enable` three times, which is
  the single best-known automation tell. `patchright-core` is the same Playwright release with
  that removed; it ships the same files and the same `exports` map, and OpenClaw loads
  Playwright with a plain runtime `require("playwright-core")`, so the role installs
  patchright-core under `/opt/controlclaw/patchright` and symlinks it over OpenClaw's
  `node_modules/playwright-core`. No OpenClaw code is patched. With the alias in place the same
  attach sends `Runtime.enable` zero times. Two consequences worth knowing: the pinned
  patchright version has to match the `playwright-core` version OpenClaw depends on, and
  patchright evaluates in an isolated world, so `openclaw browser evaluate` reads the DOM but not
  the page's own JS globals. On a version mismatch the role **skips the alias and says so** rather
  than failing: `openclaw@latest` is unpinned and patchright does not publish a build for every
  Playwright release, so a hard stop would take whole boxes down — no gateway, no Caddy, no ready
  signal — over a fingerprint. The box keeps working on stock Playwright until
  `patchright_version` is bumped.
- **The Chrome flags are chosen for what a bot check reads.** What is missing matters most:
  no `--headless` and no `--enable-automation`, which is why `navigator.webdriver` is false and
  the user agent carries no `HeadlessChrome`. Those two flags and
  `--disable-blink-features=AutomationControlled` are the whole of it; nothing else in the list
  touches that property.
  `--disable-blink-features=AutomationControlled`, the flag every stealth guide reaches for, is
  deliberately **not** there: it changes nothing we need, and Chrome answers it with a permanent
  yellow "unsupported command-line flag" bar across the window the customer is watching. Measured
  on a box — with the flag, the bar; without it, no bar and the same clean result.
  `--enable-unsafe-swiftshader` puts WebGL back: Chrome stopped falling back to software GL on
  its own, and a GPU-less box answering "no WebGL context" is a louder signal than a software
  renderer is — at the cost of a WebGL-heavy page now rasterizing on the CPU inside the unit's
  `MemoryMax` instead of failing cheaply. `--lang=en-US` pins the language list instead of
  letting it follow the image's locale; it does not make the box look local, and en-US on a UTC
  clock behind a German IP is a mismatch nothing here pretends to fix.
  `--hide-crash-restore-bubble` keeps the "Chrome didn't shut down correctly" panel off the
  screen after the role restarts the browser. A debugging *pipe* would be quieter still than
  a port, but OpenClaw is configured with a `cdpUrl`, so a port is what it can attach to — and the
  port costs nothing here: `navigator.webdriver` stays false either way. The provisioning-time
  assertion that already refuses `--no-sandbox` now refuses a missing
  `AutomationControlled` flag and a stray `--headless` or `--enable-automation` too, and the role
  restarts `browser-stream` when the script changes or when the running Chrome's flags are stale —
  `copy` reports "changed" only once, so keying the restart on that alone would strand a box whose
  provision was interrupted between writing the script and restarting the service.
- **The renderer is sandboxed and that is checked, not assumed.** No `--no-sandbox`: this
  browser parses whatever page an LLM decides to open, as the user that owns the gateway token
  and your saved logins. Ubuntu 24.04 refuses unprivileged user namespaces to a binary with no
  AppArmor profile granting `userns` — the usual reason that flag gets added — so the role
  installs the profile Chrome's own package ships for it and asserts the setuid helper is intact
  as the second layer. `browser-stream.sh` then reads a live renderer's user namespace and
  `Seccomp:` state from the kernel and refuses to start the VNC server if neither says confined.
  A sandbox escape is still a box compromise; see `docs/security-design.md`.
- **Certificates on a secured box**: Chrome ignores `/etc/ssl/certs`, so `cc-install-ca` also
  imports the org firewall's CA into Chrome's NSS database and restarts the browser — NSS reads
  trust once, at start. It imports into **both** `~/.pki/nssdb` and `~/.local/share/pki/nssdb`:
  Chrome 153 creates and reads the second, and which one a box ends up on otherwise depends on
  whether Chrome happened to run before the CA arrived. It did — `browser-stream` starts earlier
  in the play — so a single-path import would have put the CA in a database Chrome never opens
  and shown a certificate warning on every page.
- **Chrome comes from Google's apt repository**, not a downloaded `.deb`. The `.deb` declares
  `libasound2 (>= 1.0.17)`, and Ubuntu 24.04 renamed that package to `libasound2t64`. The rename
  carries a versioned `Provides:` that apt resolves and plain dpkg does not, so installing the
  `.deb` fails outright — which is why the browser stack had never actually run on a box.
- **The OpenClaw config is patched with JSON fragments that start with a comma.** That is not
  style: Ansible runs a literal_eval over a templated result, so a fragment that merely looks
  like a dict comes back as a real dict and renders as Python, which `config patch` rejects. The
  task is `no_log` (its command carries the gateway token), so it fails silently — an assertion
  after it reads the file back and says what is missing.

Files: `rust/bins/vm-agent/src/boxside/access.rs`, `rust/bins/vm-agent/src/boxside/session.rs`,
`app/(agents)/components/AgentBrowserPanel.tsx`, `app/(agents)/components/AgentBrowserPage.tsx`,
`app/(vm)/rpc/vm.rpc.ts`. On the box: `roles/controlclaw/tasks/browser-stream.yml`,
`roles/controlclaw/files/browser-stream.sh`, `roles/controlclaw/tasks/openclaw.yml`,
`roles/controlclaw/tasks/openclaw-egress.yml`, `roles/controlclaw/templates/Caddyfile.j2`.
Related: [`agent-access.md`](agent-access.md), [`openclaw-service.md`](openclaw-service.md).
