import "server-only";
import { and, eq, notInArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { subscription } from "@/lib/db/schema/payments";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { planLabelOf, resolvePlanSlug } from "@/app/(agents)/lib/agent-quota";
import { billingFlags } from "@/lib/billing/flags";
import { organizationNameSchema, type OrganizationSettings } from "./organizations.schema";

/**
 * Settings → Organization. Reads the active organization's name, creation date and plan, and
 * renames it. Only the name changes: the slug stays, so no URL or invitation link breaks.
 */

export class OrganizationRenameError extends Error {
  constructor(
    message: string,
    readonly code: "forbidden" | "not_found" | "invalid",
  ) {
    super(message);
    this.name = "OrganizationRenameError";
  }
}

/** The organization and its plan, in one query. `null` when the row is gone. */
export async function getOrganizationSettings(organizationId: string): Promise<OrganizationSettings | null> {
  const [row] = await db
    .select({
      id: organization.id,
      name: organization.name,
      createdAt: organization.createdAt,
      plan: subscription.plan,
    })
    .from(organization)
    // A cancelled row stays in the table; billing skips it, and so does this. Stripe spells it
    // "canceled", the status enum "cancelled" — both are excluded.
    .leftJoin(
      subscription,
      and(eq(subscription.referenceId, organization.id), notInArray(subscription.status, ["canceled", "cancelled"])),
    )
    .where(eq(organization.id, organizationId))
    .limit(1);
  if (!row) return null;
  return { id: row.id, name: row.name, createdAt: row.createdAt, planLabel: planLabel(row.plan) };
}

/**
 * `subscription.plan` holds a Stripe price id in production and a slug in seeds, so it goes through
 * `resolvePlanSlug`. A price id we do not know (another Stripe account's, a retired price) is still
 * a subscription: say so rather than print the id.
 */
export function planLabel(plan: string | null | undefined): string {
  // A build with no billing has one plan and no subscription rows (docs/plans/oss-fleet-seam.md).
  if (!billingFlags.enabled) return planLabelOf("unlimited");
  if (!plan) return "No plan yet";
  const slug = resolvePlanSlug(plan);
  if (!slug) return "Paid plan";
  return planLabelOf(slug);
}

/**
 * Rename `organizationId`. The caller passes the session's ACTIVE organization and the role held
 * there; nothing else is accepted, so a user can only ever rename the organization they are in.
 *
 * Saving the same name again is a no-op: no write, no activity row.
 */
export async function renameOrganization(input: {
  organizationId: string;
  actorUserId: string;
  role: MemberRole;
  name: string;
}): Promise<{ name: string; changed: boolean }> {
  if (!hasPermission(input.role, "renameOrganization")) {
    throw new OrganizationRenameError("Only owners and admins can rename the organization", "forbidden");
  }

  const parsed = organizationNameSchema.safeParse(input.name);
  if (!parsed.success) {
    throw new OrganizationRenameError(parsed.error.issues[0]?.message ?? "Invalid name", "invalid");
  }
  const name = parsed.data;

  const current = await db.query.organization.findFirst({
    where: eq(organization.id, input.organizationId),
    columns: { name: true },
  });
  if (!current) {
    throw new OrganizationRenameError("Organization not found", "not_found");
  }
  if (current.name === name) {
    return { name, changed: false };
  }

  await db.update(organization).set({ name }).where(eq(organization.id, input.organizationId));

  await emit({
    type: "iam.organization.renamed",
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    payload: { from: current.name, to: name },
  });

  return { name, changed: true };
}
