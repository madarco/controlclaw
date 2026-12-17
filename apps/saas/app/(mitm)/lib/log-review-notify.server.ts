import "server-only";
import * as React from "react";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema/auth";
import { egressAiSettings } from "@/lib/db/schema/mitm";
import { vm } from "@/lib/db/schema/vm";
import { sendEmail } from "@/lib/email";
import { AiFindingsTemplate, type AiFindingCheck, type AiFindingLine } from "@/lib/emails/ai-findings";
import type { HostInfo } from "./net-lookup";
import { findingHref } from "@/app/(activity)/lib/derive";
import { giveUpStaleInvestigations, resendStuckInvestigations } from "./log-review-investigate.server";
import { giveUpStaleTurns } from "./log-review-session.server";
import { AI_CATEGORY_LABEL, type AiCategory } from "@/app/(activity)/lib/activity-ingest.schema";
import { LOG_REVIEW_SEVERITIES, type LogReviewSeverity } from "./egress-ai.schema";
import { emailBaseUrl, orgLink } from "@/lib/org-link";

/**
 * Who hears about AI Log Review's findings, by email (docs/plans/ai-log-review-split.md).
 *
 * Low findings are never emailed (owner, 2026-10-26): they stay in Activity → Findings only. A saved
 * Notify from of `low`, from before that, counts as `medium`.
 *
 * An email covers every finding at or above Notify from that came in since the last one: the rows
 * whose `created_at` is after `log_review_notified_at` and up to the moment the email claims, both
 * read from the database's clock, so a finding is in exactly one email. The ingest sends when a
 * batch brings such a finding and the last email is 15 minutes old, or at once for a high one; what
 * the throttle held back is sent by `flushHeldFindings`, every five minutes.
 */

/**
 * Whether a repeat (`repeat_of`, log-review-investigate.server.ts `REPEAT_HOURS`) is emailed for
 * itself, in SQL over the aliases of its review (`r`) and its first finding's review (`h`); true for a
 * finding that is not a repeat. A repeat waits until its first finding's review has ended. Then it is
 * emailed when:
 *
 * - a hard sign keeps it (`email_anyway`);
 * - it is confirmed and the first one was not, and no earlier repeat of it was confirmed: a confirmed
 *   repeat is emailed once, the rest are a count;
 * - the first one ended dismissed (not emailed) and this one is not dismissed (unsure, failed, not
 *   investigated), and no earlier repeat of it was emailed this way.
 *
 * Otherwise the first finding already told the owner, or the repeat is itself dismissed. The
 * Findings list shows a repeat that is emailed as its own row, and the others as a count.
 */
export function repeatEmailed(r: string, h: string): SQL {
  return sql.raw(`(${r}.repeat_of is null or (
    (${h}.activity_id is null or ${h}.ready_at is not null)
    and (${r}.email_anyway or (
      ${r}.status not in ('dismissed', 'pending', 'running')
      and (case when ${r}.status = 'confirmed' then ${h}.status is distinct from 'confirmed'
                else coalesce(${h}.status = 'dismissed' and not ${h}.email_anyway, false) end)
      and not exists (
        select 1 from ai_finding_review s
        where s.repeat_of = ${r}.repeat_of
          and (s.created_at, s.activity_id) < (${r}.created_at, ${r}.activity_id)
          and s.status not in ('dismissed', 'pending', 'running')
          and (${r}.status <> 'confirmed' or s.status = 'confirmed')
      )
    ))
  ))`);
}

/**
 * When a finding may be emailed (docs/plans/ai-log-review-agent.md): its review's `ready_at`, set
 * when the investigation ended or at once when there was none (for a repeat, not before its first
 * finding's); a finding from before reviews has no row and counts from `created_at`. One still being
 * investigated (no `ready_at`) waits, one the investigation dismissed is not emailed unless a hard
 * sign keeps it (`email_anyway`), and a repeat only as `repeatEmailed` says. They need
 * `left join ai_finding_review r on r.activity_id = a.id left join ai_finding_review hr on
 * hr.activity_id = r.repeat_of`.
 */
