import { z } from "zod";
import { BUNDLE_LIMITS } from "@controlclaw/templates/ids";
import type { OrgTemplateFile } from "./org-templates.schema";

/**
 * A proposed update to a template: what a Doctor repair of one failed step changed in the
 * template's files (docs/features/agent-templates.md, "Repairing a failed step").
 *
 * The body below is what a firewall sends when a person pressed Send on its page. Every part of it
 * was written on a box a coding agent had root on, so it is read as text from a stranger: a strict
 * form, nothing unknown, the sizes of a template. The organization is never in the body: it is the
 * one the firewall's own token belongs to.
 */
export const PROPOSAL_DAYS = 30;
/** How many proposals an organization keeps. The oldest are not dropped for a new one: the new one is refused. */
export const PROPOSAL_LIMIT = 30;
/** The largest body: the changed files twice (after and before) at a template's total size, and room for the JSON around them. */
export const PROPOSAL_BODY_BYTES = 2 * BUNDLE_LIMITS.totalBytes + 64 * 1024;

const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** A step's id, also one of a bundle the template uses (`<bundle>/<step>`). */
const STEP_ID = /^[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})?$/;
/** A file a repair may change: anything of a template but `template.yaml`, which a repair leaves as it is. */
const FILE_PATH = /^(README\.md|(files|scripts)\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*)$/;
const proposalFile = z
  .object({
    path: z.string().max(200).regex(FILE_PATH).refine((path) => !path.split("/").some((part) => part === "." || part === ".."), "not a path of a template"),
    executable: z.boolean(),
    content: z.string().refine((text) => Buffer.byteLength(text, "utf8") <= BUNDLE_LIMITS.fileBytes, "too large"),
  })
  .strict();
const fileList = z.array(proposalFile).max(BUNDLE_LIMITS.files).refine((files) => files.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0) <= BUNDLE_LIMITS.totalBytes, "too large in all");

export const templateProposalBodySchema = z
  .object({
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
    vmId: z.string().min(1).max(100),
    template: z.string().regex(TEMPLATE_ID),
    step: z.string().regex(STEP_ID),
    /** Who pressed Send on the firewall's page. Kept only when that person is a member of the firewall's organization. */
    sentBy: z.string().min(1).max(100),
    pack: z
      .object({
        /** The hash of the template's files the repair started from, as the agent has them. */
        base: z.string().regex(/^[a-f0-9]{64}$/),
        files: fileList.min(1),
        /** The agent's copy of the same files before the repair. Read for its form and then not used: the comparison is made with this server's own copy. */
        before: fileList,
        steps: z.array(z.string().regex(STEP_ID)).max(100),
      })
      .strict(),
  })
  .strict();
export type TemplateProposalBody = z.infer<typeof templateProposalBodySchema>;

export const proposalInputSchema = z.object({ id: z.string().regex(/^[a-z0-9]{8,64}$/) });

export type ProposalListItem = {
  id: string;
  template: string;
  templateName: string;
  step: string;
  agentName: string;
  /** The agent is still there: its page can be linked. */
  vmId: string | null;
  sentBy: string | null;
  files: number;
  /** Some changed file is not one the repaired step uses. */
  outside: boolean;
  createdAt: string;
  expiresAt: string;
};

export type ProposalFile = {
  path: string;
  executable: boolean;
  /** The template's own copy, or null for a file the repair added. */
  before: string | null;
  after: string;
  /** The steps of the template that use this file, as this server worked out. Empty: no step names it. */
  steps: string[];
  /** Not a file of the step the repair was confirmed for. */
  outside: boolean;
};

export type ProposalDetail = ProposalListItem & {
  baseHash: string;
  files: number;
  changes: ProposalFile[];
  /** Why the change cannot be copied into a new template, or null when it can. */
  copyBlocked: string | null;
};

export type ProposalDraft = { name: string; files: OrgTemplateFile[]; templateName: string; step: string; agentName: string };

/** One line of a comparison: kept, removed from the template's copy, or added by the repair. */
export type DiffLine = { kind: "same" | "del" | "add"; text: string };

/**
 * The lines of two texts, compared. Used only to draw them: every line is drawn as text.
 * Texts too long to compare line by line are given whole, the old one and then the new one.
 */
export function diffLines(before: string | null, after: string): DiffLine[] {
  const a = before === null ? [] : before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > 4_000_000) return [...a.map((text) => ({ kind: "del" as const, text })), ...b.map((text) => ({ kind: "add" as const, text }))];
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) out.push({ kind: "del", text: a[i++]! });
    else out.push({ kind: "add", text: b[j++]! });
  }
  while (i < a.length) out.push({ kind: "del", text: a[i++]! });
  while (j < b.length) out.push({ kind: "add", text: b[j++]! });
  return out;
}
