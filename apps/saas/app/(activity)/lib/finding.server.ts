import "server-only";
import { and, desc, eq, gte, lte, ne, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { aiFindingReview } from "@/lib/db/schema/ai-finding-review";
import { vm } from "@/lib/db/schema/vm";
import { AI_CATEGORY_LABEL, type AiCategory } from "./activity-ingest.schema";
import { FINDING_CHECK } from "./derive";
import type { FindingDetail } from "./finding.schema";
import { bareHost, ownHostInfo, type HostInfo } from "@/app/(mitm)/lib/net-lookup";
import { rowFlowId, rowSizes } from "@/app/(mitm)/lib/known-infra";
import { gateNamesSeen, ownName } from "@/app/(mitm)/lib/known-infra.server";
import { cutPath } from "@/app/(mitm)/lib/log-review-agent";

/**
 * One AI Log Review finding with what the console added to it (docs/plans/ai-log-review-agent.md):
 * the hosts' details, the investigation, and the related traffic, findings and agents. For the
 * finding page and the `ai_finding` MCP tool. Anyone in the organization can read it, like Activity.
 * Paths are cut to 120 characters, as in the review; no request content is stored or shown.
 */

const WINDOW_MS = 30 * 60_000;
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Null when the finding is not this organization's (or not a finding). */
export async function getFindingDetail(organizationId: string, id: string, opts: { onlyVmId?: string } = {}): Promise<FindingDetail | null> {
  const [row] = await db
    .select({ a: agentActivity, agentName: vm.name, r: aiFindingReview })
    .from(agentActivity)
    .leftJoin(vm, and(eq(vm.id, agentActivity.vmId), eq(vm.organizationId, agentActivity.organizationId)))
    .leftJoin(aiFindingReview, eq(aiFindingReview.activityId, agentActivity.id))
    .where(and(eq(agentActivity.id, id), eq(agentActivity.organizationId, organizationId), eq(agentActivity.source, "ai_review")));
  if (!row) return null;
  if (opts.onlyVmId && row.a.vmId !== opts.onlyVmId) return null;
  const d = row.a.detail;
  const hosts = [...new Set(strings(d.hosts).map(bareHost))];
  const at = row.a.occurredAt.getTime();
  const vmId = row.a.vmId;

  const [requests, earlier, agents, seen] = await Promise.all([
    vmId
      ? db
          .select({ occurredAt: agentActivity.occurredAt, status: agentActivity.status, detail: agentActivity.detail, dedupeKey: agentActivity.dedupeKey })
          .from(agentActivity)
          .where(
            and(
              eq(agentActivity.organizationId, organizationId),
              eq(agentActivity.vmId, vmId),
              eq(agentActivity.source, "egress"),
              gte(agentActivity.occurredAt, new Date(at - WINDOW_MS)),
              lte(agentActivity.occurredAt, new Date(at + WINDOW_MS)),
            ),
          )
          .orderBy(
            // The finding's own hosts first, then the rest by time.
            desc(hosts.length ? sql`(${agentActivity.detail}->>'host') in (${sql.join(hosts.map((h) => sql`${h}`), sql`, `)})` : sql`false`),
            desc(agentActivity.occurredAt),
          )
          .limit(50)
      : Promise.resolve([]),
    db
      .select({ id: agentActivity.id, occurredAt: agentActivity.occurredAt, severity: agentActivity.status, detail: agentActivity.detail, vmId: agentActivity.vmId, agentName: vm.name, review: aiFindingReview.status })
      .from(agentActivity)
      .leftJoin(vm, and(eq(vm.id, agentActivity.vmId), eq(vm.organizationId, agentActivity.organizationId)))
      .leftJoin(aiFindingReview, eq(aiFindingReview.activityId, agentActivity.id))
      .where(
        and(
          eq(agentActivity.organizationId, organizationId),
          eq(agentActivity.source, "ai_review"),
          ne(agentActivity.id, id),
          opts.onlyVmId ? eq(agentActivity.vmId, opts.onlyVmId) : undefined,
          sql`(${vmId ? sql`${agentActivity.vmId} = ${vmId} or ` : sql``}${agentActivity.detail}->'hosts' ?| ${sql`array[${sql.join((hosts.length ? hosts : [""]).map((h) => sql`${h}`), sql`, `)}]::text[]`})`,
        ),
      )
      .orderBy(desc(agentActivity.occurredAt))
      .limit(10),
    hosts.length
      ? db
          .select({ vmId: agentActivity.vmId, agentName: vm.name, requests: sql<number>`count(*)::int`, blocked: sql<number>`count(*) filter (where ${agentActivity.status} = 'blocked')::int` })
          .from(agentActivity)
          .leftJoin(vm, and(eq(vm.id, agentActivity.vmId), eq(vm.organizationId, agentActivity.organizationId)))
          .where(
            and(
              eq(agentActivity.organizationId, organizationId),
              eq(agentActivity.source, "egress"),
              gte(agentActivity.occurredAt, new Date(Date.now() - 7 * 86_400_000)),
              sql`(${agentActivity.detail}->>'host') in (${sql.join(hosts.map((h) => sql`${h}`), sql`, `)})`,
              opts.onlyVmId ? eq(agentActivity.vmId, opts.onlyVmId) : undefined,
            ),
          )
          .groupBy(agentActivity.vmId, vm.name)
          .orderBy(desc(sql`count(*)`))
          .limit(20)
      : Promise.resolve([]),
    gateNamesSeen(organizationId, vmId, row.a.occurredAt, hosts),
  ]);

  const r = row.r;
  const check = r && FINDING_CHECK[r.status] ? { status: r.status, ...FINDING_CHECK[r.status]! } : null;
  const category = typeof d.category === "string" ? d.category : null;
  return {
    id,
    severity: row.a.status,
    category,
    kind: category ? (AI_CATEGORY_LABEL[category as AiCategory] ?? "Something unusual") : "Something unusual",
    pass: d.kind === "scan" ? "scan" : "review",
    hosts,
    agent: vmId ? { id: vmId, name: row.agentName } : null,
    occurredAt: row.a.occurredAt.toISOString(),
    explanation: typeof d.explanation === "string" ? d.explanation : null,
    model: typeof d.model === "string" ? d.model : null,
    falseAlarmId: typeof d.falseAlarm === "string" ? d.falseAlarm : null,
    runId: row.a.dedupeKey.startsWith("ai:") ? row.a.dedupeKey.slice(3) : null,
    investigation: r
      ? {
          status: r.status,
          label: check?.label ?? (r.status === "not_investigated" ? "Not investigated" : r.status),
          tone: check?.tone ?? "muted",
          reason: r.reason,
          confidence: r.confidence,
          summary: r.summary,
          evidence: r.evidence ?? [],
          model: r.model,
          steps: r.steps,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          emailAnyway: r.emailAnyway,
          finishedAt: r.finishedAt?.toISOString() ?? null,
        }
      : null,
    // A finding made before the firewall skipped its own traffic was looked up as an unknown name.
    hostDetails: ((r?.enrichment as { hosts?: HostInfo[] } | null)?.hosts ?? []).slice(0, 5).map((h) => {
      const own = ownName(h, seen);
      return own ? { ...ownHostInfo(h.host), known: own } : h;
    }),
    requests: requests.map((q) => ({
      at: q.occurredAt.toISOString(),
      decision: q.status,
      host: typeof q.detail.host === "string" ? q.detail.host : "",
      method: typeof q.detail.method === "string" ? q.detail.method : null,
      path: cutPath(q.detail.path),
      status: typeof q.detail.statusCode === "number" ? q.detail.statusCode : null,
      // What the agent sent: a firewall gate's record from before T-222 had its sizes the other way round.
      bytesOut: rowSizes({ host: q.detail.host, rule: q.detail.rule, ruleId: q.detail.ruleId, login: q.detail.login, bytesIn: q.detail.bytesIn, bytesOut: q.detail.bytesOut, sizesOutIsSent: q.detail.sizesOutIsSent, flowId: rowFlowId(q.dedupeKey) }).sent,
      onFindingHost: typeof q.detail.host === "string" && hosts.includes(q.detail.host),
    })),
    earlierFindings: earlier.map((e) => ({
      id: e.id,
      at: e.occurredAt.toISOString(),
      severity: e.severity,
      kind: AI_CATEGORY_LABEL[e.detail.category as AiCategory] ?? "Something unusual",
      hosts: strings(e.detail.hosts),
      agent: e.agentName,
      falseAlarm: typeof e.detail.falseAlarm === "string",
      check: e.review && FINDING_CHECK[e.review] ? FINDING_CHECK[e.review]!.label : null,
    })),
    agentsOnHost: agents.map((g) => ({ vmId: g.vmId, name: g.agentName, requests: g.requests, blocked: g.blocked, isThisAgent: g.vmId === vmId })),
  };
}
