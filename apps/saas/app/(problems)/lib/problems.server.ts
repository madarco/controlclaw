import "server-only";
import { isSelfHosted } from "@/lib/runtime-env";
import { billing } from "@/lib/billing/server";
import { and, desc, eq, gte, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { problem, orgProblemSettings, type Problem, type ProblemSeverity } from "@/lib/db/schema/problems";
import { vm, type VmStopReason } from "@/lib/db/schema/vm";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { organization } from "@/lib/db/schema/auth";
import { agentActivity } from "@/lib/db/schema/activity";
import { agentMetric } from "@/lib/db/schema/metrics";
import { channelConnection } from "@/lib/db/schema/channels";
import { agentLlmBinding, llmCredential, orgAiQuota } from "@/lib/db/schema/llm";
import { googleAccount } from "@/lib/db/schema/google";
import { mcpServer } from "@/lib/db/schema/mcp-servers";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { agentKillSwitch } from "@/lib/db/schema/kill-switch";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { findOrgMitmBox } from "@/app/(mitm)/lib/firewall-commands.server";
import { noticeServerBack, noticeServerOff } from "@/app/(vm)/lib/stop-reason.server";
import { liveStopReason, OPENCLAW_DOCTOR_MAX_MS } from "@/app/(vm)/lib/openclaw-doctor";
import { includedAiPaused } from "@/app/(llm)/lib/gateway-credit.server";
import { firewallReaches, firewallUp } from "@/app/(health)/lib/health-rules";
import {
  APP_AUTH_RE,
  cronJobOf,
  APP_FAILS_IN_A_ROW,
  COUNTED,
  countedRule,
  agentOffline,
  HELD,
  JOB_FAILS_IN_A_ROW,
  MCP_SIGNIN_CODES,
  OPENCLAW_DOWN_STATES,
  openclawDownReason,
  RUN_LOOKBACK_MS,
  SAMPLED,
  SAMPLE_STALE_MS,
  WATCH_STALE_MS,
  byWorst,
  channelDown,
  classifyEgress,
  countFailures,
  diskSeverity,
  failedInARow,
  problemKey,
  problemText,
  providerName,
  type ChannelSampleFact,
  type EgressFact,
  type ProblemKind,
} from "./problem-rules";
import type { ProblemView } from "./problems.schema";
import { backupProblem, backupsEnabled, backupSummary } from "@/lib/db/pglite-backup";

/**
 * The problems list (docs/features/problems.md). Three writers, all coded checks and all metadata:
 * the activity ingest (model refusals on the agent's traffic), the agent's minute sample (OpenClaw,
 * channels, disk) and `sweepProblems`, every five minutes, over what the console already stores.
 */

type Condition = { vmId: string | null; kind: ProblemKind; target?: string; severity: ProblemSeverity; reason?: string | null; detail?: Record<string, string | number | null> };

const LIVE = sql`${problem.state} <> 'resolved'`;

/**
 * A condition that holds now: the row is created `watching` and opens once it has held for the
 * kind's `HELD` time (at once for a kind with none). Severity, reason and labels follow the latest
 * observation.
 */
export async function holdCondition(organizationId: string, c: Condition, at: Date): Promise<void> {
  const holdMs = HELD[c.kind] ?? 0;
  const target = c.target ?? "";
  // As UTC text: a JS Date in raw SQL goes out in the process's time zone, and these columns are
  // `timestamp without time zone`, written in UTC.
  const openBy = new Date(at.getTime() - holdMs).toISOString();
  const atText = at.toISOString();
  await db
    .insert(problem)
    .values({
      id: cuid(),
      organizationId,
      vmId: c.vmId,
      kind: c.kind,
      target,
      key: problemKey(c.vmId, c.kind, target),
      severity: c.severity,
      state: holdMs === 0 ? "open" : "watching",
      reason: c.reason ?? null,
      firstSeenAt: at,
      lastSeenAt: at,
      openedAt: holdMs === 0 ? at : null,
      detail: c.detail ?? {},
    })
    .onConflictDoUpdate({
      target: [problem.organizationId, problem.key],
      targetWhere: LIVE,
      set: {
        lastSeenAt: sql`greatest(${problem.lastSeenAt}, excluded.last_seen_at)`,
        severity: sql`excluded.severity`,
        reason: sql`excluded.reason`,
        detail: sql`excluded.detail`,
        state: sql`case when ${problem.state} = 'open' or ${problem.firstSeenAt} <= ${openBy}::timestamp then 'open' else 'watching' end`,
        openedAt: sql`coalesce(${problem.openedAt}, case when ${problem.firstSeenAt} <= ${openBy}::timestamp then ${atText}::timestamp end)`,
      },
    });
}

/** The live rows behind these keys stop: open ones resolve, watching ones are dropped. */
export async function clearProblems(organizationId: string, keys: readonly string[], at: Date): Promise<void> {
  if (keys.length === 0) return;
  await db
    .update(problem)
    .set({ state: "resolved", resolvedAt: at })
    .where(and(eq(problem.organizationId, organizationId), inArray(problem.key, [...keys]), eq(problem.state, "open")));
  await db.delete(problem).where(and(eq(problem.organizationId, organizationId), inArray(problem.key, [...keys]), eq(problem.state, "watching")));
}

/**
 * Brings one family of conditions in line with what holds now: each one in `now` is held, and every
 * live row of `kinds` (for `vmId`, when given) that is not in it is cleared.
 */
async function reconcile(
  organizationId: string,
  kinds: readonly ProblemKind[],
  conditions: readonly Condition[],
  at: Date,
  vmId?: string,
  /** The live rows, when the caller already read them. */
  known?: ReadonlyArray<{ key: string; kind: string }>,
): Promise<void> {
  const live = known
    ? known.filter((r) => kinds.includes(r.kind as ProblemKind))
    : await db
        .select({ key: problem.key })
        .from(problem)
        .where(and(eq(problem.organizationId, organizationId), LIVE, inArray(problem.kind, [...kinds]), vmId ? eq(problem.vmId, vmId) : undefined));
  const want = new Set(conditions.map((c) => problemKey(c.vmId, c.kind, c.target ?? "")));
  for (const c of conditions) await holdCondition(organizationId, c, at);
  await clearProblems(
    organizationId,
    live.map((r) => r.key).filter((k) => !want.has(k)),
    at,
  );
}

// ---- The agent's traffic: model refusals ------------------------------------------------------

/**
 * One batch of egress rows the ingest really inserted (so a batch shipped twice counts once). Model
 * refusals count towards their kind; a call that got through closes the refusals before it.
 * Never throws: the firewall's shipper is waiting on the route.
 */
export async function recordEgressProblems(organizationId: string, rows: readonly EgressFact[]): Promise<void> {
  try {
    // The firewall says which agent made each request; only this organization's agents count.
    const named = [...new Set(rows.map((r) => r.vmId).filter((v): v is string => !!v))];
    if (named.length === 0) return;
    const mine = new Set(
      (
        await db
          .select({ id: vm.id })
          .from(vm)
          .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), inArray(vm.id, named)))
      ).map((v) => v.id),
    );
    const { failures, oks } = classifyEgress(rows.filter((r) => r.vmId && mine.has(r.vmId)));
    for (const f of failures) await countModelFailures(organizationId, f.vmId, f.kind, f.host, f.n, f.lastAt);
    if (oks.size > 0) await closeOnSuccess(organizationId, oks);
  } catch (error) {
    console.error("[problems] egress check failed", { organizationId, error });
  }
}

