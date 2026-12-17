import { z } from "zod";

/** How long a confirmed apply lasts. */
export const APPLY_GRANT_MINUTES = 30;
export const APPLY_GRANT_MAX_AGENTS = 200;
export const APPLY_GRANT_MAX_STEPS = 100;
/** Grants that ended this long ago are deleted when the organization confirms another apply. */
export const APPLY_GRANT_KEEP_DAYS = 7;

/** The console tools a `controlclaw.setting` step may name for now. */
export const SETTING_TOOLS = ["egress_create_rule", "security_create_rule", "agent_tools_set_mode", "email_set_agent_outbound"] as const;
export type SettingTool = (typeof SETTING_TOOLS)[number];

const values = z.record(z.string(), z.unknown());

/** A template's `controlclaw.setting` step, as the person confirming saw it. */
export const settingStepSchema = z.object({
  stepId: z.string().min(1).max(200),
  tool: z.string().min(1).max(100),
  values: values.default({}),
});

export const issueApplyGrantInputSchema = z.object({
  templateName: z.string().min(1).max(100),
  vmIds: z.array(z.string().min(1)).min(1).max(APPLY_GRANT_MAX_AGENTS),
  // At least one: a confirmation with nothing in it would still let the agents read their settings.
  steps: z.array(settingStepSchema).min(1).max(APPLY_GRANT_MAX_STEPS),
});
export type IssueApplyGrantInput = z.output<typeof issueApplyGrantInputSchema>;

export const revokeApplyGrantInputSchema = z.object({ grantId: z.string().min(1) });

export type ApplyGrantView = {
  grantId: string;
  templateName: string;
  vmIds: string[];
  steps: number;
  expiresAt: string;
  revokedAt: string | null;
};

/** What the runner on an agent sends (`packages/templates/src/settings-client.ts`). */
export const settingReadInputSchema = z.object({ tool: z.string().min(1).max(100), values: values.default({}) });
export const settingApplyInputSchema = z.object({
  runId: z.string().min(1).max(100).nullish(),
  template: z.string().min(1).max(100),
  stepId: z.string().min(1).max(200),
  tool: z.string().min(1).max(100),
  values: values.default({}),
});
export const settingFinishInputSchema = z.object({ runId: z.string().min(1).max(100) });
