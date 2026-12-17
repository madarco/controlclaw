# The console tour

The first time an owner reaches the console after [onboarding](onboarding.md), a five-step
walkthrough runs over the real page. It exists because their box is not ready yet: provisioning
takes three to five minutes, the provisioning screen now hands over after fifteen seconds, and
those minutes are better spent showing what they just bought than watching a spinner.

## What the person sees

Each step dims the page, cuts a hole around one real element and puts a card next to it. Skip is
on every step.

Before a step shows, the page scrolls so the element is on screen: centred when it fits, top
edge just under the header when it does not. The card goes on the step's preferred side if there
is room, then on any other side that has room. When the element is taller than the screen, or no
side has room (a long Recent activity list on a laptop, most steps on a phone), the card is pinned
to the bottom of the screen, full width on a phone, and the highlight covers only the part of the
element above it.

1. **Your agent**: the Overview's Agents section, where the new agent's card shows its setup
   ("Installing: …"). Their own server running OpenClaw, still installing. The section is drawn for
   every owner, with the New agent tile when there is no agent yet, so it is there while the first
   box builds; if it is missing the card is centred, as for any step.
2. **The firewall in front of it**: the card at the bottom of the sidebar. Every request is
   checked by an AI Firewall on a dedicated server.
3. **AI tokens included**: the AI models nav item. The plan includes some AI tokens; their own
   subscription gives extra usage. The card links to `/settings/ai-models` in a new tab.
4. **Channels**: the Channels nav item (`/dashboard/inbound`). Configure a channel to talk with
   the agent.
5. **Nearly there**: back on the Overview, pointed at the page's "?" in the header. The server is
   still being built, and the "?" on each page has more. The tour ends here, on the Overview (owner,
   2026-11-19; it used to end on `/dashboard/agents`). Where the page has no "?" for the person's
   role, the card is centred.

The body text of these five steps is the owner's own wording. Keep it as it is.

All five steps are on `/dashboard`. The tour is mounted on the shell rather than on a page, so a step
whose button changes page (`next.href`) still works, and the tour stays quiet on the AI models page
step 3 links to.

The tour does not switch the included tokens on. A new organization gets them by itself when its
firewall first reports (see [included AI tokens](included-ai-tokens.md)); the tour only points at
the page.

## How it is wired

| Piece                                    | Where                                                                |
| ---------------------------------------- | -------------------------------------------------------------------- |
| Step copy and anchors                    | `app/(tour)/lib/tour-steps.ts`                                       |
| Controller (current step, advance, skip) | `app/(tour)/components/ConsoleTour.tsx`                              |
| Dim, cutout, scrolling, tracking         | `app/(tour)/components/TourSpotlight.tsx`                            |
| Which side the card goes on (pure)       | `app/(tour)/lib/tour-placement.ts` (+ `.test.ts`)                    |
| Persistence                              | `app/(tour)/lib/tour.rpc.ts` → `lib/user-preferences.ts`             |
| Mounting                                 | `ConsoleLayout` reads the flag, `ConsoleShell` renders the component |
| Demo                                     | `/demo/tour`                                                         |

Progress lives on `user.preferences.tour` (`{ step, completedAt? }`), per user rather than per
org, so an invited member gets their own tour later and a reload resumes mid-way instead of
restarting. `ConsoleLayout` reads it server-side and passes an index down, so there is no flash of
overlay on first paint. Writes are fire-and-forget: a failed one only means the tour shows again.

Anchors are `data-tour="…"` attributes on elements that already existed: the Overview's Agents
section (`overview-agents`, also used by the page help), the sidebar's firewall slot, a `tourId` on a `ConsoleNavItem` (AI models, Channels), and
the agent grid.

**Old progress.** Until October 2026 the tour had a Recent activity step in third place. A stored
index is passed through `resumeTourStep`, which clamps it to the steps there are now (anything
past the end resumes at the last step, anything that is not a whole number starts again). Someone
who stopped on the old step 3 resumes on AI models.

## Gotchas

- **The overlay is portalled to `document.body`.** The console shell's outer grid is
  `overflow-hidden`, so a full-viewport overlay nested inside it would be clipped.
- **A missing anchor is normal, not an error.** Below `md` the sidebar is hidden, so three of the
  five anchors do not exist. The card then renders centred over a plain dim. Every step has to
  read without its anchor for that reason.
- **The position is tracked on a rAF loop**, not scroll/resize listeners: the anchored element can
  move for reasons neither event fires for (a poll re-rendering a sibling, a smooth scroll
  settling). The card stays hidden until the element has held still for a few frames, so it does
  not chase the scroll.
- **Only the nearest scroll container is scrolled.** In the console that is `<main>`.
  `scrollIntoView` would also scroll the page, which the consent banner makes scrollable (it pads
  `body`), and that pushes the console header off the top.