async function countModelFailures(organizationId: string, vmId: string, kind: ProblemKind, host: string, n: number, at: Date): Promise<void> {
  const rule = countedRule(kind, host)!;
  const key = problemKey(vmId, kind, host);
  for (let attempt = 0; attempt < 2; attempt++) {
    const done = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(problem)
        .where(and(eq(problem.organizationId, organizationId), eq(problem.key, key), LIVE))
        .for("update");
      const next = countFailures(row ?? null, n, at, rule);
      if (row) {
        await tx
          .update(problem)
          .set({
            count: next.count,
            windowStart: next.windowStart,
            state: next.state,
            openedAt: row.openedAt ?? (next.state === "open" ? at : null),
            lastSeenAt: row.lastSeenAt > at ? row.lastSeenAt : at,
          })
          .where(eq(problem.id, row.id));
        return true;
      }
      const inserted = await tx
        .insert(problem)
        .values({
          id: cuid(),
          organizationId,
          vmId,
          kind,
          target: host,
          key,
          severity: rule.severity,
          state: next.state,
          count: next.count,
          windowStart: next.windowStart,
          firstSeenAt: at,
          lastSeenAt: at,
          openedAt: next.state === "open" ? at : null,
          detail: { name: providerName(host) },
        })
        .onConflictDoNothing()
        .returning({ id: problem.id });
      return inserted.length > 0;
    });
    // Another batch inserted the row between our read and our insert: count again on top of it.
    if (done) return;
  }
}

