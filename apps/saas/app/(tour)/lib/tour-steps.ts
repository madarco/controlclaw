import { Bot, CircleHelp, MessageSquare, ShieldCheck, Sparkles } from "lucide-react";

/**
 * The console tour a new owner gets while their first box is still building. Pure data so the
 * demo page and the tests can render the same steps without a session.
 *
 * `anchor` is matched as `[data-tour="<anchor>"]`. When the element is missing or hidden (the
 * sidebar below `md`, a nav item a role cannot see) the card falls back to the middle of the
 * screen, so every step has to read on its own.
 */
export type TourStep = {
  id: string;
  /** Pathname this step belongs to; the tour is quiet everywhere else. */
  route: string;
  anchor: string;
  /** Preferred side for the card. Another side is used when this one has no room (see tour-placement.ts). */
  side: "top" | "right" | "bottom" | "left";
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  body: string;
  /** Optional secondary link, opened in a new tab so the tour is not lost. */
  cta?: { label: string; href: string };
  /** The primary button. `href` navigates before the next step is shown. */
  next: { label: string; href?: string };
};

export const TOUR_STEPS: TourStep[] = [
  {
    id: "agent",
    route: "/dashboard",
    // The Overview's Agents section, where the new agent's card shows its setup. It is drawn for
    // every owner (the New agent tile keeps it there with no agents), so it is on the page while the
    // first box is still building; without it the card falls back to the middle of the screen.
    anchor: "overview-agents",
    side: "top",
    icon: Bot,
    title: "Your agent",
    body: "Your own server running OpenClaw, on a dedicated server, still installing.",
    next: { label: "Next" },
  },
  {
    id: "firewall",
    route: "/dashboard",
    anchor: "firewall",
    side: "right",
    icon: ShieldCheck,
    title: "The firewall in front of it",
    body: "Every request is checked by an AI Firewall on a dedicated server.",
    next: { label: "Next" },
  },
  {
    id: "models",
    route: "/dashboard",
    anchor: "nav-model-providers",
    side: "right",
    icon: Sparkles,
    title: "AI tokens included",
    body: "Your plan includes some AI tokens; connect your own subscription for extra usage.",
    cta: { label: "AI models", href: "/settings/ai-models" },
    next: { label: "Next" },
  },
  {
    id: "channels",
    route: "/dashboard",
    anchor: "nav-channels",
    side: "right",
    icon: MessageSquare,
    title: "Channels",
    body: "Configure a channel to talk with your agent",
    next: { label: "Next" },
  },
  {
    // The tour ends where it started, on the Overview (owner, 2026-11-19), pointing at the page's "?".
    id: "wait",
    route: "/dashboard",
    anchor: "page-help",
    side: "bottom",
    icon: CircleHelp,
    title: "Nearly there",
    // The owner's own wording (docs/features/console-tour.md); it reads the same on the Overview.
    body: "Still building your server, click the ? icon on any page for more info",
    next: { label: "Got it" },
  },
];

/**
 * The index to resume at, from `user.preferences.tour.step`. The list has changed since some users
 * started it (the old five steps had Recent activity in third place), so a stored index is clamped
 * to the steps there are now rather than trusted: past the end resumes at the last step, and
 * anything that is not a whole number starts again at the first.
 */
export function resumeTourStep(stored: unknown): number {
  if (typeof stored !== "number" || !Number.isInteger(stored) || stored < 0) return 0;
  return Math.min(stored, TOUR_STEPS.length - 1);
}
