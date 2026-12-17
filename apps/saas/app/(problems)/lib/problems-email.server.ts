import "server-only";
import * as React from "react";
import { and, eq, gt, gte, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema/auth";
import { problem, orgProblemSettings, type Problem, type ProblemSeverity } from "@/lib/db/schema/problems";
import { vm } from "@/lib/db/schema/vm";
import { agentLlmBinding } from "@/lib/db/schema/llm";
import { googleAssignment } from "@/lib/db/schema/google";
import { mcpServerAssignment } from "@/lib/db/schema/mcp-servers";
import { agentActivity } from "@/lib/db/schema/activity";
import { sendEmail } from "@/lib/email";
import { emailBaseUrl, orgLink } from "@/lib/org-link";
import { ProblemsTemplate, type ProblemEmailLine } from "@/lib/emails/problems";
import { EMAIL_EVERY_MS, EMAIL_REPEAT_MS, RUN_LOOKBACK_MS, byWorst, emailSelection, problemScope, problemText, problemsEmailSubject } from "./problem-rules";

/**
 * The daily problems email (docs/features/problems.md#the-daily-email). Run every hour
 * (the `problems-email` cron job, `app/(cron)/lib/jobs.ts`): an organization gets one when its last was a day ago and a problem open
 * for half an hour is new or worse since it was last emailed. The day is claimed in one statement
 * before anything is sent, so two runs (or a retry) send one email.
 */

const agentLabel = (row: { name: string; config?: { metadata: unknown } | null }) => (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;

/**
 * Which agents each problem is about: its own agent, or for a sign-in, Google account, MCP server
 * or app the organization shares, the agents it is given to (an app: the agents that ran it in the
 * last day). Names only, sorted.
 */
async function agentsOf(organizationId: string, rows: readonly Problem[], now: Date): Promise<Map<string, string[]>> {
  const targets = (kind: string) => [...new Set(rows.filter((r) => r.kind === kind && !r.vmId && r.target).map((r) => r.target))];
  const [credentials, google, mcp, apps] = [targets("model_signin_failed"), targets("google_signin_failed"), targets("mcp_signin_needed"), targets("app_failing")];
  const [llmRows, googleRows, mcpRows, appRows] = await Promise.all([
    credentials.length
      ? db
          .selectDistinct({ target: agentLlmBinding.credentialId, vmId: agentLlmBinding.vmId })
          .from(agentLlmBinding)
          .where(and(eq(agentLlmBinding.organizationId, organizationId), inArray(agentLlmBinding.credentialId, credentials), ne(agentLlmBinding.state, "removed")))
      : [],
    google.length
      ? db
          .selectDistinct({ target: googleAssignment.accountId, vmId: googleAssignment.vmId })
          .from(googleAssignment)
          .where(and(eq(googleAssignment.organizationId, organizationId), inArray(googleAssignment.accountId, google)))
      : [],
    mcp.length
      ? db
          .selectDistinct({ target: mcpServerAssignment.serverId, vmId: mcpServerAssignment.vmId })
          .from(mcpServerAssignment)
          .where(and(eq(mcpServerAssignment.organizationId, organizationId), inArray(mcpServerAssignment.serverId, mcp), ne(mcpServerAssignment.state, "removed")))
      : [],
    apps.length
      ? db
          .selectDistinct({ target: sql<string>`${agentActivity.detail}->>'service'`, vmId: agentActivity.vmId })
          .from(agentActivity)
          .where(
            and(
              eq(agentActivity.organizationId, organizationId),
              eq(agentActivity.source, "connector_run"),
              gte(agentActivity.occurredAt, new Date(now.getTime() - RUN_LOOKBACK_MS)),
              inArray(sql<string>`${agentActivity.detail}->>'service'`, apps),
            ),
          )
      : [],
  ]);
  const byKind: Record<string, Map<string, Set<string>>> = {};
  const add = (kind: string, list: { target: string | null; vmId: string | null }[]) => {
    const m = (byKind[kind] = new Map());
    for (const r of list) if (r.target && r.vmId) m.set(r.target, (m.get(r.target) ?? new Set()).add(r.vmId));
  };
  add("model_signin_failed", llmRows);
  add("google_signin_failed", googleRows);
  add("mcp_signin_needed", mcpRows);
  add("app_failing", appRows);

  const vmIds = new Set<string>(rows.map((r) => r.vmId).filter((v): v is string => !!v));
  for (const m of Object.values(byKind)) for (const ids of m.values()) for (const id of ids) vmIds.add(id);
  const agents = vmIds.size
    ? await db.query.vm.findMany({
        where: and(eq(vm.organizationId, organizationId), inArray(vm.id, [...vmIds])),
        columns: { id: true, name: true },
        with: { config: { columns: { metadata: true } } },
      })
    : [];
  const names = new Map(agents.map((a) => [a.id, agentLabel(a)]));
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const ids = r.vmId ? [r.vmId] : [...(byKind[r.kind]?.get(r.target) ?? [])];
    out.set(r.id, ids.map((id) => names.get(id)).filter((n): n is string => !!n).sort((a, b) => a.localeCompare(b)));
  }
  return out;
}

async function ownersAndAdmins(organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, organizationId), or(eq(member.role, "owner"), eq(member.role, "admin"))));
  return [...new Set(rows.map((r) => r.email).filter(Boolean))];
}