async function closeOnSuccess(organizationId: string, oks: Map<string, Date>): Promise<void> {
  const kinds = (Object.keys(COUNTED) as ProblemKind[]).filter((k) => COUNTED[k]!.resetsOnOk);
  const live = await db
    .select({ key: problem.key, vmId: problem.vmId, target: problem.target, lastSeenAt: problem.lastSeenAt })
    .from(problem)
    .where(and(eq(problem.organizationId, organizationId), LIVE, inArray(problem.kind, kinds)));
  const done = live.filter((p) => {
    const ok = oks.get(`${p.vmId}|${p.target}`);
    return ok && ok > p.lastSeenAt;
  });
  if (done.length) await clearProblems(organizationId, done.map((p) => p.key), new Date());
}

// ---- The agent's minute sample ------------------------------------------------------------------

export type SampleFacts = { ts: number; openclaw?: string; channels?: ChannelSampleFact[]; diskPct: number | null; diskVolume: string | null };

/**
 * The newest sample of a batch, from the `metric` sink: the agent ships right after it samples, so
 * that one is how the agent is now (its clock may be off, so its time is not used). Never throws.
 */
export async function recordSampleProblems(organizationId: string, vmId: string, s: SampleFacts, now: Date): Promise<void> {
  try {
    const at = now;
    // One read of what is live for this agent; a healthy agent then costs nothing more.
    const live = await db
      .select({ key: problem.key, kind: problem.kind })
      .from(problem)
      .where(and(eq(problem.organizationId, organizationId), eq(problem.vmId, vmId), LIVE, inArray(problem.kind, [...SAMPLED])));
    const disk = diskSeverity(s.diskPct, live.some((r) => r.kind === "disk_full"));
    await reconcile(
      organizationId,
      ["disk_full"],
      disk ? [{ vmId, kind: "disk_full", severity: disk, detail: { pct: Math.round(s.diskPct!), volume: s.diskVolume } }] : [],
      at,
      vmId,
      live,
    );
    // An older agent sends neither field: its OpenClaw and channels are not checked.
    // OpenClaw runs again (a reboot starts it, whatever stopped it before): a reason for its stop
    // no longer holds. One indexed update that matches nothing on a healthy agent. An OpenClaw
    // doctor run's only once it is over: a sample taken before it stopped OpenClaw would end it.
    if (s.openclaw === "running") {
      const doctorOver = new Date(at.getTime() - OPENCLAW_DOCTOR_MAX_MS).toISOString();
      await db
        .update(vm)
        .set({ stopReason: null })
        .where(
          and(
            eq(vm.id, vmId),
            sql`${vm.stopReason}->>'layer' = 'openclaw' and (${vm.stopReason}->>'kind' <> 'doctor' or ${vm.stopReason}->>'at' < ${doctorOver})`,
          ),
        );
    }
    if (s.openclaw !== undefined) {
      // Facts read only when OpenClaw is not running: a healthy agent costs nothing more.
      const reason = OPENCLAW_DOWN_STATES.includes(s.openclaw) || s.openclaw === "stopped" ? openclawDownReason(s.openclaw, { ...(await openclawFacts(vmId, s.openclaw)), now: at }) : null;
      await reconcile(organizationId, ["openclaw_down"], reason ? [{ vmId, kind: "openclaw_down", severity: "err", reason }] : [], at, vmId, live);
    }
    const downTypes = (s.channels ?? []).filter(channelDown);
    if (s.channels !== undefined && (downTypes.length > 0 || live.some((r) => r.kind === "channel_disconnected"))) {
      // Only connections the console set up and that are live on this agent: a channel OpenClaw
      // lists without one is not ours to report.
      const connections = await db
        .select({ id: channelConnection.id, type: channelConnection.type })
        .from(channelConnection)
        .where(and(eq(channelConnection.organizationId, organizationId), eq(channelConnection.vmId, vmId), eq(channelConnection.state, "active")));
      const down = connections.flatMap((c) => {
        const sample = downTypes.find((x) => x.type === c.type);
        return sample ? [{ vmId, kind: "channel_disconnected" as const, target: c.id, severity: "err" as const, reason: sample.reason, detail: { name: c.type } }] : [];
      });
      await reconcile(organizationId, ["channel_disconnected"], down, at, vmId, live);
    }
  } catch (error) {
    console.error("[problems] sample check failed", { organizationId, vmId, error });
  }
}

/** How long a new agent takes to report its first software: a report this soon after creation is not an update. */
const NEW_BOX_MS = 60 * 60_000;

/**
 * What says whether a down OpenClaw is a problem: a stop someone made (a reason from the console,
 * the emergency stop, an OpenClaw doctor run: docs/features/stop-reasons.md) and when the agent was
 * last updated (a confirmed Update, or new software reported).
 */