const READY_AT = sql`greatest(coalesce(r.ready_at, a.created_at), coalesce(hr.ready_at, a.created_at))`;
const READY_SQL = sql`(r.activity_id is null or (r.ready_at is not null and (r.status <> 'dismissed' or r.email_anyway) and ${repeatEmailed("r", "hr")}))`;

/** The owners and the investigation's word for one email line. Pure, for the tests. */
export function emailExtras(review: string | null, emailAnyway: boolean, hosts: readonly HostInfo[]): Pick<AiFindingLine, "owners" | "check"> {
  const owners = hosts
    .map((h) => ({ host: h.host, owner: h.owner, asn: h.asn ? `AS${h.asn}${h.asName ? ` ${h.asName}` : ""}` : null, country: h.country }))
    .filter((o) => o.owner || o.asn || o.country);
  const check: AiFindingCheck | undefined =
    review === "confirmed" ? "confirmed" : review === "uncertain" ? "uncertain" : review === "dismissed" && emailAnyway ? "dismissed_kept" : review === "failed" ? "failed" : review === "not_investigated" ? "not_investigated" : undefined;
  return { ...(owners.length ? { owners } : {}), ...(check ? { check } : {}) };
}

/** At most one email per org this often, unless a finding is high. */
export const NOTIFY_THROTTLE_MINUTES = 15;
/** With no email sent yet, how far back the first one looks. */
const FIRST_LOOKBACK = sql`interval '1 hour'`;
const LISTED = 5;
const MAX_ROWS = 500;

export type InsertedFinding = { status: string; vmId: string | null; detail: Record<string, unknown> };

function rank(s: string): number {
  return (LOG_REVIEW_SEVERITIES as readonly string[]).indexOf(s);
}

/** The lowest severity that is ever emailed: low findings stay in Activity only. */
export const EMAIL_MIN_SEVERITY: LogReviewSeverity = "medium";
const EMAIL_MIN_RANK = rank(EMAIL_MIN_SEVERITY);

/** The rank an email starts from: Notify from, but never below medium. */
function emailMinRank(min: LogReviewSeverity): number {
  return Math.max(rank(min), EMAIL_MIN_RANK);
}

/** The findings an email would list for this Notify from (never a low one), highest first. Pure, for the tests. */
export function findingsToNotify<T extends { status: string }>(findings: readonly T[], min: LogReviewSeverity): T[] {
  const from = emailMinRank(min);
  return findings.filter((f) => rank(f.status) >= from).sort((a, b) => rank(b.status) - rank(a.status));
}

/** A severity's rank in SQL, -1 for anything else. */
const statusRank = (column: unknown) => sql`(case ${column} when 'high' then 2 when 'medium' then 1 when 'low' then 0 else -1 end)`;

/** The addresses for this org's Notify setting: only people who are members now. */
async function recipients(organizationId: string, notify: string, userIds: string[]): Promise<string[]> {
  if (notify === "nobody") return [];
  const who =
    notify === "members"
      ? userIds.length
        ? inArray(member.userId, userIds)
        : null
      : or(eq(member.role, "owner"), eq(member.role, "admin"));
  if (!who) return [];
  const rows = await db
    .select({ email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, organizationId), who));
  return [...new Set(rows.map((r) => r.email).filter(Boolean))];
}

type Settings = {
  logReviewEnabled: boolean;
  logReviewNotify: "admins" | "members" | "nobody";
  logReviewNotifyUserIds: string[];
  logReviewNotifyMinSeverity: LogReviewSeverity;
};

async function settingsOf(organizationId: string): Promise<Settings | null> {
  const s = await db.query.egressAiSettings.findFirst({
    where: eq(egressAiSettings.organizationId, organizationId),
    columns: { logReviewEnabled: true, logReviewNotify: true, logReviewNotifyUserIds: true, logReviewNotifyMinSeverity: true },
  });
  return s?.logReviewEnabled && s.logReviewNotify !== "nobody" ? s : null;
}

