import "server-only";
import { supportAddress } from "@/lib/support-address";
import { pairingOf } from "@/app/(vm)/lib/disk-pairing";
import { pairingOpts } from "@/app/(vm)/lib/disk-encryption";
import { runGetAgentTemplate } from "@/app/(templates)/lib/template-run.server";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm, firewallCommand } from "@/lib/db/schema/vm";

type VmRow = typeof vm.$inferSelect;
import { agentLlmBinding, llmCredential, orgAiQuota } from "@/lib/db/schema/llm";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { findOrgMitmBox, queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { runGetKillSwitch } from "@/app/(kill)/lib/kill-switch.server";
import { runGetAgentUpdate } from "@/app/(agents)/lib/agent-update.server";
import { runListAgentChannels } from "@/app/(channels)/lib/channels.server";
import { getGatewayCredit } from "@/app/(llm)/lib/gateway-credit.server";
import { listProblems } from "@/app/(problems)/lib/problems.server";
import { getVmHealthSummary, getVmPatchReport, runVmModelProbe, VmAgentHttpError } from "@/app/(vm)/lib/vm-command";
import {
  agentHasDoctor,
  agentLine,
  channelsStep,
  clockDriftMs,
  creditLine,
  firewallCallsLine,
  templateLine,
  doctorFixes,
  firewallLine,
  firewallUp,
  killLine,
  lineAsStep,
  modelStep,
  networkLine,
  openclawLine,
  resourcesView,
  patchesStep,
  systemLine,
  updateLine,
  worst,
  type BoxSummary,
  type ConsoleProbe,
  type FirewallFacts,
  type PatchReport, restartWaitingLine } from "./health-rules";
import {
  HEALTH_STEP_TITLES,
  type AgentHealthView,
  type AgentResourcesView,
  type HealthFix,
  type HealthLine,
  type HealthStepId,
  type HealthStepResult,
} from "./health.schema";

/**
 * The health check (docs/plans/health-check.md). Reads only what the console already reads today
 * plus the agent's `/health/summary` (numbers and states), and the firewall's own read of it.
 */

type Actor = { userId: string; memberRole: string };

const canManage = (role: string) => role === "owner" || role === "admin";

async function loadAgent(organizationId: string, vmId: string) {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  return row;
}

const agentLabel = (row: { name: string; config?: { metadata: unknown } | null }) =>
  (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;

function firewallFacts(box: VmRow | null | undefined): FirewallFacts {
  return box
    ? { exists: true, status: box.status, lastSeenAt: box.lastSeenAt, serviceStatus: box.serviceStatus }
    : { exists: false, status: null, lastSeenAt: null, serviceStatus: null };
}

const isSummary = (v: unknown): v is BoxSummary =>
  !!v && typeof v === "object" && typeof (v as BoxSummary).now === "number" && typeof (v as BoxSummary).openclaw === "object" && typeof (v as BoxSummary).memory === "object";

/** Ask the agent directly. Never throws: what went wrong is the answer. */
export async function probeAgent(agent: VmRow): Promise<ConsoleProbe> {
  // A transition the console may have missed is worth asking about; a server that is off is not.
  if (!["running", "starting", "stopping"].includes(agent.status)) return { kind: "skipped" };
  const start = Date.now();
  try {
    const raw = await getVmHealthSummary(agent);
    const at = Date.now();
    if (!isSummary(raw)) return { kind: "old" };
    return { kind: "ok", summary: raw, rttMs: at - start, at };
  } catch (err) {
    if (err instanceof VmAgentHttpError) {
      // 401/404: an agent build older than the health check answered. Caddy's 502-504: the
      // management service behind it is down.
      if (err.status === 401 || err.status === 404) return { kind: "old" };
      if (err.status >= 502 && err.status <= 504) return { kind: "down", reason: "service_down" };
      return { kind: "down", reason: "refused" };
    }
    if ((err as Error).name === "AbortError") return { kind: "down", reason: "timeout" };
    return { kind: "down", reason: "refused" };
  }
}

/**
 * Whether the agent's primary model is a ChatGPT sign-in (Codex), whose runtime is slow to start,
 * so a model test that runs out of time is a warning rather than a failure.
 */
export async function primaryIsSlowStart(vmId: string): Promise<boolean> {
  const rows = await db
    .select({ id: agentLlmBinding.id })
    .from(agentLlmBinding)
    .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
    .where(and(eq(agentLlmBinding.vmId, vmId), eq(agentLlmBinding.role, "primary"), ne(agentLlmBinding.state, "removed"), eq(llmCredential.provider, "openai_codex")))
    .limit(1);
  return rows.length > 0;
}

async function usesIncludedAi(vmId: string): Promise<boolean> {
  const rows = await db
    .select({ id: agentLlmBinding.id })
    .from(agentLlmBinding)
    .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
    .where(and(eq(agentLlmBinding.vmId, vmId), ne(agentLlmBinding.state, "removed"), eq(llmCredential.provider, "controlclaw_included")))
    .limit(1);
  return rows.length > 0;
}

/** Problems the quick status shows as lines; the rest (firewall, reach, OpenClaw, disk, included AI) it reads itself. */
const DOCTOR_PROBLEM_KINDS = new Set(["model_key_refused", "model_no_credit", "model_rate_limited", "channel_disconnected", "job_failing", "docker_egress_unlocked"]);

/** The quick status at the top of the Doctor tab: DB reads plus one short read of the agent. */
export async function runAgentHealth(organizationId: string, actor: Actor, vmId: string, now: Date = new Date()): Promise<AgentHealthView> {
  const agent = await loadAgent(organizationId, vmId);
  const [box, probe, kill, update, included, quota, credit] = await Promise.all([
    findOrgMitmBox(organizationId),
    probeAgent(agent),
    runGetKillSwitch(organizationId, actor.memberRole, now),
    runGetAgentUpdate(organizationId, vmId, { readBox: false }),
    usesIncludedAi(vmId),
    db.query.orgAiQuota.findFirst({ where: eq(orgAiQuota.organizationId, organizationId), columns: { state: true } }),
    getGatewayCredit(now),
  ]);
  const fw = firewallFacts(box);
  const fwUp = firewallUp(fw, now);
  const reach = box?.agentsReach?.agents[vmId] ?? null;
  const doctor = agentHasDoctor(agent.software, { vmId, reach: box?.agentsReach });
  const lines: HealthLine[] = [firewallLine(fw, now), agentLine(agent, probe, reach, fwUp, now, doctor, supportAddress())];
  if (probe.kind === "ok") {
    lines.push(openclawLine(probe.summary.openclaw.state, { answers: probe.summary.openclaw.answers, stalled: probe.summary.stalled }));
    const sys = systemLine(probe.summary, clockDriftMs(probe.summary, probe.at, probe.rttMs));
    if (sys.tone !== "ok") lines.push(sys);
    const net = networkLine(probe.summary, fwUp);
    if (net.tone === "err") lines.push(net);
  }
  // Only a firewall that is reporting in says what it can do: one that is down has its own line.
  const calls = firewallCallsLine({
    agentBound: agent.software?.features?.includes("fw_tokens_bound") === true,
    firewallBinds: box && fwUp && box.updateState ? box.updateState.boundTokens === true : null,
    moved: box?.agentsReach?.moved?.[vmId] ?? null,
  });
  if (calls) lines.push(calls);
  const k = killLine({ orgEngaged: kill.engaged, agentState: kill.agents.find((a) => a.vmId === vmId)?.state ?? null });
  if (k) lines.push(k);
  const waiting = restartWaitingLine({ rebootRequired: agent.software?.rebootRequired === true, unpaired: pairingOf(agent, { ...pairingOpts(), now }) !== "paired" });
  if (waiting) lines.push(waiting);
  const upd = updateLine(
    {
      updating: update.updating,
      phase: update.progress?.phase ?? null,
      lastChange: update.recent[0]?.status ?? null,
      available: update.available?.state ?? "unknown",
    },
    doctor,
  );
  // "Could not check for updates" is noise on the quick status; Check says it.
  if (upd.tone !== "neutral" || update.updating) lines.push(upd);
  const c = creditLine(included, { state: credit.state, paused: credit.paused, orgExhausted: quota?.state === "exhausted" });
  if (c) lines.push(c);
  // The agent's template, from what the agent last reported. No read of the agent.
  const t = templateLine(await runGetAgentTemplate(organizationId, vmId).catch(() => ({ template: null, state: "none" as const, steps: [], verify: null })));
  if (t) lines.push(t);
  // What the problems list holds for this agent that the lines above do not already say.
  for (const p of await listProblems(organizationId, { vmId, ownOnly: true }).catch(() => [])) {
    if (p.vmId !== vmId || !DOCTOR_PROBLEM_KINDS.has(p.kind)) continue;
    lines.push({ id: `problem-${p.id}`, tone: p.severity, title: p.text, detail: null, fixes: p.fix ? [{ kind: "link", label: p.fix.label, href: p.fix.href }] : [] });
  }
  const shown = lines.map((l) => ({ ...l, fixes: doctorFixes(l.fixes, doctor) }));
  return { vmId, agentName: agentLabel(agent), lines: shown, overall: worst(shown.map((l) => l.tone)), canManage: canManage(actor.memberRole), checkedAt: now.toISOString() };
}

/**
 * The meters on the Home tab: one read of the agent, and only its numbers. Read-only, so any
 * member of the organization may ask. Nothing is stored.
 */
export async function runAgentResources(organizationId: string, vmId: string, now: Date = new Date()): Promise<AgentResourcesView> {
  const agent = await loadAgent(organizationId, vmId);
  return resourcesView(await probeAgent(agent), now);
}

function result(step: HealthStepId, r: Omit<HealthStepResult, "step">): HealthStepResult {
  return { step, ...r };
}

const okStep = (step: HealthStepId, detail: string | null = null): HealthStepResult => ({ step, status: "ok", title: HEALTH_STEP_TITLES[step], detail, fixes: [] });

async function summaryStep(agent: VmRow, step: HealthStepId, read: (s: Extract<ConsoleProbe, { kind: "ok" }>) => Omit<HealthStepResult, "step"> | Promise<Omit<HealthStepResult, "step">>): Promise<HealthStepResult> {
  const probe = await probeAgent(agent);
  if (probe.kind === "old")
    return result(step, { status: "warn", title: HEALTH_STEP_TITLES[step], detail: "This agent’s software is too old to report this. Update it.", fixes: [{ kind: "update" }] });
  if (probe.kind !== "ok") return result(step, { status: "skipped", title: HEALTH_STEP_TITLES[step], detail: "The agent didn’t answer.", fixes: [] });
  return result(step, await read(probe));
}

/**
 * One step of the Check dialog. The dialog runs them in order and skips the ones whose
 * prerequisite failed (`HEALTH_STEP_NEEDS`), so each call does one thing and returns quickly,
 * except `model` (up to a minute) and `firewall-agent` (answers `pending` until the firewall has read
 * the agent, then the result).
 */
export async function runHealthStep(
  organizationId: string,
  actor: Actor,
  input: { vmId: string; step: HealthStepId; commandId?: string },
  now: Date = new Date(),
): Promise<HealthStepResult> {
  const [agent, box] = await Promise.all([loadAgent(organizationId, input.vmId), findOrgMitmBox(organizationId)]);
  // Doctor where the agent's software has it or the firewall installed its key; its logs and Update otherwise.
  const doctor = agentHasDoctor(agent.software, { vmId: input.vmId, reach: box?.agentsReach });
  const r = await healthStep(organizationId, actor, agent, input, now, doctor);
  return { ...r, fixes: doctorFixes(r.fixes, doctor) };
}

async function healthStep(
  organizationId: string,
  actor: Actor,
  agent: VmRow,
  input: { step: HealthStepId; commandId?: string },
  now: Date,
  doctor: boolean,
): Promise<HealthStepResult> {
  const step = input.step;
  const title = HEALTH_STEP_TITLES[step];
  switch (step) {
    case "firewall": {
      const line = firewallLine(firewallFacts(await findOrgMitmBox(organizationId)), now);
      return result(step, lineAsStep(line, title));
    }
    case "firewall-agent":
      return firewallAgentStep(organizationId, actor, agent, input.commandId, now);
    case "console-agent": {
      const box = await findOrgMitmBox(organizationId);
      const fw = firewallFacts(box);
      const probe = await probeAgent(agent);
      const line = agentLine(agent, probe, box?.agentsReach?.agents[agent.id] ?? null, firewallUp(fw, now), now, doctor, supportAddress());
      if (probe.kind === "ok") return okStep(step, `Answered in ${probe.rttMs} ms.`);
      if (probe.kind === "old") return result(step, { status: "warn", title, detail: "It answered, but its software is too old for the full check. Update it.", fixes: [{ kind: "update" }] });
      if (probe.kind === "down") {
        const why = {
          timeout: "It didn’t answer in time. The server may be stuck or out of memory.",
          service_down: `The server is up, but the service ControlClaw talks to is down.${doctor ? " Doctor works without it." : ""}`,
          refused: "The connection failed. The server may be off or rebooting.",
        }[probe.reason];
        return result(step, { status: "fail", title, detail: why, fixes: line.fixes });
      }
      return result(step, lineAsStep(line, title));
    }
    case "openclaw":
      return summaryStep(agent, step, (p) => {
        const line = openclawLine(p.summary.openclaw.state, { answers: p.summary.openclaw.answers, stalled: p.summary.stalled });
        if (line.tone === "ok" && p.summary.openclaw.gateway === false)
          return { status: "warn", title, detail: "The service is up, but its gateway hasn’t answered yet.", fixes: [{ kind: "restart-agent" }, { kind: "logs" }] };
        // Unknown is not a pass, and not a failure either.
        if (line.tone === "neutral") return { status: "warn", title, detail: [line.title, line.detail].filter(Boolean).join(". "), fixes: line.fixes };
        return lineAsStep(line, title);
      });
    case "patches": {
      try {
        const [report, u] = await Promise.all([getVmPatchReport(agent) as Promise<PatchReport>, runGetAgentUpdate(organizationId, agent.id, { readBox: false })]);
        return result(step, patchesStep(report, u.available?.state === "available"));
      } catch (err) {
        if (err instanceof VmAgentHttpError && (err.status === 401 || err.status === 404))
          return result(step, { status: "warn", title, detail: "This agent’s software is too old to report its patches. Update it.", fixes: [{ kind: "update" }] });
        return result(step, { status: "skipped", title, detail: "The agent didn’t answer.", fixes: [] });
      }
    }
    case "model": {
      // From the binding too, for a vm-agent older than its own `slowStart`.
      const slowStart = primaryIsSlowStart(agent.id).catch(() => false);
      try {
        const r = (await runVmModelProbe(agent)) as { ok: boolean; ms?: number; provider: string | null; reason?: string; slowStart?: boolean };
        return result(step, modelStep({ ...r, slowStart: r.slowStart === true || (await slowStart) }));
      } catch (err) {
        if (err instanceof VmAgentHttpError && (err.status === 401 || err.status === 404)) return result(step, modelStep({ ok: false, provider: null, reason: "unsupported" }));
        // Our own wait ran out: the test took longer than the agent's budget for it.
        if ((err as Error).name === "AbortError") return result(step, modelStep({ ok: false, provider: null, reason: "timeout", slowStart: await slowStart }));
        return result(step, { status: "skipped", title, detail: "The agent didn’t answer.", fixes: [] });
      }
    }
    case "channels": {
      const [view, inbox] = await Promise.all([
        runListAgentChannels(organizationId, agent.id, actor.memberRole, now, { readBox: true }),
        db.query.agentmailInbox.findFirst({ where: eq(agentmailInbox.vmId, agent.id), columns: { status: true, address: true } }),
      ]);
      const names: Record<string, string> = { telegram: "Telegram", whatsapp: "WhatsApp", slack: "Slack", discord: "Discord" };
      const channels = view.assigned
        .filter((c) => c.state === "active" || c.state === "failed")
        .map((c) => ({
          label: names[c.type] ?? c.type,
          connected: c.state === "failed" ? false : (view.live.status[c.type]?.connected ?? c.boxStatus?.connected ?? null),
          lastError: c.lastError ?? c.boxStatus?.lastError ?? null,
          setupFailed: c.boxStatus?.setup?.state === "failed",
        }));
      if (inbox) channels.push({ label: "Email", connected: inbox.status === "active", lastError: null, setupFailed: false });
      return result(step, channelsStep(channels));
    }
    case "system":
      return summaryStep(agent, step, (p) => lineAsStep(systemLine(p.summary, clockDriftMs(p.summary, p.at, p.rttMs)), title));
    case "update": {
      const u = await runGetAgentUpdate(organizationId, agent.id, { readBox: true });
      const line = updateLine({ updating: u.updating, phase: u.progress?.phase ?? null, lastChange: u.recent[0]?.status ?? null, available: u.available?.state ?? "unknown" }, doctor);
      if (line.tone === "neutral" && !u.updating) return result(step, { status: "warn", title, detail: line.title + ".", fixes: [] });
      return result(step, { ...lineAsStep(line, title), ...(u.updating ? { status: "ok" as const, detail: "An update is running now." } : {}) });
    }
    case "network":
      return summaryStep(agent, step, async (p) => lineAsStep(networkLine(p.summary, firewallUp(firewallFacts(await findOrgMitmBox(organizationId)), now)), title));
  }
}

/**
 * Queue `health.probe` on the firewall, then read it back. The firewall picks a command up on its
 * next beat (~5 s), so the first call answers `pending` with the command's id and the dialog asks
 * again with it.
 */
/**
 * Why an agent refused its firewall's token, in words, with what to do. The agent names the reason
 * with one word from a fixed list (vm-agent auth.ts); docs/ops/t-fwtokens-firewall-token-binding.md.
 */
const FIREWALL_TOKEN_REFUSED: Record<string, { detail: string; fixes: HealthFix[] }> = {
  ahead: { detail: "The agent answered, and refused the firewall’s token: the agent’s clock is more than two and a half minutes behind the firewall’s. It clears by itself when the agent’s time syncs.", fixes: [] },
  "before-restart": { detail: "The agent answered, and refused the firewall’s token: the token is older than the last one the agent took before it restarted. This happens when the firewall’s clock was set back. It clears by itself when the firewall’s clock has caught up.", fixes: [{ kind: "firewall-page" }] },
  unbound: { detail: "The agent answered, and refused the firewall’s token: this agent only accepts calls from an updated firewall, and the firewall runs older software. Update the firewall.", fixes: [{ kind: "firewall-page" }] },
  host: { detail: "The agent answered, and refused the firewall’s token: the firewall called it by another name than the agent’s own. Contact support.", fixes: [{ kind: "support" }] },
  replay: { detail: "The agent answered, and refused the firewall’s token: it had taken that token already. Run the check again.", fixes: [] },
  busy: { detail: "The agent answered, and refused the firewall’s token: it is taking more calls than it can track. Run the check again in a minute.", fixes: [] },
};

async function firewallAgentStep(organizationId: string, actor: Actor, agent: VmRow, commandId: string | undefined, now: Date): Promise<HealthStepResult> {
  const step = "firewall-agent" as const;
  const title = HEALTH_STEP_TITLES[step];
  const box = await findOrgMitmBox(organizationId);
  if (!box || !firewallUp(firewallFacts(box), now)) return result(step, { status: "skipped", title, detail: "The firewall isn’t reporting in.", fixes: [] });
  if (!commandId) {
    const { id } = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "health.probe", payload: { vmId: agent.id }, requestedByUserId: actor.userId, now });
    return result(step, { status: "pending", title, detail: "Asking the firewall…", fixes: [], commandId: id });
  }
  const row = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.id, commandId), eq(firewallCommand.organizationId, organizationId), eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "health.probe")),
  });
  if (!row) return result(step, { status: "skipped", title, detail: "That check is gone. Run it again.", fixes: [] });
  if (row.status === "queued" || row.status === "sent") {
    if (now.getTime() - row.createdAt.getTime() > 60_000) return result(step, { status: "fail", title, detail: "The firewall didn’t answer the check.", fixes: [{ kind: "firewall-logs" }, { kind: "firewall-page" }] });
    return result(step, { status: "pending", title, detail: "Asking the firewall…", fixes: [], commandId });
  }
  const data = (row.result?.data ?? {}) as { reachable?: boolean; ms?: number; error?: string | null; outdated?: boolean; known?: boolean; refused?: string };
  // A firewall older than the health check answers "unknown action".
  if (data.known === undefined)
    return result(step, { status: "warn", title, detail: "The firewall’s software is too old for this check. Update the firewall.", fixes: [{ kind: "firewall-page" }] });
  if (data.known === false) return result(step, { status: "fail", title, detail: "The firewall doesn’t know this agent yet. It picks up new agents within a minute.", fixes: [] });
  // The agent answered and refused the firewall's token. Not an old agent: say what it said.
  if (data.refused) {
    const why = FIREWALL_TOKEN_REFUSED[data.refused] ?? { detail: `The agent answered, and refused the firewall’s token (${data.refused.replace(/[^a-z-]/g, "")}). Its Logs page has the line.`, fixes: [{ kind: "logs" as const }] };
    return result(step, { status: "fail", title, detail: why.detail, fixes: why.fixes });
  }
  if (data.reachable) return okStep(step, data.outdated ? "It answered. Update the agent to see more." : `Answered in ${data.ms ?? "?"} ms over the private network.`);
  const why: Record<string, string> = {
    timeout: "The agent didn’t answer in time. It may be stuck or out of memory.",
    service_down: "The server answered, but the agent’s management service is down.",
    refused: "The agent refused the connection. Its server may be off or rebooting.",
    dns: "The firewall couldn’t find the agent’s address.",
    tls: "The agent’s certificate wasn’t accepted.",
  };
  return result(step, { status: "fail", title, detail: why[data.error ?? ""] ?? "The firewall couldn’t reach the agent.", fixes: [{ kind: "doctor" }, { kind: "support" }] });
}

/** The dashboard's notice: DB only. */
export async function loadDashboardHealth(organizationId: string) {
  const [box, agents] = await Promise.all([
    findOrgMitmBox(organizationId),
    db.query.vm.findMany({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), inArray(vm.status, ["running", "starting", "stopping"])),
      columns: { id: true, name: true, status: true, updatedAt: true },
      with: { config: { columns: { metadata: true } } },
    }),
  ]);
  return {
    firewall: box ? firewallFacts(box) : null,
    agents: agents.map((a) => ({ id: a.id, name: agentLabel(a), status: a.status, updatedAt: a.updatedAt })),
    reach: box?.agentsReach?.agents ?? null,
  };
}
