import "server-only";
import { and, notLike, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { db, cuid } from "@/lib/db";
import { event } from "@/lib/db/schema/events";
import { currentMcpVia } from "@/lib/mcp/call-context";

export type EmitInput = {
  type: string;
  organizationId?: string | null;
  actorUserId?: string | null;
  payload?: Record<string, unknown>;
};

/** A change made by an app over MCP says so, and which app (docs/plans/controlplane-mcp.md §10). */
function withVia(payload: Record<string, unknown>): Record<string, unknown> {
  const via = currentMcpVia();
  return via ? { ...payload, via: "mcp", viaClient: via.client } : payload;
}

export async function emit(input: EmitInput): Promise<void> {
  try {
    await db.insert(event).values({
      id: cuid(),
      type: input.type,
      organizationId: input.organizationId ?? null,
      actorUserId: input.actorUserId ?? null,
      payload: withVia(input.payload ?? {}),
    });
  } catch (error) {
    console.error("emit() failed", { type: input.type, error });
  }
}

/**
 * Event types that belong to the people who run ControlClaw, not to the customer whose organization
 * they name.
 *
 * `admin.*` are writes made from the system admin panel, and `vm.snapshot.*` records an operator
 * imaging a box. Both carry the customer's `organizationId` so an operator can tell whose box it
 * was — which means that without this filter they would appear in that customer's own activity
 * feed, complete with the operator's user id and the provider's image id, while the panel tells the
 * operator the customer is not told.
 */
export const OPERATOR_ONLY_EVENT_PREFIXES = ["admin.", "vm.snapshot."] as const;

/**
 * The `where` clause for a customer-facing event reader. Every query that returns `event` rows to a
 * customer must include it — see `(dashboard)/lib/events.rpc.ts` and `(activity)/lib/activity.rpc.ts`.
 */
export function customerVisibleEvents(typeColumn: PgColumn): SQL {
  return and(...OPERATOR_ONLY_EVENT_PREFIXES.map((prefix) => notLike(typeColumn, `${prefix}%`)))!;
}