/**
 * Claim the next email and send it: move `log_review_notified_at` to the database's `now()` in one
 * statement (read back as text, so the window is compared on the database's clock and never goes
 * through a JavaScript Date) (past the throttle, or at once with `high`), then email every finding between the old
 * mark and the new one. Two callers at the same moment are serialised by the row lock and get
 * windows that do not overlap.
 */
async function sendPending(organizationId: string, settings: Settings, high: boolean): Promise<LogReviewSeverity[]> {
  const to = await recipients(organizationId, settings.logReviewNotify, settings.logReviewNotifyUserIds);
  if (to.length === 0) return [];
  const claim = (await db.execute(sql`
    with o as (select log_review_notified_at as old from egress_ai_settings where organization_id = ${organizationId} for update)
    update egress_ai_settings s set log_review_notified_at = now()
    from o
    where s.organization_id = ${organizationId}
      and (${high}::boolean or o.old is null or o.old < now() - make_interval(mins => ${NOTIFY_THROTTLE_MINUTES}))
    returning o.old::text as old, s.log_review_notified_at::text as at
  `)) as unknown as { rows: Array<{ old: string | null; at: string }> };
  const window = claim.rows[0];
  if (!window) return [];

  const min = emailMinRank(settings.logReviewNotifyMinSeverity);
  const found = (await db.execute(sql`
    select a.id, a.status, a.vm_id, a.detail, r.status as review, r.email_anyway, r.enrichment
    from agent_activity a
    left join ai_finding_review r on r.activity_id = a.id
    left join ai_finding_review hr on hr.activity_id = r.repeat_of
    where a.organization_id = ${organizationId} and a.source = 'ai_review'
      -- Marked as a false alarm while it waited for the throttle: nobody needs an email about it.
      and not (a.detail ? 'falseAlarm')
      and ${statusRank(sql`a.status`)} >= ${min}
      and ${READY_SQL}
      and ${READY_AT} > coalesce(${window.old}::timestamp, ${window.at}::timestamp - ${FIRST_LOOKBACK})
      and ${READY_AT} <= ${window.at}::timestamp
    order by ${statusRank(sql`a.status`)} desc, a.occurred_at desc
    limit ${MAX_ROWS}
  `)) as unknown as {
    rows: Array<{ id: string; status: string; vm_id: string | null; detail: Record<string, unknown> | null; review: string | null; email_anyway: boolean | null; enrichment: { hosts?: HostInfo[] } | null }>;
  };
  const due = found.rows.map((r) => ({ id: r.id, status: r.status, vmId: r.vm_id, detail: r.detail ?? {}, review: r.review, emailAnyway: r.email_anyway === true, hosts: r.enrichment?.hosts ?? [] }));
  if (due.length === 0) return [];

  const vmIds = [...new Set(due.slice(0, LISTED).map((f) => f.vmId).filter((v): v is string => !!v))];
  const [org, agents] = await Promise.all([
    db.query.organization.findFirst({ where: eq(organization.id, organizationId), columns: { name: true } }),
    vmIds.length
      ? db.query.vm.findMany({
          where: and(eq(vm.organizationId, organizationId), inArray(vm.id, vmIds)),
          columns: { id: true, name: true },
          with: { config: { columns: { metadata: true } } },
        })
      : Promise.resolve([]),
  ]);
  const agentName = new Map(agents.map((a) => [a.id, a.config?.metadata?.displayName || a.name]));
  const lines: AiFindingLine[] = due.slice(0, LISTED).map((f) => ({
    severity: f.status as LogReviewSeverity,
    kind: AI_CATEGORY_LABEL[f.detail.category as AiCategory] ?? "Something unusual",
    agent: f.vmId ? (agentName.get(f.vmId) ?? null) : null,
    hosts: Array.isArray(f.detail.hosts) ? (f.detail.hosts as unknown[]).filter((h): h is string => typeof h === "string") : [],
    ...emailExtras(f.review, f.emailAnyway, f.hosts),
  }));
  // One finding: straight to its page. Several: the Findings tab.
  const link = orgLink(emailBaseUrl(), organizationId, due.length === 1 ? findingHref(due[0]!.id) : "/dashboard/activity?tab=findings");
  const name = org?.name ?? "your organization";
  const why = settings.logReviewNotify === "admins" ? `Every owner and admin of ${name} gets this.` : `You were chosen to get emails about findings for ${name}.`;
  const subject = `${org?.name ?? "Your organization"}: ${due[0]!.status === "high" ? "high-risk traffic from your agents" : "AI Log Review found something in your agents' traffic"}`;
  const template = React.createElement(AiFindingsTemplate, { organizationName: org?.name ?? "Your organization", findings: lines, more: due.length - lines.length, link, why });
  // At once, not one after another: on the ingest path the firewall's shipper is waiting.
  const sent = await Promise.allSettled(to.map((address) => sendEmail(address, subject, template)));
  for (const r of sent) if (r.status === "rejected") console.error("[ai-findings] email failed", { organizationId, error: r.reason });
  return lines.map((l) => l.severity);
}

