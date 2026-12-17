import type { TemplateTodoItem } from "@/app/(templates)/lib/template-run.schema";

/**
 * The setup wizard on the Overview and an agent's Home tab (docs/features/overview.md): what is
 * still to set up on an agent, one step at a time. The steps are the agent's template to-dos plus
 * three checks the console makes for every agent: a working AI model, a channel, and Google
 * (optional). A check is left out when the template already has the same item.
 *
 * Pure, so the server builds the list for the page and the agent page can build it again when its
 * Template tab changes a to-do.
 */

export type SetupStepIcon = "model" | "channel" | "google" | "meetings" | "mailbox" | "phone" | "secret" | "files" | "rules" | "restart" | "apps" | "step";

export type SetupStep = {
  id: string;
  title: string;
  /** One line on why. */
  why: string | null;
  /** Where it is done. Items with no page of their own go to the agent's Template tab. */
  href: string;
  /** The button's words: the page it opens. */
  action: string;
  icon: SetupStepIcon;
  required: boolean;
  done: boolean;
  /** The console cannot tell whether it is done, so an owner or admin marks it (a template to-do). */
  manual: boolean;
};

/** What the console knows about one agent, for its steps. */
export type SetupFacts = {
  vmId: string;
  name: string;
  /**
   * `ok`: a primary model answers. `applying`: one is still being sent to the agent. `none`: no
   * model. `failing`: an open problem says the model stopped working (`modelProblem`).
   */
  model: "ok" | "applying" | "none" | "failing";
  /** The open problem's sentence, with `failing`. */
  modelProblem: string | null;
  channel: boolean;
  google: boolean;
  /** The template's to-do list (`AgentTemplateView.todo`), empty without a template. */
  todo: TemplateTodoItem[];
};

/** The button and icon for each template destination (`system-templates.ts` `TODO_PAGES`). */
const GO: Record<string, { action: string; icon: SetupStepIcon }> = {
  "connect-channel": { action: "Open Channels", icon: "channel" },
  "connect-google": { action: "Open Google", icon: "google" },
  "turn-on-meetings": { action: "Open Meetings", icon: "meetings" },
  "meet-sign-in": { action: "Open Meetings", icon: "meetings" },
  "add-secret": { action: "Open Secrets", icon: "secret" },
  "add-mailbox": { action: "Open AgentMail", icon: "mailbox" },
  "phone-number": { action: "Open Phone", icon: "phone" },
  "company-domain-rule": { action: "Open Internet access", icon: "rules" },
  "email-rules": { action: "Open Email rules", icon: "rules" },
  files: { action: "Open Files", icon: "files" },
  "connect-app": { action: "Open Integrations", icon: "apps" },
};

/** The open problems that mean an agent's model stopped working (docs/features/problems.md). */
export const MODEL_PROBLEM_KINDS: readonly string[] = ["model_key_refused", "model_no_credit", "model_signin_failed"];

