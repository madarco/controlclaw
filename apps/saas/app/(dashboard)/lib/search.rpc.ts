import { and, desc, eq, ilike, ne, or, sql, type SQL } from "drizzle-orm";
import { authedProcedure } from "@/lib/orpc";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { permissionRequest, securityRule } from "@/lib/db/schema/permissions";
import { firewallKeepsAutoApprove } from "@/app/(mitm)/lib/auto-approve.server";
import { event } from "@/lib/db/schema/events";
import { CHANNEL_CATALOG } from "@/app/(channels)/lib/channels.schema";
import { deriveRow } from "@/app/(activity)/lib/derive";
import {
  CATEGORY_ORDER,
  PER_CATEGORY_LIMIT,
  searchInputSchema,
  type SearchCategory,
  type SearchGroup,
  type SearchOutput,
  type SearchResultItem,
} from "./search.schema";

// Escape SQL LIKE wildcards so a literal `_` doesn't match every character.
// Mirrors the pattern in app/(activity)/lib/activity.rpc.ts.
function toIlikePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, "\\$&")}%`;
}

async function searchAgents(orgId: string, qPattern: string): Promise<SearchResultItem[]> {
  const rows = await db
    .select({ id: vm.id, name: vm.name, status: vm.status })
    .from(vm)
    // `deleting` is excluded: its settings page is already a 404, so the result would dead-end.
    .where(and(eq(vm.organizationId, orgId), eq(vm.role, "openclaw"), ne(vm.status, "deleting"), ilike(vm.name, qPattern)))
    .orderBy(vm.name)
    .limit(PER_CATEGORY_LIMIT);
  return rows.map((r) => ({
    category: "agent",
    id: r.id,
    title: r.name,
    subtitle: r.status,
    href: `/dashboard/agents/${r.id}`,
  }));
}

async function searchRequests(orgId: string, qPattern: string): Promise<SearchResultItem[]> {
  const rows = await db
    .select({
      id: permissionRequest.id,
      title: permissionRequest.title,
      kind: permissionRequest.kind,
      status: permissionRequest.status,
    })
    .from(permissionRequest)
    .where(
      and(
        eq(permissionRequest.organizationId, orgId),
        ilike(permissionRequest.title, qPattern),
      ),
    )
    .orderBy(desc(permissionRequest.createdAt))
    .limit(PER_CATEGORY_LIMIT);
  return rows.map((r) => ({
    category: "request",
    id: r.id,
    title: r.title,
    subtitle: `${r.kind} · ${r.status}`,
    href: "/dashboard/requests",
  }));
}

async function searchSecurity(orgId: string, qPattern: string): Promise<SearchResultItem[]> {
  // Kept on the firewall, like the Integrations rules, which search does not list either.
  if (await firewallKeepsAutoApprove(orgId)) return [];
  const rows = await db
    .select({
      id: securityRule.id,
      name: securityRule.name,
      description: securityRule.description,
    })
    .from(securityRule)
    .where(
      and(
        eq(securityRule.organizationId, orgId),
        or(ilike(securityRule.name, qPattern), ilike(securityRule.description, qPattern)),
      ),
    )
    .orderBy(securityRule.priority, securityRule.name, securityRule.id)
    .limit(PER_CATEGORY_LIMIT);
  return rows.map((r) => ({
    category: "security",
    id: r.id,
    title: r.name,
    subtitle: r.description ? r.description.slice(0, 80) : null,
    href: "/dashboard/security",
  }));
}

async function searchActivity(orgId: string, qPattern: string): Promise<SearchResultItem[]> {
  // Same join shape as app/(activity)/lib/activity.rpc.ts so payload→vmId hits the
  // org-scoped vm row.
  const joinOn = sql`${vm.id} = ${event.payload}->>'vmId' AND ${vm.organizationId} = ${event.organizationId}`;
  const qFilter: SQL = or(
    ilike(event.type, qPattern),
    sql`${event.payload}::text ILIKE ${qPattern}`,
    ilike(vm.name, qPattern),
  )!;
  const rows = await db
    .select({
      id: event.id,
      type: event.type,
      payload: event.payload,
      createdAt: event.createdAt,
      vmName: vm.name,
    })
    .from(event)
    .leftJoin(vm, joinOn)
    .where(and(eq(event.organizationId, orgId), qFilter))
    .orderBy(desc(event.createdAt), desc(event.id))
    .limit(PER_CATEGORY_LIMIT);
  return rows.map((r) => {
    const derived = deriveRow({
      id: r.id,
      type: r.type,
      payload: r.payload,
      createdAt: r.createdAt,
      vmName: r.vmName,
    });
    return {
      category: "activity",
      id: derived.id,
      title: derived.message,
      subtitle: derived.agent ? `${derived.source} · ${derived.agent}` : derived.source,
      href: "/dashboard/activity",
    };
  });
}

function searchInbound(q: string): SearchResultItem[] {
  const needle = q.toLowerCase();
  return CHANNEL_CATALOG.filter((c) => c.name.toLowerCase().includes(needle))
    .slice(0, PER_CATEGORY_LIMIT)
    .map((c) => ({
      category: "inbound",
      id: c.type,
      title: c.name,
      subtitle: c.blurb,
      href: c.automatic ? "/dashboard/team-chat" : "/dashboard/inbound",
    }));
}

export async function runSearch(organizationId: string, q: string): Promise<SearchOutput> {
  const qPattern = toIlikePattern(q);

  // Each per-category query degrades to an empty result if it throws so one
  // broken category doesn't kill the dropdown.
  const safe = async <T>(label: string, fn: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await fn();
    } catch (err) {
      console.error(`global search: ${label} failed`, err);
      return [];
    }
  };

  const [agents, requests, security, activity] = await Promise.all([
    safe("agents", () => searchAgents(organizationId, qPattern)),
    safe("requests", () => searchRequests(organizationId, qPattern)),
    safe("security", () => searchSecurity(organizationId, qPattern)),
    safe("activity", () => searchActivity(organizationId, qPattern)),
  ]);
  const inbound = searchInbound(q);

  const byCategory: Record<SearchCategory, SearchResultItem[]> = {
    agent: agents,
    request: requests,
    security,
    activity,
    inbound,
  };

  const groups: SearchGroup[] = [];
  let totalCount = 0;
  for (const { category, label } of CATEGORY_ORDER) {
    const items = byCategory[category];
    if (items.length > 0) {
      groups.push({ category, label, items });
      totalCount += items.length;
    }
  }

  return { groups, totalCount };
}

const search = authedProcedure
  .input(searchInputSchema)
  .handler(async ({ input, context }): Promise<SearchOutput> => {
    return runSearch(context.session.organizationId, input.q);
  });

export const searchRouter = { search };
