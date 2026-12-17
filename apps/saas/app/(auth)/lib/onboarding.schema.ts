import * as z from "zod";
import type { ProvisionHoldReason } from "@/lib/billing/types";
import { agentNoteSchema, timeZoneSchema } from "@/app/(templates)/lib/template-run.schema";
import { isReservedAgentSlug, agentChannelEnum, agentTemplateEnum, boxSizeEnum, hetznerLocationEnum } from "@/app/(agents)/lib/agents.schema";

// Onboarding step 2 and the console's create-agent modal offer the same templates and channels, so
// both validate against the agents module's enums. Aliased for the existing import sites.
export const onboardingTemplateEnum = agentTemplateEnum;
export type OnboardingTemplate = z.infer<typeof onboardingTemplateEnum>;

export const onboardingChannelEnum = agentChannelEnum;
export type OnboardingChannel = z.infer<typeof onboardingChannelEnum>;

export const saveAgentConfigSchema = z.object({
  name: z.string().trim().min(1, "Agent name is required").max(63, "Name must be 63 characters or less"),
  slug: z
    .string()
    .trim()
    .min(1, "Subdomain is required")
    .max(63, "Subdomain must be 63 characters or less")
    .regex(/^[a-z0-9][a-z0-9-]*$/, "Subdomain must be lowercase letters, digits and dashes")
    // The same reserved prefixes the create-agent dialog refuses. Caught here, while the person is
    // still on the form: provisionOpenclawVm refuses them too, but that runs after payment.
    .refine((slug) => !isReservedAgentSlug(slug), {
      message: "Firewall, brain and generated pool subdomains are reserved.",
    }),
  template: onboardingTemplateEnum,
  /** One line about the agent ("for Anna, sales"). Optional. */
  note: agentNoteSchema.optional(),
  timeZone: timeZoneSchema.optional(),
  channels: z.array(onboardingChannelEnum).default([]),
  /** Machine size and region. Absent = the recommended defaults; the picker stays collapsed. */
  size: boxSizeEnum.optional(),
  location: hetznerLocationEnum.optional(),
});
export type SaveAgentConfigInput = z.infer<typeof saveAgentConfigSchema>;

export const onboardingPlanNameEnum = z.enum(["Starter", "Team"]);
export const savePlanSelectionSchema = z.object({
  name: onboardingPlanNameEnum,
  interval: z.enum(["monthly", "yearly"]),
  quantity: z.coerce.number().int().positive().optional(),
});
export type SavePlanSelectionInput = z.infer<typeof savePlanSelectionSchema>;

/** Real provisioning progress for the onboarding "provisioning" screen (`onboarding.getProvisioningProgress`). */
export type OnboardingProvisioningProgress = {
  /**
   * waiting = paid but no VM row yet; provisioning = box installing; ready = agent reported running;
   * failed = gave up; needs_recovery_key = paid, but the agent cannot be created until the org saves
   * a recovery key (an org that paid before onboarding asked for one), so the page sends the person
   * back to the wizard's recovery-key step; checking_card = the free trial's card check has not come
   * back from Stripe yet; payment_due = the trial was refused (or its first charge failed) and nothing
   * is created until the first invoice is paid (docs/features/billing.md "The free trial").
   */
  phase: "waiting" | "provisioning" | "ready" | "failed" | "needs_recovery_key" | "checking_card" | "confirm_payment" | "payment_due";
  /** With `payment_due`: why the plan has to be paid now, and whether Stripe already tried the card and it was declined. */
  payment?: { reason: ProvisionHoldReason; failed: boolean } | null;
  /** Number of checklist steps done, 0..PROVISIONING_STEPS (all when ready). */
  done: number;
  /** What the box is doing right now, e.g. an Ansible task name. */
  detail: string | null;
  /** Set when `phase` is failed. */
  error: string | null;
};

export const PROVISIONING_STEPS = 6;

/** Onboarding's checkout: an optional promotion code, which replaces the free trial (docs/features/billing.md, "Coupons"). */
export const onboardingCheckoutSchema = z.object({ couponCode: z.string().max(100).optional() });