async function openclawFacts(vmId: string, state: string): Promise<{ stoppedOnPurpose: boolean; lastUpdateAt: Date | null }> {
  const [row, kill, update] = await Promise.all([
    db.query.vm.findFirst({ where: eq(vm.id, vmId), columns: { stopReason: true, softwareAt: true, createdAt: true } }),
    state === "stopped" ? db.query.agentKillSwitch.findFirst({ where: eq(agentKillSwitch.vmId, vmId), columns: { state: true } }) : null,
    db.query.agentUpdateChange.findFirst({
      where: and(eq(agentUpdateChange.vmId, vmId), eq(agentUpdateChange.purpose, "update"), eq(agentUpdateChange.status, "applied")),
      orderBy: [desc(agentUpdateChange.createdAt)],
      columns: { createdAt: true, updatedAt: true },
    }),
  ]);
  const reason = liveStopReason(row?.stopReason);
  const stoppedOnPurpose = (!!reason && reason.kind !== "unexpected") || (!!kill && kill.state !== "off");
  // New software reported counts as an update, but not a new agent's first report (its software is
  // as old as the box).
  const softwareChanged = row?.softwareAt && row.softwareAt.getTime() - row.createdAt.getTime() > NEW_BOX_MS ? row.softwareAt : null;
  const times = [update?.updatedAt ?? update?.createdAt, softwareChanged].filter((d): d is Date => !!d);
  return { stoppedOnPurpose, lastUpdateAt: times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : null };
}

// ---- The sweep ----------------------------------------------------------------------------------

const RUN_FAILED = new Set(["failed", "timed_out"]);
/** The firewall's inbox states that mean the agent's mail does not work (mitm-agent agentmail-store.ts). */
const MAILBOX_BROKEN = ["needs_key", "setup_failed"] as const;
const RUN_DONE = new Set(["succeeded", "failed", "timed_out", "cancelled"]);