/**
 * The findings a batch added, from the activity ingest (only rows it really inserted, so a batch
 * the firewall ships twice adds nothing). Sends when one is at or above Notify from and the
 * throttle allows; otherwise `flushHeldFindings` sends it later. A batch of only low findings sends
 * nothing and leaves the mark where it was. Returns the severities the email listed (empty when
 * none went out). Never throws.
 */
export async function notifyFindings(organizationId: string, inserted: readonly InsertedFinding[]): Promise<LogReviewSeverity[]> {
  try {
    const settings = await settingsOf(organizationId);
    if (!settings) return [];
    const due = findingsToNotify(inserted, settings.logReviewNotifyMinSeverity);
    if (due.length === 0) return [];
    return await sendPending(organizationId, settings, due[0]!.status === "high");
  } catch (error) {
    console.error("[ai-findings] notify failed", { organizationId, error });
    return [];
  }
}

/**
 * Every org whose throttle has run out and that still has findings no email covered: send them.
 * Run every five minutes (the `log-review-flush` cron job, `app/(cron)/lib/jobs.ts`), so a held finding waits at most about
 * twenty minutes even when nothing else comes in. Returns how many orgs were emailed.
 */
export async function flushHeldFindings(): Promise<number> {
  // A job that never started gets one more send; an investigation that never finished must not
  // hold its email back.
  await resendStuckInvestigations();
  await giveUpStaleInvestigations().catch((error) => console.error("[ai-findings] could not give up stale investigations", { error: (error as Error)?.name }));
  await giveUpStaleTurns().catch((error) => console.error("[ai-findings] could not give up stale session turns", { error: (error as Error)?.name }));
  const due = (await db.execute(sql`
    select s.organization_id as id
    from egress_ai_settings s
    where s.log_review_enabled and s.log_review_notify <> 'nobody'
      and (s.log_review_notified_at is null or s.log_review_notified_at < now() - make_interval(mins => ${NOTIFY_THROTTLE_MINUTES}))
      and exists (
        select 1 from agent_activity a
        left join ai_finding_review r on r.activity_id = a.id
        left join ai_finding_review hr on hr.activity_id = r.repeat_of
        where a.organization_id = s.organization_id and a.source = 'ai_review'
          and not (a.detail ? 'falseAlarm')
          and a.occurred_at > now() - interval '2 days'
          and ${READY_SQL}
          and ${READY_AT} > coalesce(s.log_review_notified_at, now() - ${FIRST_LOOKBACK})
          and ${statusRank(sql`a.status`)} >= greatest(${statusRank(sql`s.log_review_notify_min_severity`)}, ${EMAIL_MIN_RANK})
      )
    limit 500
  `)) as unknown as { rows: Array<{ id: string }> };
  let sent = 0;
  for (const { id } of due.rows) {
    try {
      const settings = await settingsOf(id);
      if (settings && (await sendPending(id, settings, false)).length > 0) sent++;
    } catch (error) {
      console.error("[ai-findings] flush failed", { organizationId: id, error });
    }
  }
  return sent;
}
