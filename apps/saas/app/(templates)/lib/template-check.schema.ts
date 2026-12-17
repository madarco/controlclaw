import { z } from "zod";

/**
 * Testing an agent after a template was applied (docs/features/agent-templates.md, "Testing an
 * agent"). The test runs on the organization's firewall; this is what the console is told about it
 * and what it shows. The words a report is written in stay on the firewall: here a finding is a
 * command from a fixed list, a step of the agent's template or none, and one of three statuses.
 */

/** As the firewall has them (rust/bins/mitm-agent/src/integrations/doctor/tplcheck.rs). */
export const CHECK_PROBES = ["state", "readme", "steps", "verify", "health", "model", "plugins", "skills", "config", "file", "tool", "schedule"] as const;
export type CheckProbe = (typeof CHECK_PROBES)[number];
export const CHECK_VERDICTS = ["works", "works-with-notes", "needs-attention"] as const;
export type CheckVerdict = (typeof CHECK_VERDICTS)[number];
export const CHECK_STATES = ["queued", "running", "done", "unreadable", "stopped", "failed", "limit"] as const;
export type CheckState = (typeof CHECK_STATES)[number];
export const CHECK_STATUSES = ["ok", "note", "problem"] as const;
export const CHECK_MAX_AGENTS = 25;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const finding = z.object({ probe: z.enum(CHECK_PROBES), step: z.string().max(128).nullable(), status: z.enum(CHECK_STATUSES) });
/** `template_checks` on the firewall's heartbeat. Every field is named; anything else is dropped. */
export const templateChecksBeatSchema = z.object({
  consent: z.array(z.string().regex(/^[a-z0-9-]{1,40}:[a-z0-9-]{1,40}$/)).max(20),
  waiting: id.nullable().optional(),
  agents: z
    .array(
      z.object({
        vmId: id,
        checkId: id,
        at: z.string().datetime(),
        state: z.enum(CHECK_STATES),
        verdict: z.enum(CHECK_VERDICTS).nullable(),
        findings: z.array(finding).max(10),
        cli: z.enum(["claude", "codex", "pi"]),
        model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/),
      }),
    )
    .max(200),
});
export type TemplateChecksBeat = z.infer<typeof templateChecksBeatSchema>;

export const checkAgentInputSchema = z.object({ vmId: z.string().min(1).max(100) });
export const checkBatchInputSchema = z.object({ batchId: z.string().min(1).max(100) });
const choice = { credentialId: z.string().min(1).max(100), model: z.string().trim().min(1).max(150) };
export const checkStartInputSchema = z.object({ vmId: z.string().min(1).max(100), ...choice }).strict();
export const checkStartBatchInputSchema = z.object({ batchId: z.string().min(1).max(100), ...choice }).strict();
export const checkCodeInputSchema = z.object({ vmId: z.string().min(1).max(100), code: z.string().regex(/^\d{6}$/) });

/** A credential a test can run with, and the models it can use with Claude Code. */
export type CheckCredential = { id: string; label: string; models: { id: string; name: string }[] };
/** Why a test cannot be asked for right now. */
export type CheckUnavailable = "agent-old" | "firewall-old" | "firewall-off" | "no-credential" | "no-template" | "not-running";

export type CheckAskView = {
  status: "queued" | "awaiting_code" | "failed";
  /** The line the firewall wrote for the code message. */
  summary: string | null;
  sentVia: string | null;
  expiresAt: string | null;
  attemptsLeft: number | null;
  checking: boolean;
  error: string | null;
};
/** How long a test's transcript, with the report's own words, is kept on the firewall. */
export const CHECK_REPORT_DAYS = 7;
/** As the firewall has it: tests a day for an organization. */
export const CHECK_DAILY = 40;
export type CheckResultView = {
  checkId: string;
  at: string;
  /** `lost`: the console's own, for a test the firewall stopped reporting on (it was replaced, or lost its record). */
  state: CheckState | "lost";
  verdict: CheckVerdict | null;
  model: string;
  /** One line a finding, in the console's own words. */
  findings: Array<{ text: string; status: (typeof CHECK_STATUSES)[number] }>;
  /** No code was asked for this one: nobody is approved on a channel. */
  noCode: boolean;
  /** The transcript is still on the firewall, so the report can be opened there. */
  reportKept: boolean;
};
export type TemplateCheckView = {
  /** The agent has a template that was applied: there is something to test. */
  hasTemplate: boolean;
  canStart: boolean;
  unavailable: CheckUnavailable | null;
  credentials: CheckCredential[];
  /** The request that is on its way to the firewall or waiting for its code. */
  ask: CheckAskView | null;
  last: CheckResultView | null;
  /** The template was applied after the last test, or was never tested: the card asks. */
  suggest: boolean;
  /** Members can read a report too. */
  canOpenReport: boolean;
};

export type BatchCheckView = {
  /** Agents of the batch that have a template applied and can be tested now. */
  ready: number;
  /** How many of them one request tests: the firewall takes 25 at a time. The rest are asked for after. */
  now: number;
  canStart: boolean;
  unavailable: CheckUnavailable | null;
  credentials: CheckCredential[];
  ask: CheckAskView | null;
  /** The agent that carries the batch's code, for confirm and cancel. */
  askVmId: string | null;
  /** `left`: the firewall did not start a test of this agent, and `reason` says why. */
  agents: Array<{ vmId: string; name: string; state: CheckState | "none" | "asking" | "left" | "lost"; verdict: CheckVerdict | null; reason?: string }>;
};

export const VERDICT_WORDS: Record<CheckVerdict, string> = { works: "Works", "works-with-notes": "Works, with notes", "needs-attention": "Needs attention" };
const PROBE_WORDS: Record<CheckProbe, string> = {
  state: "The template’s last run",
  readme: "The template’s description",
  steps: "The template’s steps",
  verify: "The steps' own checks",
  health: "The agent’s health",
  model: "The agent’s model",
  plugins: "Plugins",
  skills: "Skills",
  config: "Settings",
  file: "A file",
  tool: "An installed tool",
  schedule: "Scheduled jobs",
};
const STATUS_WORDS = { ok: "fine", note: "a note", problem: "a problem" } as const;

/** A finding in the console's own words: which command it came from, which step it is about, and how it went. */
export function findingText(f: { probe: CheckProbe; status: (typeof CHECK_STATUSES)[number] }, stepTitle: string | null): string {
  return `${PROBE_WORDS[f.probe]}${stepTitle ? ` (step "${stepTitle}")` : ""}: ${STATUS_WORDS[f.status]}`;
}

/** What a state that is not a finished report says. */
export const STATE_WORDS: Record<Exclude<CheckState, "done"> | "lost", string> = {
  lost: "No answer from your firewall about this test",
  queued: "Waiting its turn on your firewall",
  running: "Testing now",
  unreadable: "The test finished, but its report couldn’t be read",
  stopped: "The test was stopped before it finished",
  failed: "The test couldn’t run",
  limit: "Not tested: your firewall reached today’s test limit",
};