/** What the console already stores, as conditions, for one organization. */
async function storedConditions(organizationId: string, now: Date): Promise<{ kinds: ProblemKind[]; conditions: Condition[] }> {
  const since = new Date(now.getTime() - RUN_LOOKBACK_MS);
  const [box, agents, quota, includedUse, credentials, google, mcp, mail, appRuns, jobRuns] = await Promise.all([
    findOrgMitmBox(organizationId),
    // Off ones too: one stopped unexpectedly is a problem until it is heard from or started.
    db.query.vm.findMany({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), inArray(vm.status, ["running", "starting", "stopping", "off"])),
      columns: { id: true, organizationId: true, role: true, status: true, updatedAt: true, stopReason: true, hetznerServerId: true, samplesSeenAt: true },
    }),
    db.query.orgAiQuota.findFirst({ where: eq(orgAiQuota.organizationId, organizationId), columns: { state: true } }),
    db
      .select({ vmId: agentLlmBinding.vmId })
      .from(agentLlmBinding)
      .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
      .where(and(eq(llmCredential.organizationId, organizationId), ne(agentLlmBinding.state, "removed"), eq(llmCredential.provider, "controlclaw_included")))
      .limit(1),
    // Credentials an agent uses whose sign-in failed.
    db
      .selectDistinct({ id: llmCredential.id, provider: llmCredential.provider, kind: llmCredential.kind, label: llmCredential.label })
      .from(llmCredential)
      .innerJoin(agentLlmBinding, and(eq(agentLlmBinding.credentialId, llmCredential.id), ne(agentLlmBinding.state, "removed")))
      .where(and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.state, "failed"))),
    db.query.googleAccount.findMany({ where: and(eq(googleAccount.organizationId, organizationId), eq(googleAccount.state, "failed")), columns: { id: true, accountLabel: true } }),
    db.query.mcpServer.findMany({ where: and(eq(mcpServer.organizationId, organizationId), ne(mcpServer.state, "removed")), columns: { id: true, name: true, state: true } }),
    // An inbox an agent has whose key is gone or whose setup failed. The organization's own AgentMail
    // status is no use here: `disconnected` there means it was never set up.
    db.query.agentmailInbox.findMany({
      where: and(eq(agentmailInbox.organizationId, organizationId), isNotNull(agentmailInbox.vmId), inArray(agentmailInbox.status, [...MAILBOX_BROKEN])),
      columns: { id: true, vmId: true, address: true, status: true },
    }),
    db
      .select({ vmId: agentActivity.vmId, detail: agentActivity.detail, occurredAt: agentActivity.occurredAt })
      .from(agentActivity)
      .where(and(eq(agentActivity.organizationId, organizationId), eq(agentActivity.source, "connector_run"), gte(agentActivity.occurredAt, since)))
      .orderBy(desc(agentActivity.occurredAt))
      .limit(2000),
    db
      .select({ vmId: agentActivity.vmId, status: agentActivity.status, detail: agentActivity.detail })
      .from(agentActivity)
      .where(
        and(
          eq(agentActivity.organizationId, organizationId),
          eq(agentActivity.source, "agent_run"),
          gte(agentActivity.occurredAt, since),
          sql`${agentActivity.detail}->>'trigger' = 'cron'`,
        ),
      )
      .orderBy(desc(agentActivity.occurredAt))
      .limit(2000),
  ]);
  const conditions: Condition[] = [];

  const usesIncluded = includedUse.length > 0;
  if (usesIncluded && quota?.state === "exhausted") conditions.push({ vmId: null, kind: "included_used_up", severity: "err" });
  if (usesIncluded && (await includedAiPaused(now))) conditions.push({ vmId: null, kind: "included_paused", severity: "err" });

  for (const c of credentials) {
    if (c.provider === "controlclaw_included") continue;
    conditions.push({ vmId: null, kind: "model_signin_failed", target: c.id, severity: "err", detail: { name: c.label || null, provider: c.provider, credKind: c.kind } });
  }
  for (const g of google) conditions.push({ vmId: null, kind: "google_signin_failed", target: g.id, severity: "err", detail: { name: g.accountLabel } });
  for (const m of mail) conditions.push({ vmId: m.vmId, kind: "mailbox_disconnected", target: m.id, severity: "err", reason: m.status, detail: { name: m.address } });

  // MCP servers: signed out on the firewall, or the newest call to it in the last day was refused
  // for its sign-in (the firewall tried a refresh first).
  const newestByService = new Map<string, (typeof appRuns)[number][]>();
  for (const r of appRuns) {
    const service = typeof r.detail.service === "string" ? r.detail.service : null;
    if (!service) continue;
    const list = newestByService.get(service) ?? [];
    list.push(r);
    newestByService.set(service, list);
  }
  for (const s of mcp) {
    const newest = newestByService.get(`mcp:${s.name}`)?.[0];
    const refused = newest && newest.detail.ok !== true && MCP_SIGNIN_CODES.includes(String(newest.detail.errorCode ?? ""));
    if (s.state === "reauth_required" || refused) conditions.push({ vmId: null, kind: "mcp_signin_needed", target: s.id, severity: "err", detail: { name: s.name } });
  }
  for (const [service, runs] of newestByService) {
    if (service.startsWith("mcp:")) continue;
    // A run that ran and failed: a call a rule blocked or held has no `ok: false`.
    const failed = (r: (typeof runs)[number]) => r.detail.ok === false && APP_AUTH_RE.test(String(r.detail.errorCode ?? ""));
    if (failedInARow(runs, APP_FAILS_IN_A_ROW, failed)) {
      const label = typeof runs[0]!.detail.appName === "string" ? runs[0]!.detail.appName : service;
      conditions.push({ vmId: null, kind: "app_failing", target: service.slice(0, 120), severity: "warn", detail: { name: label as string } });
    }
  }

  // Scheduled jobs: the same session failing its newest runs in a row.
  const jobs = new Map<string, (typeof jobRuns)[number][]>();
  for (const r of jobRuns) {
    // A run still going (or one the agent could not read) says nothing yet: counting it would close
    // the problem on every sweep that lands mid-run.
    if (!RUN_DONE.has(r.status)) continue;
    const session = typeof r.detail.sessionKey === "string" ? cronJobOf(r.detail.sessionKey) : null;
    if (!r.vmId || !session) continue;
    const k = `${r.vmId}|${session}`;
    const list = jobs.get(k) ?? [];
    list.push(r);
    jobs.set(k, list);
  }
  for (const [k, runs] of jobs) {
    if (failedInARow(runs, JOB_FAILS_IN_A_ROW, (r) => RUN_FAILED.has(r.status))) {
      const [vmId, session] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
      conditions.push({ vmId, kind: "job_failing", target: session.slice(0, 200), severity: "warn" });
    }
  }

  // The firewall and the agents behind it, the way the overview's red line reads them. A box that
  // went quiet is looked up at Hetzner (that box only): off, with no reason, is a stop nobody made
  // here (docs/features/stop-reasons.md), and replaces "down" or "unreachable".
  // What this sweep found: the reason it wrote for a box found off, or null for one heard from again.
  const stoppedHere = new Map<string, VmStopReason | null>();
  const live = agents.filter((a) => a.status !== "off");
  if (box && agents.length > 0) {
    const fw = { exists: true, status: box.status, lastSeenAt: box.lastSeenAt, serviceStatus: box.serviceStatus };
    if (box.status === "running" && box.lastSeenAt && !firewallUp(fw, now)) {
      // Looked up even while every agent is paused: they get no internet when they start again.
      const off = await offWithoutReason(box, now);
      if (off) stoppedHere.set(box.id, off);
      else if (live.length > 0) conditions.push({ vmId: null, kind: "firewall_down", target: "firewall", severity: "err" });
    } else if (live.length > 0 && firewallUp(fw, now)) {
      const before = await samplesBeforeTheColumn(live.filter((a) => !a.samplesSeenAt).map((a) => a.id), now);
      for (const a of live) {
        const reach = box.agentsReach?.agents[a.id];
        const reached = firewallReaches(reach, now, a.updatedAt);
        if (reach && reached === false) {
          const off = await offWithoutReason(a, now);
          if (off) stoppedHere.set(a.id, off);
          else conditions.push({ vmId: a.id, kind: "agent_unreachable", severity: "err" });
        } else if (a.status === "running" && agentOffline({ reached: reached === true && reach?.ok === true, lastSampleAt: a.samplesSeenAt ?? before.get(a.id) ?? null, changedAt: a.updatedAt }, now)) {
          conditions.push({ vmId: a.id, kind: "agent_offline", severity: "err" });
        }
      }
    }
  }
  // Heard from since: started outside the console. The firewall's check-in, an agent's reach.
  if (box?.status === "off" && (await noticeServerBack(box, box.lastSeenAt))) stoppedHere.set(box.id, null);
  for (const a of agents) {
    const reach = box?.agentsReach?.agents[a.id];
    if (a.status === "off" && reach?.ok && (await noticeServerBack(a, new Date(reach.at)))) stoppedHere.set(a.id, null);
  }
  // The reason as it is now: written by this sweep, or the row's.
  const unexpected = (row: { id: string; status: string; stopReason: VmStopReason | null }) => {
    const reason = stoppedHere.has(row.id) ? stoppedHere.get(row.id)! : row.status === "off" ? row.stopReason : null;
    return reason?.kind === "unexpected" ? reason : null;
  };
  const fw = box ? unexpected(box) : null;
  if (fw) conditions.push({ vmId: null, kind: "stopped_unexpectedly", target: "firewall", severity: "err", reason: fw.how });
  for (const a of agents) {
    const lost = unexpected(a);
    if (lost) conditions.push({ vmId: a.id, kind: "stopped_unexpectedly", target: "server", severity: "err", reason: lost.how });
  }

  // A self-hosted console on PGlite: its own nightly backup. Every organization gets it (a
  // self-hosted console has one). Read from the backups folder, never from the error text.
  if (backupsEnabled()) {
    try {
      const b = backupProblem(backupSummary(), now);
      if (b) conditions.push({ vmId: null, kind: "db_backup_failed", target: "database", severity: b.severity, reason: b.reason, detail: { why: b.why } });
    } catch (error) {
      conditions.push({ vmId: null, kind: "db_backup_failed", target: "database", severity: "err", reason: "failed", detail: { why: "the backups folder could not be read" } });
      console.error("[problems] could not read the database backups", error);
    }
  }

  // A self-hosted console's agents in Docker whose way out could not be locked to the firewall,
  // because their host does not answer (`markEgressPending`). Never queried in the cloud.
  if (isSelfHosted()) {
    const pending = await db
      .select({ id: vm.id, since: sql<string | null>`${vm.docker}->>'egressPendingSince'`, why: sql<string | null>`${vm.docker}->>'egressPendingWhy'` })
      .from(vm)
      .where(
        and(
          eq(vm.organizationId, organizationId),
          eq(vm.provider, "docker"),
          eq(vm.role, "openclaw"),
          sql`${vm.docker}->>'egressPendingSince' is not null`,
          // A stopped container has no way out: only those that may run.
          sql`${vm.status} <> 'off'`,
          sql`coalesce((${vm.docker}->>'egressLocked')::boolean, false) = false`,
        ),
      );
    for (const p of pending) conditions.push({ vmId: p.id, kind: "docker_egress_unlocked", target: "egress", severity: "err", reason: p.why === "stop_failed" ? "stop_failed" : "unreachable", detail: { since: p.since } });

    // Its Docker hosts where another program holds the front proxy's port (the host's check and
    // every sync of the proxy keep `lastCheck.pages`). Closes when a check or a sync finds it free.
    const taken = await db
      .select({ id: dockerHost.id, problem: sql<string | null>`${dockerHost.lastCheck}->'pages'->>'problem'` })
      .from(dockerHost)
      .where(and(eq(dockerHost.organizationId, organizationId), sql`${dockerHost.lastCheck}->'pages'->>'ok' = 'false'`));
    for (const h of taken) conditions.push({ vmId: null, kind: "docker_pages_port_taken", target: h.id, severity: "err", reason: "taken", detail: { problem: h.problem } });
  }

  return {
    kinds: [
      "docker_egress_unlocked",
      "docker_pages_port_taken",
      "db_backup_failed",
      "included_used_up",
      "included_paused",
      "model_signin_failed",
      "google_signin_failed",
      "mailbox_disconnected",
      "mcp_signin_needed",
      "app_failing",
      "job_failing",
      "firewall_down",
      "agent_unreachable",
      "agent_offline",
      "stopped_unexpectedly",
    ],
    conditions,
  };
}

