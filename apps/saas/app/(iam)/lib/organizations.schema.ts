import { z } from "zod";

/** One entry of the sidebar org switcher. */
export const organizationSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  /** The caller's role in that organization. */
  role: z.enum(["owner", "admin", "member"]),
  /** Subscription plan slug, when the organization has one. */
  plan: z.string().nullable(),
  /** True for the session's active organization. */
  active: z.boolean().default(false),
});
export type OrganizationSummary = z.infer<typeof organizationSummarySchema>;

export const setActiveOrganizationSchema = z.object({
  organizationId: z.string().min(1),
});

/** Limits on an organization name, shared by create and rename. */
export const ORGANIZATION_NAME_MIN = 2;
export const ORGANIZATION_NAME_MAX = 60;

export const organizationNameSchema = z
  .string()
  .trim()
  .min(ORGANIZATION_NAME_MIN, `Name must be at least ${ORGANIZATION_NAME_MIN} characters`)
  .max(ORGANIZATION_NAME_MAX, `Name must be at most ${ORGANIZATION_NAME_MAX} characters`);

export const createOrganizationSchema = z.object({
  name: organizationNameSchema,
});

/** Settings → Organization: rename the ACTIVE organization. The slug never changes. */
export const renameOrganizationSchema = z.object({
  name: organizationNameSchema,
});
export type RenameOrganizationInput = z.infer<typeof renameOrganizationSchema>;

/** What Settings → Organization shows. */
export const organizationSettingsSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.coerce.date(),
  /** "Starter", "Team"… or "No plan yet". Resolved on the server: `subscription.plan` may be a price id. */
  planLabel: z.string(),
});
export type OrganizationSettings = z.infer<typeof organizationSettingsSchema>;
