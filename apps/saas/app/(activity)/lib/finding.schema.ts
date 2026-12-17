import { z } from "zod";
import { DOCTOR_NOTES_FINGERPRINT, DOCTOR_QUESTION_MAX, doctorChoiceSchema } from "@/app/(doctor)/lib/doctor.schema";
import type { HostInfo } from "@/app/(mitm)/lib/net-lookup";

/** One finding on its page and in the `ai_finding` MCP tool (`finding.server.ts`). */
export type FindingDetail = {
  id: string;
  severity: string;
  category: string | null;
  /** The category in words, e.g. "Unusual destination". */
  kind: string;
  /** `review` (every minute) or `scan` (every few hours). */
  pass: "review" | "scan";
  hosts: string[];
  agent: { id: string; name: string | null } | null;
  occurredAt: string;
  /** The first pass's one sentence, when its model is a language model. */
  explanation: string | null;
  model: string | null;
  /** Set when the finding is marked as a false alarm. */
  falseAlarmId: string | null;
  /** The firewall's review run, for "See the review". */
  runId: string | null;
  investigation: {
    status: string;
    label: string;
    tone: "bad" | "ok" | "muted";
    reason: string | null;
    confidence: number | null;
    summary: string | null;
    evidence: Array<{ kind: string; text: string }>;
    model: string | null;
    steps: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    emailAnyway: boolean;
    finishedAt: string | null;
  } | null;
  hostDetails: HostInfo[];
  requests: Array<{ at: string; decision: string; host: string; method: string | null; path: string | null; status: number | null; bytesOut: number | null; onFindingHost: boolean }>;
  earlierFindings: Array<{ id: string; at: string; severity: string; kind: string; hosts: string[]; agent: string | null; falseAlarm: boolean; check: string | null }>;
  agentsOnHost: Array<{ vmId: string | null; name: string | null; requests: number; blocked: number; isThisAgent: boolean }>;
};

export const getFindingInput = z.object({ id: z.string().min(1).max(64) });

/** A follow-up question on a finding's investigation (docs/plans/finding-investigation-chat.md). */
export const askFindingInput = getFindingInput.extend({
  question: z.string().trim().min(1).max(1000),
  /**
   * When given, the finding must be this agent's: an agent asking about its own finding (the agents'
   * MCP sets it). The question is then kept and treated as the agent's words, whoever sends it.
   */
  vmId: z.string().min(1).max(100).optional(),
});

/**
 * A Doctor session about a finding, on the finding's agent: Doctor's own choices, each picked as the
 * forms pick it when left out, and the person's question (optional).
 */
export const findingDoctorInput = getFindingInput.extend({
  ...doctorChoiceSchema.shape,
  question: z.string().trim().max(DOCTOR_QUESTION_MAX).optional(),
  /** The notes' fingerprint the person was shown; the start is refused when the notes have changed since. */
  notesFingerprint: DOCTOR_NOTES_FINGERPRINT.optional(),
  /** When given, the finding must be this agent's (an agent asking about its own finding). */
  vmId: z.string().min(1).max(100).optional(),
});