/**
 * For an agent with no `samples_seen_at` yet (the console deployed while it could not report): its
 * newest stored minute sample, so an agent already offline keeps its problem. The box's own time,
 * which is all there was before the column; it goes once the agent reports.
 */
async function samplesBeforeTheColumn(vmIds: string[], now: Date): Promise<Map<string, Date>> {
  if (!vmIds.length) return new Map();
  const rows = await db
    .select({ vmId: agentMetric.vmId, at: sql<Date>`max(${agentMetric.bucket})` })
    .from(agentMetric)
    .where(and(inArray(agentMetric.vmId, vmIds), eq(agentMetric.resolution, "minute"), gte(agentMetric.bucket, new Date(now.getTime() - 48 * 60 * 60_000))))
    .groupBy(agentMetric.vmId);
  return new Map(rows.map((r) => [r.vmId, new Date(r.at)]));
}

/** `noticeServerOff` for the sweep: a Hetzner that does not answer is not a reason to fail the sweep. */
async function offWithoutReason(row: Parameters<typeof noticeServerOff>[0], now: Date): Promise<VmStopReason | null> {
  try {
    return await noticeServerOff(row, now);
  } catch (error) {
    console.error("[problems] could not ask Hetzner about a quiet box", { vmId: row.id, error });
    return null;
  }
}

