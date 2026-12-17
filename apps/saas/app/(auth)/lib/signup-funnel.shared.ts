/**
 * The steps of the sign-up funnel (`docs/features/signup-funnel.md`), shared by the recorder, the
 * page-view beacon and the admin pages.
 *
 * The main line is ranked: a journey's `furthest_step` is the highest one it reached, and the
 * Funnel page counts them in this order. Every other step is a side step: a check, a branch, a
 * page or a part of the tour. It shows on the timeline and in the path split, and moves
 * `last_step` but never `furthest_step`.
 */

export const MAIN_STEPS = [
  "register_viewed",
  "signup_submitted",
  "account_created",
  "agent_configured",
  "plan_selected",
  "checkout_started",
  "checkout_completed",
  "agent_requested",
  "agent_created",
  "agent_ready",
] as const;

export const SIDE_STEPS = [
  "bot_check",
  "challenged",
  "turnstile",
  "signup_refused",
  "email_link_sent",
  "email_link_opened",
  "email_link_used",
  "verification_email_sent",
  "email_verified",
  "onboarding_step_viewed",
  "recovery_key_saved",
  "checkout_returned",
  "card_reuse_detected",
  "card_reuse_confirmed",
  "card_reuse_cancelled",
  "first_message",
  "tour_started",
  "tour_step",
  "tour_finished",
  "tour_skipped",
] as const;

export type MainStep = (typeof MAIN_STEPS)[number];
export type SideStep = (typeof SIDE_STEPS)[number];
export type SignupStep = MainStep | SideStep;

/** 1 for the first main step, 0 for side steps. */
export function stepRank(step: string): number {
  return (MAIN_STEPS as readonly string[]).indexOf(step) + 1;
}

export function isSignupStep(step: string): step is SignupStep {
  return stepRank(step) > 0 || (SIDE_STEPS as readonly string[]).includes(step);
}

/** What the admin pages call each step. */
export const STEP_LABELS: Record<SignupStep, string> = {
  register_viewed: "Sign-up page opened",
  signup_submitted: "Sign-up sent",
  account_created: "Account created",
  agent_configured: "Agent configured",
  plan_selected: "Plan chosen",
  checkout_started: "Checkout opened",
  checkout_completed: "Payment confirmed",
  agent_requested: "Agent requested",
  agent_created: "Agent created",
  agent_ready: "Agent ready",
  bot_check: "Bot check",
  challenged: "Asked to confirm human",
  turnstile: "Turnstile",
  signup_refused: "Sign-up refused",
  email_link_sent: "Email link sent",
  email_link_opened: "Email link opened",
  email_link_used: "Email link used",
  verification_email_sent: "Verification email sent",
  email_verified: "Email verified",
  onboarding_step_viewed: "Onboarding step opened",
  recovery_key_saved: "Recovery key saved",
  checkout_returned: "Back from Checkout",
  card_reuse_detected: "Card already had a trial",
  card_reuse_confirmed: "Paid after card reuse",
  card_reuse_cancelled: "Cancelled after card reuse",
  first_message: "First agent run",
  tour_started: "Tour started",
  tour_step: "Tour step",
  tour_finished: "Tour finished",
  tour_skipped: "Tour skipped",
};

export function stepLabel(step: string): string {
  return isSignupStep(step) ? STEP_LABELS[step] : step;
}

/** A journey that has not reached `agent_ready` and has had no step for this long is stuck. */
export const STUCK_AFTER_MS = 60 * 60 * 1000;

export function isStuck(journey: { furthestStep: string; lastEventAt: Date | string }, now = new Date()): boolean {
  if (journey.furthestStep === "agent_ready") return false;
  return now.getTime() - new Date(journey.lastEventAt).getTime() > STUCK_AFTER_MS;
}

/** The first-party cookie that ties the steps before an account to the account made after them. */
export const JOURNEY_COOKIE = "cc_journey";
export const JOURNEY_COOKIE_MAX_AGE = 60 * 60 * 24 * 90;

export function isJourneyId(value: string | null | undefined): value is string {
  return !!value && /^[A-Za-z0-9_-]{16,64}$/.test(value);
}