- **Fixed bars count as lost room.** The consent banner (fixed, `z-50`, above the tour overlay)
  would otherwise cover a card pinned to the bottom. Fixed or sticky bars along the bottom and
  sides of the viewport are measured every frame and the card is kept clear of them.
- **Seeded users have already "seen" it.** `lib/db/seed.ts` sets `completedAt` on every `test-%`
  user, otherwise the overlay would sit on top of every e2e spec that opens the console.
- **The firewall is still `starting` while the tour runs**, so the sidebar shows
  `FirewallInactiveCard`, not the usage meter — the anchor wraps both, and step 2's copy has to
  work either way. On a real box the proxy finishes first and the card flips to the meter partway
  through the tour.
- Only owners get it today, matching the onboarding gate in `app/(dashboard)/dashboard/layout.tsx`.

## Replaying it

```sql
UPDATE "user" SET preferences = NULL WHERE email = 'you@example.com';
```

Then open `/dashboard`. To jump to one step, set `preferences` to
`{"tour": {"step": 3}}`. `/demo/tour` plays every step on one page without touching the database,
over a console built from the real components: `?org=starting` (the default: one agent still
being set up, what a new owner sees), `?org=filled` (several agents, a full feed), `?org=tall` (an
activity card taller than the screen) or `?org=empty`, and `?step=0`–`4`.

## Page help: the "?" button

Each main console page has a "?" button at the start of its header's action row ("Help for this
page"). It plays a short spotlight tour of that page, three or four steps, whenever someone wants
it. It never opens by itself, and nothing about it is stored: not whether it was opened, not how
far someone got. Escape or Close ends it, and moving to another page closes it.

It uses the same overlay as the first-run tour (`TourSpotlight`, `tour-placement.ts`) and the same
card (`TourCard`), with Close, Back and Next instead of Skip tour.

| Piece                                     | Where                                                         |
| ----------------------------------------- | ------------------------------------------------------------- |
| Steps per page (pure data)                | `app/(tour)/lib/page-help-steps.ts` (+ `.test.ts`)            |
| Provider, overlay and the "?" button      | `app/(tour)/components/PageHelp.tsx`                          |
| Mounting                                  | `ConsoleShell` wraps the console in `PageHelpProvider`        |
| The button in a header                    | `PageHead` renders `PageHelpButton`; Activity places it itself |
| Page state (feature off or on)            | `<PageHelpState>` in `PageHelp.tsx`                           |
| Demo                                      | `/demo/page-help` (`?page=`, `?role=`, `?state=`, `?missing=1`) |

Pages with help today: Overview, Agents, an agent's page, Firewall, Security rules, Activity,
Integrations, Channels, AI models, Brain and Team chat.

**Before a feature is set up.** Brain and Team chat show other steps while there is nothing to use
yet: what the feature does and what reaches ControlClaw. The page reports its
state with `<PageHelpState state="off" />` (Brain also has `plan`, when the plan does not allow
it, and both have `on`), and a step with `state` set shows only in that state. A page that reports
no state gets none of those steps.

**Roles.** A page's entry can name the permission needed to open it (`permission`), and a role
without it gets no help there. A step can be `onlyWith` a permission, for a step that points at a
control (Bulk create, Brain's Open, Doctor's repair), or `onlyWithout` it, for the read-only
version a member sees instead (Waiting for you, Doctor, the agent page's tabs). A member never gets a step that points at a
control they cannot use.

**Missing anchors.** As with the first-run tour, a step whose anchor is not on the page shows its
card centred: the sidebar on a phone, a channel with nobody waiting for approval, the Overview tab
of the Firewall while Settings is open. Every body has to make sense without the highlight, so the
copy names the thing it is about rather than saying "this card" or "here".

### Adding a page

1. Put `data-tour="<anchor>"` on elements the page already renders. `Sec`, `Card`, `StatusHero`
   and the sidebar nav (`tourId`) take one; `AnchorTabs` writes `tab-<id>` on every tab.
2. Add an entry to `PAGE_HELP`: the route (`[id]` stands for one path segment), an icon, the
   page's `permission` if it has a `requirePagePermission`, and three or four steps.
3. If the page does not use `PageHead`, put `<PageHelpButton />` in its header.
4. Run the unit tests. They check that every role that can open the page gets three or four
   steps in each state (two where the owner chose two: Brain before it exists, Team chat off, a
   member on Agents), that each body is at most 25 words and two sentences,
   and that each anchor is set somewhere in the app.

Write each body as what the person can do there, not what the section is: lead with the action,
one idea per sentence, about 15 words. Don't repeat the title. Titles match the label on screen.
Check the text with the ux-writing, unslop and writing-guidelines skills.