/** Closes what went quiet: traffic refusals that stopped, samples that stopped coming, stale watches. */
async function closeQuiet(organizationId: string, now: Date): Promise<void> {
  const live = await db
    .select({ key: problem.key, kind: problem.kind, state: problem.state, lastSeenAt: problem.lastSeenAt })
    .from(problem)
    .where(and(eq(problem.organizationId, organizationId), LIVE));
  const quiet = live.filter((p) => {
    const age = now.getTime() - p.lastSeenAt.getTime();
    const counted = COUNTED[p.kind as ProblemKind];
    if (counted) return p.state === "watching" ? age > Math.max(counted.windowMs, WATCH_STALE_MS) : age > counted.quietMs;
    if (SAMPLED.includes(p.kind as ProblemKind)) return age > SAMPLE_STALE_MS;
    return false;
  });
  await clearProblems(organizationId, quiet.map((p) => p.key), now);
}

/**
 * An agent's model changed (a binding or a credential was added, replaced or removed): what was
 * refused before says nothing about the new one, so its model problems close. A credential change
 * closes every agent's.
 */
export async function clearModelProblems(organizationId: string, vmId?: string | null, at: Date = new Date()): Promise<void> {
  const kinds = (Object.keys(COUNTED) as ProblemKind[]).filter((k) => k.startsWith("model_"));
  const rows = await db
    .select({ key: problem.key })
    .from(problem)
    .where(and(eq(problem.organizationId, organizationId), LIVE, inArray(problem.kind, kinds), vmId ? eq(problem.vmId, vmId) : undefined));
  await clearProblems(organizationId, rows.map((r) => r.key), at);
}

/** One organization: stored conditions, then what went quiet. */
export async function sweepOrg(organizationId: string, now: Date = new Date()): Promise<void> {
  const { kinds, conditions } = await storedConditions(organizationId, now);
  await reconcile(organizationId, kinds, conditions, now);
  await closeQuiet(organizationId, now);
}

/**
 * Every organization with a firewall or agent that is not deleted, or with a problem still live.
 * Runs every five minutes (the `problems-sweep` cron job, `app/(cron)/lib/jobs.ts`). One organization failing does not stop the rest.
 */