export function buildSetupSteps(facts: SetupFacts): SetupStep[] {
  const agent = `/dashboard/agents/${facts.vmId}`;
  const fromTemplate = new Set(facts.todo.map((item) => item.go).filter(Boolean));
  const steps: SetupStep[] = [];
  steps.push(
    facts.model === "failing"
      ? { id: "_model", title: "Fix the AI model", why: facts.modelProblem, href: `${agent}#model`, action: "Open Model", icon: "model", required: true, done: false, manual: false }
      : {
          id: "_model",
          title: "Choose an AI model",
          why: "Your agent needs one to answer messages.",
          href: `${agent}#model`,
          action: "Open Model",
          icon: "model",
          required: true,
          // A model on its way counts: the card says "Applying model…" and nobody has to act.
          done: facts.model !== "none",
          manual: false,
        },
  );
  if (!fromTemplate.has("connect-channel"))
    steps.push({ id: "_channel", title: "Connect a channel", why: "People can message your agent on Telegram, WhatsApp or Slack.", href: `${agent}/channels`, action: "Open Channels", icon: "channel", required: true, done: facts.channel, manual: false });
  for (const item of facts.todo) {
    // "An owner has to confirm" items are answered on the Template tab, with its own buttons.
    if (item.id.startsWith("_confirm-")) continue;
    const go = item.go ? GO[item.go] : undefined;
    steps.push({
      id: item.id,
      title: item.label,
      why: item.why,
      href: item.href ?? `${agent}#template`,
      action: go?.action ?? (item.href ? "Open page" : "Open Template"),
      icon: go?.icon ?? (item.id === "_restart" ? "restart" : "step"),
      required: item.required,
      done: item.done,
      manual: item.manual,
    });
  }
  if (!fromTemplate.has("connect-google"))
    steps.push({ id: "_google", title: "Connect Google", why: "Your agent can use your calendar, mail and Drive.", href: "/dashboard/integrations/google", action: "Open Google", icon: "google", required: false, done: facts.google, manual: false });
  // Required first, each group in its own order.
  return [...steps.filter((s) => s.required), ...steps.filter((s) => !s.required)];
}

/** Whether an agent still has a required step to do. The Overview shows the wizard only then. */
export function hasRequiredLeft(steps: readonly SetupStep[]): boolean {
  return steps.some((s) => s.required && !s.done);
}

/** The next step: the first not done and not skipped. `number` counts from 1 in the whole list. */
export function nextSetupStep(steps: readonly SetupStep[], skipped: ReadonlySet<string>): { step: SetupStep; number: number; total: number } | null {
  const index = steps.findIndex((s) => !s.done && !skipped.has(s.id));
  return index < 0 ? null : { step: steps[index], number: index + 1, total: steps.length };
}

/**
 * The cookie that keeps the steps skipped on one agent, in this browser. A cookie and not
 * `localStorage` so the server leaves a skipped step out of the first paint.
 */
export function setupSkipCookie(vmId: string): string {
  return `cc_setup_skip_${vmId}`;
}

/**
 * A skipped step. `until` (seconds since 1970): a required step comes back after a week. An
 * optional one has none: it stays skipped as long as the cookie lasts.
 */
export type SetupSkip = { id: string; until: number | null };

/** "Skip for now" on a required step lasts a week. */
export const SETUP_SKIP_SECONDS = 7 * 24 * 60 * 60;
/** The cookie itself, which holds the optional steps skipped for good. */
export const SETUP_SKIP_COOKIE_SECONDS = 365 * 24 * 60 * 60;

/** Well under a browser's 4 KB per cookie, with long bundle to-do ids. */
const MAX_SKIPS = 20;

export function skipStep(skips: readonly SetupSkip[], step: Pick<SetupStep, "id" | "required">, now = new Date()): SetupSkip[] {
  const until = step.required ? Math.floor(now.getTime() / 1000) + SETUP_SKIP_SECONDS : null;
  return [...skips.filter((s) => s.id !== step.id), { id: step.id, until }].slice(-MAX_SKIPS);
}

/** The skips still in force. Reads a value that was decoded already (Next's `cookies()`) or not. */
export function parseSetupSkips(value: string | null | undefined, now = new Date()): SetupSkip[] {
  if (!value) return [];
  let text = value;
  try {
    text = decodeURIComponent(value);
  } catch {
    /* decoded already */
  }
  const seconds = now.getTime() / 1000;
  return text
    .split(",")
    .slice(-MAX_SKIPS)
    .flatMap((entry): SetupSkip[] => {
      const [id, until] = entry.split("~");
      if (!id) return [];
      const at = until ? Number(until) : null;
      if (at !== null && !(at > seconds)) return [];
      return [{ id, until: at }];
    });
}

export function formatSetupSkips(skips: readonly SetupSkip[]): string {
  return encodeURIComponent(skips.slice(-MAX_SKIPS).map((s) => (s.until ? `${s.id}~${s.until}` : s.id)).join(","));
}