/** One organization: sends when due. True when an email went out. */
export async function emailOrgProblems(organizationId: string, now: Date = new Date(), send: typeof sendEmail = sendEmail): Promise<boolean> {
  const settings = await db.query.orgProblemSettings.findFirst({ where: eq(orgProblemSettings.organizationId, organizationId) });
  if (settings && !settings.emails) return false;
  const open = await db.select().from(problem).where(and(eq(problem.organizationId, organizationId), eq(problem.state, "open")));
  // What earlier emails said about each key this week, closed rows included.
  const said = await db
    .select({ key: problem.key, severity: problem.emailedSeverity })
    .from(problem)
    .where(and(eq(problem.organizationId, organizationId), gt(problem.emailedAt, new Date(now.getTime() - EMAIL_REPEAT_MS))));
  const recent = new Map<string, ProblemSeverity>();
  for (const r of said) if (r.severity && (recent.get(r.key) !== "err")) recent.set(r.key, r.severity);
  const picked = emailSelection(open, settings?.lastEmailAt ?? null, now, recent);
  if (!picked) return false;
  const to = await ownersAndAdmins(organizationId);
  if (to.length === 0) return false;

  // The day, claimed before the email: a second run finds it taken and sends nothing.
  // UTC text, cast: a JS Date in raw SQL goes out in the process's time zone (see problems.server.ts).
  const dayAgo = new Date(now.getTime() - EMAIL_EVERY_MS).toISOString();
  const claimed = await db
    .insert(orgProblemSettings)
    .values({ organizationId, lastEmailAt: now })
    .onConflictDoUpdate({
      target: orgProblemSettings.organizationId,
      set: { lastEmailAt: now },
      setWhere: sql`${orgProblemSettings.emails} and (${orgProblemSettings.lastEmailAt} is null or ${orgProblemSettings.lastEmailAt} <= ${dayAgo}::timestamp)`,
    })
    .returning({ organizationId: orgProblemSettings.organizationId });
  if (claimed.length === 0) return false;

  // The day is given back if nothing went out, whatever failed: the next run tries again.
  const giveBack = () => db.update(orgProblemSettings).set({ lastEmailAt: settings?.lastEmailAt ?? null }).where(eq(orgProblemSettings.organizationId, organizationId));
  try {
    const [org, agents] = await Promise.all([
      db.query.organization.findFirst({ where: eq(organization.id, organizationId), columns: { name: true } }),
      agentsOf(organizationId, [...picked.fresh, ...picked.still], now),
    ]);
    const base = emailBaseUrl();
    const link = (path: string) => orgLink(base, organizationId, path);
    const line = (r: Problem): ProblemEmailLine => {
      const { text, fix } = problemText({ kind: r.kind, vmId: r.vmId, target: r.target, reason: r.reason, severity: r.severity, detail: r.detail });
      const names = agents.get(r.id) ?? [];
      return {
        severity: r.severity,
        agent: r.vmId ? (names[0] ?? null) : null,
        text,
        scope: problemScope(r.kind, r.vmId, names),
        fixUrl: fix ? link(fix.href) : null,
        fixLabel: fix?.label ?? null,
      };
    };
    // Worst first, as on the overview.
    const fresh = [...picked.fresh].sort(byWorst).map(line);
    const still = [...picked.still].sort(byWorst).map(line);
    const organizationName = org?.name ?? "Your organization";
    const subject = problemsEmailSubject(organizationName, fresh);
    const template = React.createElement(ProblemsTemplate, {
      organizationName,
      fresh,
      still,
      link: link("/dashboard"),
      settingsUrl: link("/settings/organization"),
    });
    const sent = await Promise.allSettled(to.map((address) => send(address, subject, template)));
    const failed = sent.filter((r) => r.status === "rejected");
    for (const r of failed) console.error("[problems] email failed", { organizationId, error: (r as PromiseRejectedResult).reason });
    if (failed.length === sent.length) {
      await giveBack();
      return false;
    }
  } catch (error) {
    await giveBack();
    throw new Error("Failed to send the problems email", { cause: error });
  }
  const ids = [...picked.fresh, ...picked.still];
  for (const severity of ["warn", "err"] as const) {
    const these = ids.filter((p) => p.severity === severity).map((p) => p.id);
    if (these.length) await db.update(problem).set({ emailedAt: now, emailedSeverity: severity }).where(inArray(problem.id, these));
  }
  return true;
}

/** Every organization with an open problem. One failing does not stop the rest. */
export async function emailProblems(now: Date = new Date()): Promise<{ emailed: number }> {
  const orgs = await db.selectDistinct({ id: problem.organizationId }).from(problem).where(eq(problem.state, "open"));
  let emailed = 0;
  for (const { id } of orgs) {
    try {
      if (await emailOrgProblems(id, now)) emailed++;
    } catch (error) {
      console.error("[problems] email run failed", { organizationId: id, error });
    }
  }
  return { emailed };
}