export async function sweepProblems(now: Date = new Date()): Promise<{ orgs: number; failed: number }> {
  const rows = await db.execute(sql`
    select distinct organization_id as id from ${vm} where ${vm.organizationId} is not null and ${vm.status} <> 'deleting'
    union
    select distinct organization_id from ${problem} where ${problem.state} <> 'resolved'
  `);
  // The database backup is the console's own, so an organization with no box yet is checked too.
  if (backupsEnabled()) {
    const orgs = await db.execute(sql`select id from ${organization}`);
    (rows as unknown as { rows: Array<{ id: string | null }> }).rows.push(...(orgs as unknown as { rows: Array<{ id: string }> }).rows);
  }
  const ids = [...new Set((rows as unknown as { rows: Array<{ id: string | null }> }).rows.map((r) => r.id).filter((id): id is string => !!id))];
  let failed = 0;
  for (const id of ids) {
    try {
      // Stopped because its paid time ended: its boxes are off on purpose, not down.
      if (await billing.isStopped(id)) continue;
      await sweepOrg(id, now);
    } catch (error) {
      failed++;
      console.error("[problems] sweep failed", { organizationId: id, error });
    }
  }
  return { orgs: ids.length, failed };
}

/** Resolved rows go after 30 days, with the rest of the activity data. */
export async function pruneResolvedProblems(now: Date = new Date(), days = 30): Promise<number> {
  const gone = await db
    .delete(problem)
    .where(and(eq(problem.state, "resolved"), isNotNull(problem.resolvedAt), lt(problem.resolvedAt, new Date(now.getTime() - days * 86_400_000))))
    .returning({ id: problem.id });
  return gone.length;
}

// ---- Reading ------------------------------------------------------------------------------------

const agentLabel = (row: { name: string; config?: { metadata: unknown } | null }) => (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;

/** Open problems, worst first; one agent's, or the whole organization's. Watching rows are nobody's business. */
export async function listProblems(organizationId: string, opts: { vmId?: string; ownOnly?: boolean } = {}): Promise<ProblemView[]> {
  const scope = opts.vmId ? (opts.ownOnly ? eq(problem.vmId, opts.vmId) : or(eq(problem.vmId, opts.vmId), sql`${problem.vmId} is null`)) : undefined;
  const rows = await db
    .select()
    .from(problem)
    .where(and(eq(problem.organizationId, organizationId), eq(problem.state, "open"), scope))
    // Worst first in the query, so the limit drops the least of them.
    .orderBy(sql`case ${problem.severity} when 'err' then 0 else 1 end`, desc(problem.openedAt))
    .limit(200);
  return toViews(organizationId, rows);
}

export async function toViews(organizationId: string, rows: Problem[]): Promise<ProblemView[]> {
  const vmIds = [...new Set(rows.map((r) => r.vmId).filter((v): v is string => !!v))];
  const agents = vmIds.length
    ? await db.query.vm.findMany({
        where: and(eq(vm.organizationId, organizationId), inArray(vm.id, vmIds)),
        columns: { id: true, name: true },
        with: { config: { columns: { metadata: true } } },
      })
    : [];
  const names = new Map(agents.map((a) => [a.id, agentLabel(a)]));
  return [...rows].sort(byWorst).map((r) => {
    const { text, fix } = problemText({ kind: r.kind, vmId: r.vmId, target: r.target, reason: r.reason, severity: r.severity, detail: r.detail });
    return {
      id: r.id,
      kind: r.kind,
      vmId: r.vmId,
      agentName: r.vmId ? (names.get(r.vmId) ?? null) : null,
      severity: r.severity,
      text,
      fix,
      firstSeenAt: r.firstSeenAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      openedAt: (r.openedAt ?? r.firstSeenAt).toISOString(),
    };
  });
}

// ---- Settings -----------------------------------------------------------------------------------

export async function getProblemSettings(organizationId: string): Promise<{ emails: boolean; lastEmailAt: string | null }> {
  const row = await db.query.orgProblemSettings.findFirst({ where: eq(orgProblemSettings.organizationId, organizationId) });
  return { emails: row?.emails ?? true, lastEmailAt: row?.lastEmailAt?.toISOString() ?? null };
}

export async function setProblemEmails(organizationId: string, emails: boolean): Promise<{ emails: boolean; lastEmailAt: string | null }> {
  await db.insert(orgProblemSettings).values({ organizationId, emails }).onConflictDoUpdate({ target: orgProblemSettings.organizationId, set: { emails } });
  return getProblemSettings(organizationId);
}
