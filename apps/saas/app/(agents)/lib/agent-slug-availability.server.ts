import "server-only";
import { and, count, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { event } from "@/lib/db/schema/events";
import { vm } from "@/lib/db/schema/vm";
import { CERTS_PER_NAME_PER_WEEK } from "./agent-batch";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Who already has these subdomains, and how often each was created this week.
 *
 * `taken` is global, like the partial unique index `vm_unique_agent_name`: the subdomain is the
 * first label of a public hostname, so it is unique across every organization. The index is the real
 * gate; this read only lets a form say so before anything is created.
 *
 * `createdThisWeek` counts creations, not live agents: deleting an agent frees the name but not its
 * certificates, and Let's Encrypt gives one exact name five a week. Counted across organizations,
 * because the certificate is for the public name; served by the partial index
 * `event_vm_create_name_idx`. The type is written into the statement, not sent as a parameter, so
 * the planner can always see the index applies.
 */
export async function agentSlugUsage(slugs: string[], now = new Date()): Promise<{ taken: Set<string>; createdThisWeek: Map<string, number> }> {
  const unique = [...new Set(slugs.filter(Boolean))];
  if (!unique.length) return { taken: new Set(), createdThisWeek: new Map() };
  const since = new Date(now.getTime() - WEEK_MS);
  const [taken, creations] = await Promise.all([
    db.select({ name: vm.name }).from(vm).where(and(inArray(vm.name, unique), eq(vm.role, "openclaw"), ne(vm.status, "deleting"))),
    db
      .select({ name: sql<string>`(${event.payload}->>'name')`, value: count() })
      .from(event)
      .where(and(sql`${event.type} = 'vm.create'`, gte(event.createdAt, since), inArray(sql`(${event.payload}->>'name')`, unique)))
      .groupBy(sql`(${event.payload}->>'name')`),
  ]);
  return { taken: new Set(taken.map((t) => t.name)), createdThisWeek: new Map(creations.map((c) => [c.name, Number(c.value)])) };
}

/**
 * The subdomains a new agent should not be offered: another agent has it, or it was created so
 * often this week that its certificate would likely be refused.
 */
export async function unavailableAgentSlugs(slugs: string[], now = new Date()): Promise<Set<string>> {
  const { taken, createdThisWeek } = await agentSlugUsage(slugs, now);
  const out = new Set(taken);
  for (const [name, n] of createdThisWeek) if (n >= CERTS_PER_NAME_PER_WEEK) out.add(name);
  return out;
}
