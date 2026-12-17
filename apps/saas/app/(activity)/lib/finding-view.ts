import type { FindingSession, SessionItem, SessionTurn } from "@/app/(mitm)/lib/log-review-session";

/**
 * Pure helpers behind the finding page (docs/features/ai-firewall-review.md#a-findings-page): what
 * the verdict card, "How it got there" and the follow-ups show, kept out of the components so the
 * demo, the page and the tests agree.
 */

/** Evidence lines the verdict card shows before "Show N more". */
export const EVIDENCE_SHOWN = 3;

/** A confidence (0 to 1) as a whole percentage, clamped. */
export function surePercent(confidence: number | null | undefined): number | null {
  if (confidence == null || !Number.isFinite(confidence)) return null;
  return Math.round(Math.min(1, Math.max(0, confidence)) * 100);
}

/** The investigation's own turn (turn 0), if it was kept. */
export function investigationTurn(session: FindingSession): SessionTurn | null {
  return session.turns.find((t) => t.kind === "investigation") ?? null;
}

/** The follow-up questions, in order. */
export function questionTurns(session: FindingSession): SessionTurn[] {
  return session.turns.filter((t) => t.kind === "question");
}

/** The investigation is still under way (the page polls and "How it got there" is open). */
export function investigationRunning(session: FindingSession): boolean {
  return session.status === "pending" || session.status === "running" || session.turns.some((t) => t.kind === "investigation" && t.status === "running");
}

/** Some turn is running: the page polls. */
export function sessionRunning(session: FindingSession): boolean {
  return investigationRunning(session) || session.turns.some((t) => t.status === "running");
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The grey line beside "How it got there": what the steps were, or how far it got. */
export function howMeta(items: readonly SessionItem[], running: boolean): string {
  const tools = items.filter((i) => i.type === "tool").length;
  const searches = items.filter((i) => i.type === "search").length;
  if (running) return tools + searches ? `${plural(tools + searches, "step", "steps")} so far` : "Starting";
  const parts = [tools ? plural(tools, "tool call", "tool calls") : null, searches ? plural(searches, "web search", "web searches") : null].filter(Boolean);
  return parts.length ? parts.join(" · ") : "No tool calls";
}

/** Which small icon a tool call gets. */
export type StepIcon = "globe" | "setup" | "requests" | "agents" | "history" | "tool";
export function stepIcon(toolName: string): StepIcon {
  if (toolName === "lookup_host") return "globe";
  if (toolName === "agent_setup") return "setup";
  if (toolName === "agent_requests") return "requests";
  if (toolName === "host_on_other_agents") return "agents";
  if (toolName === "earlier_findings") return "history";
  return "tool";
}

/** A Doctor session from this finding is waiting for its code or running: "Open Doctor" instead of "Ask Doctor". */
export function doctorActive(session: FindingSession): boolean {
  return session.doctor?.state === "proposed" || session.doctor?.state === "running";
}

/** The question "Ask Doctor to find the process" fills in under a follow-up answer. */
export function doctorHandoffQuestion(agent: string | null, hosts: readonly string[]): string {
  const where = hosts.length ? hosts.slice(0, 2).join(" and ") : "these hosts";
  return `Which process on ${agent ?? "the agent"} sends the requests to ${where}, and why?`;
}

/** The Ask Doctor dialog's line on the notes, as the code message will name them. */
export function notesLine(notes: { chars: number; fingerprint: string } | null): string | null {
  if (!notes) return null;
  const size = notes.chars >= 1000 ? `${(notes.chars / 1000).toFixed(1)}k characters` : `${notes.chars} characters`;
  return `${size}, ${notes.fingerprint}`;
}
