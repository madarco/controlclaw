/**
 * Per-organization limit overrides — pure side. No DB and no `server-only`, so the maths is
 * unit-testable (`limits.test.ts`) and safe to import from a client component. The DB-backed
 * entry points live in `limits.server.ts`.
 *
 * An override replaces the plan's number for one limit. Null (or no row at all) means "use the
 * plan". It never changes what Stripe charges: the subscription quantity keeps following the
 * organization's real agent count.
 */

/** The three limits an operator can override. */
export const LIMIT_KEYS = ["includedAgents", "seats", "includedAiBudget"] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];

export type OrgLimitOverride = {
  organizationId: string;
  includedAgents: number | null;
  seats: number | null;
  includedAiBudget: number | null;
  note: string | null;
  updatedBy: string | null;
  updatedAt: Date;
};

/** What the Limits card shows for one limit. */
export type LimitRow = {
  key: LimitKey;
  label: string;
  /** What the plan gives. `null` means unlimited for agents, and "none" for the other two. */
  plan: number | null;
  /** What the override says, or null when it defers to the plan. */
  override: number | null;
  /** What the product actually uses. */
  effective: number | null;
  overridden: boolean;
};

export const LIMIT_LABELS: Record<LimitKey, string> = {
  includedAgents: "Agents",
  seats: "Member seats",
  includedAiBudget: "Included AI tokens a month",
};

/**
 * The number the product uses for one limit. An override wins whenever it is set — including
 * for an organization with no plan at all, which is the point of comping one.
 */
export function effectiveLimit(plan: number | null, override: number | null | undefined): number | null {
  return override ?? plan;
}

/** The three rows the Limits card renders, in a fixed order. */
export function limitRows(plan: Record<LimitKey, number | null>, override: OrgLimitOverride | null): LimitRow[] {
  return LIMIT_KEYS.map((key) => {
    const o = override?.[key] ?? null;
    return {
      key,
      label: LIMIT_LABELS[key],
      plan: plan[key],
      override: o,
      effective: effectiveLimit(plan[key], o),
      overridden: o !== null,
    };
  });
}

/** True when the row says nothing — the panel deletes it rather than keeping an empty one. */
export function overrideIsEmpty(values: Partial<Record<LimitKey, number | null>>): boolean {
  return LIMIT_KEYS.every((k) => values[k] === null || values[k] === undefined);
}
