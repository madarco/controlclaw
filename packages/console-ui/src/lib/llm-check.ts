/**
 * `llm.check` (rust/bins/mitm-agent/src/channels/llm/mod.rs, `check`): the firewall tries one model
 * key or sign-in at its provider and answers with what the provider said. The console (AI models,
 * an agent's Model tab) and a standalone firewall's panel (Settings → AI model keys) both turn that
 * answer into one line with the words here.
 */

import type { StatusPillTone } from "../kit/StatusPill";

/** The firewall's answer, as `data` of the `llm.check` command. A firewall older than the check sends none of it. */
export type LlmCheckData = {
  known?: boolean;
  result?: "ok" | "limited" | "refused" | "unverified" | "error" | "unreachable" | "unchecked" | "unknown";
  httpStatus?: number;
  message?: string;
};

/** What a check came to: the firewall's results, and the ones only the control plane can tell. */
export type LlmCheckResult = NonNullable<LlmCheckData["result"]> | "outdated" | "no_firewall" | "timeout";

export type LlmCheckLine = { result: LlmCheckResult; tone: StatusPillTone; text: string };

/** A sentence from the provider, trimmed to fit a line. */
function said(message: string | undefined): string {
  const m = (message ?? "").replace(/\s+/g, " ").trim();
  if (!m) return "";
  const cut = m.length > 160 ? `${m.slice(0, 157)}…` : m;
  // One full stop at the end, whatever the provider sent.
  return /[.!?…]$/.test(cut) ? cut : `${cut}.`;
}

/**
 * The line for a check. `signIn` is a subscription sign-in (ChatGPT), whose fix is to sign in again;
 * anything else is a key or a token, whose fix is a new one.
 */
export function llmCheckLine(data: LlmCheckData | "no_firewall" | "timeout", opts: { provider: string; signIn: boolean }): LlmCheckLine {
  const { provider, signIn } = opts;
  const what = signIn ? "sign-in" : "key";
  const d: LlmCheckData = typeof data === "string" ? {} : data;
  const result: LlmCheckResult = typeof data === "string" ? data : d.known === undefined ? "outdated" : d.known === false ? "unknown" : (d.result ?? "error");
  const line = (tone: StatusPillTone, text: string): LlmCheckLine => ({ result, tone, text });
  const why = said(d.message);
  switch (result) {
    case "ok":
      return line("allow", `It works. ${provider} accepted the ${what} just now.`);
    case "limited":
      return line("ask", `It works, but ${provider} says you’ve reached your usage limit for now.`);
    case "refused":
      return line("block", `${provider} refused the ${what}.${why ? ` ${provider} said: ${why}` : ""} ${signIn ? "Sign in again." : "Replace the key."}`);
    // A 403 that does not say the key is bad: a key restricted to some permissions, or a Google key
    // whose API is off, can't list the models and still works for chat.
    case "unverified":
      return line("muted", `${provider} didn’t let your firewall check this ${what}, but didn’t say it’s invalid.${why ? ` ${provider} said: ${why}` : ""} It may still work. You don’t need to change anything.`);
    case "error":
      return line("ask", `${provider} answered with an error${d.httpStatus ? ` (HTTP ${d.httpStatus})` : ""}${why ? `: ${why}` : "."} Try again in a few minutes.`);
    case "unreachable":
      return line("ask", `Your firewall couldn’t reach ${provider}. Try again in a few minutes.`);
    case "unchecked":
      return line("muted", `Your firewall can’t check this ${what}.`);
    case "unknown":
      return line("block", `Your firewall doesn’t have this ${what}. ${signIn ? "Sign in again." : "Add the key again."}`);
    case "outdated":
      return line("muted", "Your firewall’s software is too old for this check. Update the firewall.");
    case "no_firewall":
      return line("ask", "Your firewall is offline, so it can’t run the check.");
    case "timeout":
      return line("ask", "Your firewall didn’t answer in time. Try again.");
  }
}
