import { z } from "zod";
import { timeZoneSchema } from "@/app/(templates)/lib/template-run.schema";
import { permissionKindSchema } from "@controlclaw/console-ui/lib/permission-kinds";

/**
 * `applied` and `failed` are the two ends of an approved `settings_change`: approving it runs the
 * console procedure, and the request says how that went. `revoked`: an approved `email_recipient`
 * the firewall took back, because the owner removed that person from the email rules.
 */
export const permissionStatusSchema = z.enum(["pending", "approved", "denied", "expired", "applied", "failed", "revoked"]);
/**
 * payment | delete | other: raised from the console. access: the org proxy asking for an
 * outbound call. exec | plugin | system: OpenClaw's own approvals (a shell command, a plugin
 * action, a system-agent step) bridged from the box. settings_change: an agent asking, over the
 * agent MCP, for a change to its own settings (docs/plans/controlplane-mcp.md §6).
 * meeting_request: something a person in a meeting asked the agent to do, kept for the owner
 * (docs/plans/meetpost.md). Its title is one sentence the agent wrote; the transcript stays on the agent.
 */
export { permissionKindSchema };
/** Kinds whose title is text written by the agent: shown verbatim in mono, never rendered. */
export const AGENT_AUTHORED_KINDS: ReadonlySet<string> = new Set(["exec", "plugin", "system", "meeting_request"]);
export const permissionDecisionSchema = z.enum(["approved", "denied"]);

export const detailRowSchema = z.tuple([z.string(), z.string()]);
/** The detail rows of an `email_recipient` request that its "Always allow" lists, as the firewall gave them. */
export const EMAIL_RECIPIENT_KEY = "Recipient";
export const EMAIL_MAILBOX_KEY = "Mailbox";

export const listPermissionRequestsInputSchema = z.object({
  status: permissionStatusSchema.optional(),
});

export const createPermissionRequestInputSchema = z.object({
  vmId: z.string().nullish(),
  actorUserId: z.string().nullish(),
  kind: permissionKindSchema,
  title: z.string().min(1).max(200),
  detail: z.array(detailRowSchema).default([]),
  rule: z.string().nullish(),
  expiresAt: z.coerce.date().nullish(),
});

export const resolvePermissionRequestInputSchema = z.object({
  id: z.string(),
  decision: permissionDecisionSchema,
  /**
   * The approver's time zone, as the browser has it. Used when approving creates agents or asks
   * for a preview, for an agent that has none, as the console's own dialogs send it.
   */
  timeZone: timeZoneSchema.optional(),
  /**
   * A new email recipient approved by "Always allow", after its code listed them for good. Recorded
   * as the request's rule, so `cc-perm status` does not end the approval after 30 minutes.
   */
  alwaysAllow: z.boolean().optional(),
});

/** The rule an email recipient request shows when it was approved by "Always allow". */
export const EMAIL_ALWAYS_ALLOW_RULE = "Always allow (email rules)";
/** The id that goes with it on the request: no Auto approve rule has it. */
export const EMAIL_ALWAYS_ALLOW_ID = "email-rules";

export const approveAlwaysInputSchema = z.object({
  id: z.string(),
});

export type PermissionKind = z.infer<typeof permissionKindSchema>;
export type PermissionStatus = z.infer<typeof permissionStatusSchema>;
export type PermissionDecision = z.infer<typeof permissionDecisionSchema>;
export type DetailRow = z.infer<typeof detailRowSchema>;

export type PermissionRequestListItem = {
  id: string;
  kind: PermissionKind | string;
  title: string;
  detail: DetailRow[];
  rule: string | null;
  externalId: string | null;
  status: PermissionStatus | string;
  vmId: string | null;
  vmName: string | null;
  actorUserId: string | null;
  actorName: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** `settings_change` only: what the agent asked for (see `SettingsChangeProposal`). */
  proposal?: Record<string, unknown> | null;
  appliedAt?: string | null;
  applyError?: string | null;
};
