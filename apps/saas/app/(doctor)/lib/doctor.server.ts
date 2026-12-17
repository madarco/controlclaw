import "server-only";
import { findingDoctorSeed, noteFindingDoctor } from "@/app/(mitm)/lib/log-review-session.server";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { doctorSession } from "@/lib/db/schema/doctor";
import { member } from "@/lib/db/schema/auth";
import { llmCredential } from "@/lib/db/schema/llm";
import { vm, vmConfig, firewallCommand } from "@/lib/db/schema/vm";
import { templateLabel, templateOf } from "@/app/(templates)/lib/system-templates";
import { emit } from "@/lib/events";
import {
  findOrgMitmBox,
  listOpenCommands,
  queueFirewallCommand,
  type FirewallCommandRow,
} from "@/app/(mitm)/lib/firewall-commands.server";
import { INCLUDED_MODELS } from "@/app/(llm)/lib/included-ai";
import type { z } from "zod";
import type { DoctorKind } from "@/lib/db/schema/doctor";
import { doctorModelsForCli, doctorRepairKind, resolveDoctorChoice, doctorSessionExpired, doctorNoCredential } from "./doctor.schema";
import { compareDoctorCredentials } from "@controlclaw/console-ui/lib/doctor-models";
import {
  CURATED_MODELS,
  CURATED_OPENCLAW_PROVIDER,
  modelChoices,
  isCuratedProvider,
} from "@/app/(llm)/lib/model-choices";
import {
  cachedDoctorCatalogs,
  readDoctorCatalogs,
  type DoctorCatalogProvider,
  type DoctorCatalogs,
} from "./doctor-models.server";
import { agentHasDoctor } from "@/app/(health)/lib/health-rules";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import type {
  DoctorCredentialView,
  DoctorSessionView,
  DoctorView,
  doctorStartSchema,
  doctorUploadSchema,
} from "./doctor.schema";

type Actor = { userId: string; memberRole: string };
type Session = typeof doctorSession.$inferSelect;
export function requireDoctorActor(actor: Actor, write = false) {
  if (
    !(write ? ["owner", "admin"] : ["owner", "admin", "member"]).includes(
      actor.memberRole,
    )
  )
    throw new ORPCError("FORBIDDEN", {
      message: "You can’t manage this repair session.",
    });
}
export async function doctorSessionFor(org: string, id: string) {
  const row = await db.query.doctorSession.findFirst({
    where: and(eq(doctorSession.id, id), eq(doctorSession.organizationId, org)),
  });
  if (!row)
    throw new ORPCError("NOT_FOUND", { message: "Repair session not found." });
  return row;
}
function view(row: Session): DoctorSessionView {
  return {
    id: row.id,
    vmId: row.vmId,
    kind: row.kind,
    cli: row.cli,
    model: row.model,
    state: row.state,
    summary: row.summary,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.codeExpiresAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    endReason: row.endReason,
  };
}
type CredentialRow = typeof llmCredential.$inferSelect;
/**
 * The organization's credentials Doctor can run with. An AI Gateway key only when the firewall says
 * its Doctor takes one (`doctor_gateway_key`): an older firewall refuses every session with it, so
 * it is left out of the pickers, the default pick, MCP and the template check alike.
 */
async function credentialRows(org: string): Promise<CredentialRow[]> {
  const [firewall, rows] = await Promise.all([findOrgMitmBox(org), activeCredentialRows(org)]);
  const gateway = firewall?.access?.doctorGatewayKey === true;
  return gateway ? rows : rows.filter((r) => r.provider !== "vercel_gateway");
}
async function activeCredentialRows(org: string): Promise<CredentialRow[]> {
  return db.query.llmCredential.findMany({
    where: and(
      eq(llmCredential.organizationId, org),
      eq(llmCredential.state, "active"),
      or(
        and(
          eq(llmCredential.kind, "api_key"),
          inArray(llmCredential.provider, [
            "anthropic",
            "openai",
            "vercel_gateway",
            "controlclaw_included",
          ]),
        ),
        and(
          eq(llmCredential.kind, "oauth"),
          eq(llmCredential.provider, "openai_codex"),
        ),
      ),
    ),
  });
}
/** The agent catalogs these credentials take their models from (OpenAI, Anthropic). */
function catalogProviders(rows: CredentialRow[]): DoctorCatalogProvider[] {
  return [
    ...new Set(
      rows.flatMap((r) =>
        isCuratedProvider(r.provider) ? [CURATED_OPENCLAW_PROVIDER[r.provider]] : [],
      ),
    ),
  ];
}
/**
 * The credential choices. `catalogs` are what an agent's OpenClaw lists; without them the OpenAI and
 * Anthropic models are the hand-kept fallback (doctor-models.ts).
 */
function credentialViews(rows: CredentialRow[], catalogs: DoctorCatalogs): DoctorCredentialView[] {
  // Best first (`doctorCredentialRank`), so `doctor_get` and every list read in the order the forms pick.
  const ranked = [...rows].sort(compareDoctorCredentials);
  return ranked.map((r) => ({
    id: r.id,
    label:
      r.label ||
      (r.provider === "controlclaw_included"
        ? "Included AI tokens"
        : r.provider === "vercel_gateway"
          ? "AI Gateway"
          : r.provider === "anthropic"
            ? "Anthropic API key"
            : r.provider === "openai_codex"
              ? "ChatGPT subscription"
              : "OpenAI API key"),
    provider: r.provider,
    clis:
      r.provider === "anthropic"
        ? ["claude", "pi"]
        : ["openai", "openai_codex"].includes(r.provider)
          ? ["codex", "pi"]
          : ["claude", "codex", "pi"],
    models: isCuratedProvider(r.provider)
      ? modelChoices(r.provider, catalogs[CURATED_OPENCLAW_PROVIDER[r.provider]])
      : [...INCLUDED_MODELS],
  }));
}
/** Without asking any agent: the page polls this every two seconds. */
async function credentials(org: string): Promise<DoctorCredentialView[]> {
  const rows = await credentialRows(org);
  return credentialViews(rows, cachedDoctorCatalogs(org, catalogProviders(rows)));
}
/** The organization's credentials a coding agent can run with, and their models, without asking any agent. */
export const doctorCredentialChoices = (org: string): Promise<DoctorCredentialView[]> => credentials(org);
/** Asks the agents (the target first) when the cache is cold, for at most `budgetMs` when given. */
async function liveCredentials(org: string, vmId: string, budgetMs?: number): Promise<DoctorCredentialView[]> {
  const rows = await credentialRows(org);
  return credentialViews(rows, await readDoctorCatalogs(org, vmId, catalogProviders(rows), { budgetMs }));
}
/**
 * The model lists read from the agents, for the Doctor page to swap in once they arrive. The page
 * renders from `runDoctorGet` (cache or fallback) without waiting for this.
 */
export async function runDoctorModels(org: string, actor: Actor, vmId: string) {
  requireDoctorActor(actor);
  const box = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, org), inArray(vm.role, ["openclaw", "mitm"])),
    columns: { id: true },
  });
  if (!box) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  const views = await liveCredentials(org, vmId);
  return { credentials: views.map(({ id, models }) => ({ id, models })) };
}
export async function runDoctorGet(
  org: string,
  actor: Actor,
  vmId: string,
): Promise<DoctorView> {
  requireDoctorActor(actor);
  // An agent, or the organization's firewall itself (Firewall Doctor, docs/plans/doctor-rescue.md).
  const box = await db.query.vm.findFirst({
    where: and(
      eq(vm.id, vmId),
      eq(vm.organizationId, org),
      inArray(vm.role, ["openclaw", "mitm"]),
    ),
  });
  if (!box) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  const onFirewall = box.role === "mitm";
  const [firewall, choices, latest] = await Promise.all([
    findOrgMitmBox(org),
    credentials(org),
    db.query.doctorSession.findFirst({
      where: and(
        eq(doctorSession.vmId, vmId),
        eq(doctorSession.organizationId, org),
      ),
      orderBy: [desc(doctorSession.createdAt)],
    }),
  ]);
  if (latest && (latest.state === "proposed" || latest.state === "running")) {
    if (doctorSessionExpired(latest)) {
      const reason =
        latest.state === "running"
          ? "The repair window ended."
          : "The confirmation request expired. Start a new repair.";
      await transition(
        latest,
        latest.state === "running" ? "ended" : "failed",
        reason,
      );
      await queueFirewallCommand({
        organizationId: org,
        mitmVmId: latest.firewallVmId,
        action: "doctor.stop",
        payload: { sessionId: latest.id },
      });
      latest.state = latest.state === "running" ? "ended" : "failed";
      latest.endReason = reason;
    }
  }
  const supported = onFirewall
    ? box.access?.doctorFirewall === true
    : agentHasDoctor(box.software, { vmId, reach: firewall?.agentsReach });
  return {
    vmId,
    target: onFirewall ? "firewall" : "agent",
    name: onFirewall ? "the firewall" : box.name,
    supported,
    reason: supported
      ? null
      : onFirewall
        ? "Update your firewall to use Doctor on it. The Update button is above."
        : "Update this agent to install Doctor access. An agent that broke before Doctor was installed needs Shell access.",
    firewallOnline:
      !!firewall?.lastSeenAt &&
      Date.now() - firewall.lastSeenAt.getTime() < 90_000,
    startOnFirewall: firewall?.access?.open === true && firewall.access.doctorStart === true,
    ...(onFirewall ? {} : { templateRepair: await templateRepairFor(box, firewall?.access?.templateRepair === true), templateCapture: { blocked: captureBlockedFor(box, firewall?.access?.templateCapture === true) } }),
    canManage: ["owner", "admin"].includes(actor.memberRole),
    credentials: choices,
    ...(firewall?.access?.doctorGatewayKey !== true && (await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.organizationId, org), eq(llmCredential.state, "active"), eq(llmCredential.provider, "vercel_gateway")), columns: { id: true } }))
      ? { gatewayNeedsUpdate: true }
      : {}),
    session: latest ? view(latest) : null,
  };
}
/** Why a capture session cannot be started on this agent, from the software on both boxes, or null. The firewall asks the agent again before it sends a code. */
function captureBlockedFor(box: typeof vm.$inferSelect, firewallTakes: boolean): string | null {
  if (box.status !== "running") return "The agent has to be running to be read into a template.";
  if (!firewallTakes) return "Update your firewall first: its software cannot run a capture session yet.";
  if (!box.software?.features?.includes("templates_capture_ai") || !box.software.features.includes("templates_capture")) return "Update this agent first: its software cannot be read by a capture session yet.";
  return null;
}
/**
 * Whether Doctor can be asked to repair a failed step of this agent's template, from what the
 * console knows: the agent's last report and the software on both boxes. The firewall asks the
 * agent again before it sends a code.
 */
async function templateRepairFor(box: typeof vm.$inferSelect, firewallTakes: boolean): Promise<NonNullable<DoctorView["templateRepair"]>> {
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, box.id)).limit(1);
  const metadata = config?.metadata;
  const template = metadata?.template ?? null;
  const run = template && metadata?.templateRun?.template === template ? metadata.templateRun : null;
  const steps = templateOf(metadata ?? {}, template)?.steps ?? [];
  // The step the run stopped at, or else the first it could do without: the one the Template card offers.
  const failures = (run?.steps ?? []).filter((s) => s.status === "failed" && steps.find((t) => t.id === s.id)?.kind !== "controlclaw.setting");
  const failed = failures.find((s) => !steps.find((t) => t.id === s.id)?.optional) ?? failures[0] ?? null;
  const blocked = !failed
    ? "No template step has failed on this agent."
    : failed.id.includes("/")
      ? "This step is part of a shared set of steps. Doctor can’t repair it as a step of the template. Start Doctor without a step to repair the agent itself."
      : !firewallTakes
        ? "Update your firewall first: its software cannot repair a template step yet."
        : !box.software?.features?.includes("templates_repair")
          ? "Update this agent first: its software cannot have a template step repaired yet."
          : null;
  return { step: failed?.id ?? null, title: failed ? (steps.find((t) => t.id === failed.id)?.title ?? null) : null, template: templateLabel(metadata ?? {}, template), blocked };
}
export async function runDoctorStart(
  org: string,
  actor: Actor,
  given: z.infer<typeof doctorStartSchema>,
) {
  requireDoctorActor(actor, true);
  const page = await runDoctorGet(org, actor, given.vmId);
  // What was left out (the MCP tools may), picked as the forms pick it.
  if (given.credentialId && !page.credentials.some((c) => c.id === given.credentialId)) {
    const named = await db.query.llmCredential.findFirst({ where: and(eq(llmCredential.id, given.credentialId), eq(llmCredential.organizationId, org)), columns: { provider: true } });
    if (named?.provider === "vercel_gateway")
      throw new ORPCError("BAD_REQUEST", { message: "Update your firewall first: its Doctor can’t use an AI Gateway key yet. Choose another key, or update the firewall from the Firewall page." });
  }
  const choice = resolveDoctorChoice(page.credentials, given);
  if ("error" in choice) throw new ORPCError("BAD_REQUEST", { message: !page.credentials.length && page.gatewayNeedsUpdate ? doctorNoCredential(page) : choice.error });
  const input = { ...given, ...choice };
  if (input.preset && page.target !== "firewall")
    throw new ORPCError("BAD_REQUEST", { message: "A preset problem is only for a firewall repair." });
  if (input.step) {
    // Asked here so the person is told at once; the firewall asks the agent itself and decides.
    const repair = page.templateRepair;
    if (!repair || page.target === "firewall") throw new ORPCError("BAD_REQUEST", { message: "Only a step of an agent’s template can be repaired this way." });
    if (repair.blocked) throw new ORPCError("BAD_REQUEST", { message: repair.blocked });
    if (repair.step !== input.step) throw new ORPCError("BAD_REQUEST", { message: repair.step ? "This isn’t the step that failed. Go back to the agent’s page and start from there." : "No template step has failed on this agent." });
  }
  if (input.capture) {
    if (!page.templateCapture || page.target === "firewall") throw new ORPCError("BAD_REQUEST", { message: "Only an agent can be read into a template." });
    if (page.templateCapture.blocked) throw new ORPCError("BAD_REQUEST", { message: page.templateCapture.blocked });
  }
  if (!page.supported || !page.firewallOnline)
    throw new ORPCError("BAD_REQUEST", {
      message:
        page.reason ||
        "Your firewall isn’t answering. Restore it before starting Doctor.",
    });
  const credential = page.credentials.find(
    (r) => r.id === input.credentialId && r.clis.includes(input.cli),
  );
  if (!credential)
    throw new ORPCError("BAD_REQUEST", {
      message:
        "Choose a compatible provider credential or included AI tokens. ChatGPT subscriptions work with Codex and Pi.",
    });
  if (
    credential.provider === "controlclaw_included" &&
    !doctorModelsForCli(credential, input.cli).some((m) => m.id === input.model)
  )
    throw new ORPCError("BAD_REQUEST", {
      message:
        "Choose one of the included models supported by this coding agent.",
    });
  // OpenAI, ChatGPT and Anthropic: a model Doctor offered, from an agent's catalog or the fallback.
  // An AI Gateway key takes any gateway model; the firewall checks its prefix against the CLI.
  if (isCuratedProvider(credential.provider)) {
    const offered = (models: readonly { id: string }[]) => models.some((m) => m.id === input.model);
    const allowed =
      offered(credential.models) ||
      offered(CURATED_MODELS[credential.provider]) ||
      offered((await liveCredentials(org, input.vmId, 5_000)).find((c) => c.id === credential.id)?.models ?? []);
    if (!allowed)
      throw new ORPCError("BAD_REQUEST", {
        message: "Choose one of the models offered for this credential.",
      });
  }
  // A session about a finding: its facts and the investigation's notes, checked here and again on the firewall.
  if (input.finding && page.target === "firewall") throw new ORPCError("BAD_REQUEST", { message: "A finding is about an agent, not the firewall." });
  const seed = input.finding ? await findingDoctorSeed(org, input.finding, input.vmId) : null;
  // An older firewall would drop the question without a word: refused here, so the person knows.
  if (input.notesFingerprint && seed && seed.preview?.fingerprint !== input.notesFingerprint)
    throw new ORPCError("CONFLICT", { message: "The investigation’s notes changed since you opened this (a follow-up finished). Check their new size and fingerprint, then send again." });
  if (input.question && seed && !seed.takesQuestion)
    throw new ORPCError("BAD_REQUEST", { message: "Update your firewall first: its Doctor can’t take a question yet. Start without one, or update the firewall from the Firewall page." });
  const firewall = (await findOrgMitmBox(org))!;
  const id = cuid();
  const kind = input.step ? ("template-repair" as const) : input.capture ? ("template-capture" as const) : seed ? ("finding" as const) : doctorRepairKind(page.target === "firewall");
  await db
    .transaction(async (tx) => {
      await tx.insert(doctorSession).values({
        id,
        organizationId: org,
        vmId: input.vmId,
        firewallVmId: firewall.id,
        kind,
        cli: input.cli,
        credentialId: input.credentialId,
        model: input.model,
        summary: "Waiting for the firewall confirmation summary.",
        createdBy: actor.userId,
      });
    })
    .catch((cause: unknown) => {
      const error = cause as { code?: string; cause?: { code?: string } };
      if ((error.code ?? error.cause?.code) !== "23505")
        throw new ORPCError("INTERNAL_SERVER_ERROR", {
          message: "Couldn’t create the repair session. Try again.",
          cause,
        });
      throw new ORPCError("CONFLICT", {
        message:
          "This agent already has a repair session. Stop it before starting another.",
      });
    });
  try {
    const command = await queueFirewallCommand({
      organizationId: org,
      mitmVmId: firewall.id,
      action: "doctor.propose",
      payload: { vmId: input.vmId, kind, cli: input.cli, credentialId: input.credentialId, model: input.model, sessionId: id, changeId: id, ...(input.preset ? { preset: input.preset } : {}), ...(input.step ? { step: input.step } : {}), ...(seed ? { finding: seed.facts } : {}) },
      // The notes are written from traffic and the model: encrypted until the firewall takes them.
      // The person's question goes the same way: the firewall shows it in the code message.
      ...(seed ? { secret: { findingNotes: seed.notes, ...(input.question ? { findingQuestion: input.question } : {}) } } : {}),
      requestedByUserId: actor.userId,
    });
    await db
      .update(doctorSession)
      .set({ commandId: command.id })
      .where(eq(doctorSession.id, id));
  } catch (cause) {
    await db
      .update(doctorSession)
      .set({
        state: "failed",
        endReason: "Couldn’t send the repair request to your firewall. Try again.",
        endedAt: new Date(),
      })
      .where(eq(doctorSession.id, id));
    throw new ORPCError("INTERNAL_SERVER_ERROR", {
      message: "Couldn’t send the repair request to your firewall. Try again.",
      cause,
    });
  }
  if (input.finding) await noteFindingDoctor(input.finding, id);
  return { sessionId: id };
}
export async function runDoctorCommand(
  org: string,
  actor: Actor,
  id: string,
  action: "confirm" | "stop",
  secret?: Record<string, string>,
) {
  requireDoctorActor(actor, true);
  const session = await doctorSessionFor(org, id);
  if (action === "stop" && ["ended", "failed"].includes(session.state))
    return { ok: true as const, commandId: null };
  if (
    action === "confirm"
      ? session.state !== "proposed" || !session.sentVia
      : false
  )
    throw new ORPCError("BAD_REQUEST", {
      message: "This session can’t accept that action.",
    });
  if (
    action !== "stop" &&
    session.endsAt &&
    session.endsAt.getTime() <= Date.now()
  )
    throw new ORPCError("BAD_REQUEST", {
      message: "This repair window has ended.",
    });
  const pending = await listOpenCommands(session.firewallVmId, new Date());
  if (
    pending.some(
      (c) => c.payload.sessionId === id && c.action === `doctor.${action}`,
    )
  )
    throw new ORPCError("CONFLICT", {
      message: "Your firewall is still processing this request. Try again in a moment.",
    });
  const command = await queueFirewallCommand({
    organizationId: org,
    mitmVmId: session.firewallVmId,
    action: `doctor.${action}`,
    payload: { sessionId: id, changeId: id },
    secret,
    requestedByUserId: actor.userId,
  });
  await db
    .update(doctorSession)
    .set({ commandId: command.id, endReason: null })
    .where(eq(doctorSession.id, id));
  return { ok: true as const, commandId: command.id };
}
export async function runDoctorStatus(
  org: string,
  actor: Actor,
  id: string,
) {
  requireDoctorActor(actor);
  const session = await doctorSessionFor(org, id);
  const command = session.commandId
    ? await db.query.firewallCommand.findFirst({
        where: and(
          eq(firewallCommand.id, session.commandId),
          eq(firewallCommand.organizationId, org),
        ),
        columns: { id: true, status: true, result: true },
      })
    : null;
  return {
    session: view(session),
    command: command
      ? {
          id: command.id,
          status: command.status,
          outcome: command.result?.status ?? null,
          message: command.result?.message ?? null,
        }
      : null,
  };
}
async function transition(
  session: Session,
  state: "running" | "ended" | "failed",
  endReason?: string,
  endsAt?: Date,
) {
  const rows = await db
    .update(doctorSession)
    .set({
      state,
      ...(state === "running"
        ? {
            startedAt: new Date(),
            endsAt: endsAt ?? new Date(Date.now() + 2 * 3600_000),
          }
        : { endedAt: new Date(), endReason: endReason ?? null }),
    })
    .where(
      and(
        eq(doctorSession.id, session.id),
        state === "running"
          ? eq(doctorSession.state, "proposed")
          : inArray(doctorSession.state, ["proposed", "running"]),
      ),
    )
    .returning({ id: doctorSession.id });
  if (rows.length)
    await emit({
      type: state === "running" ? "doctor.started" : "doctor.ended",
      organizationId: session.organizationId,
      actorUserId: session.createdBy,
      payload: {
        sessionId: session.id,
        vmId: session.vmId,
        kind: session.kind,
        cli: session.cli,
        state,
        endReason: endReason ?? null,
      },
    });
}
export async function onDoctorCommandResult(
  box: typeof vm.$inferSelect,
  command: FirewallCommandRow,
) {
  const id = command.payload.sessionId;
  if (typeof id !== "string") return;
  const session = await db.query.doctorSession.findFirst({
    where: and(
      eq(doctorSession.id, id),
      eq(doctorSession.organizationId, box.organizationId),
      eq(doctorSession.firewallVmId, box.id),
    ),
  });
  if (!session || ["ended", "failed"].includes(session.state)) return;
  // A second confirmation can arrive after the first one starts the runner. Its expired
  // code must not mark that already-confirmed repair as failed.
  if (
    (command.action === "doctor.propose" ||
      command.action === "doctor.confirm") &&
    session.state !== "proposed"
  )
    return;
  const result = command.result;
  const data = result?.data ?? {};
  switch (result?.status) {
    case "awaiting_code":
      if (session.state !== "proposed") return;
      await db
        .update(doctorSession)
        .set({
          summary:
            typeof data.summary === "string" ? data.summary : session.summary,
          sentVia: typeof data.sentVia === "string" ? data.sentVia : null,
          attemptsLeft:
            typeof data.attemptsLeft === "number" ? data.attemptsLeft : null,
          codeExpiresAt:
            typeof data.expiresAt === "string"
              ? new Date(data.expiresAt)
              : null,
        })
        .where(eq(doctorSession.id, id));
      break;
    case "invalid_code":
      await db
        .update(doctorSession)
        .set({
          attemptsLeft:
            typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0,
        })
        .where(eq(doctorSession.id, id));
      if (!data.attemptsLeft)
        await transition(
          session,
          "failed",
          "Too many wrong codes. Start a new session.",
        );
      break;
    case "running":
      await transition(
        session,
        "running",
        undefined,
        typeof data.expiresAt === "string"
          ? new Date(data.expiresAt)
          : undefined,
      );
      break;
    case "busy":
      await db
        .update(doctorSession)
        .set({
          endReason:
            result.message ||
            "Wait for the current Doctor turn to finish, then send your message again.",
        })
        .where(eq(doctorSession.id, id));
      break;
    case "ended":
      await transition(
        session,
        "ended",
        typeof data.endReason === "string" ? data.endReason : result.message,
      );
      break;
    default:
      await transition(
        session,
        "failed",
        result?.message || "The firewall couldn’t complete this request.",
      );
  }
}
/**
 * The row for a repair started on the firewall's own page. The firewall vouches for the code; the
 * console checks the rest: the agent is this organization's, and whoever started it may still manage
 * Doctor. When either fails it answers `refused`, and the firewall ends the repair it already started. The firewall holds one repair per agent, so a row the console still shows as active for the
 * same agent is one the firewall already ended: it is closed here first. Idempotent on a retried upload.
 */
async function createFromFirewall(
  box: Pick<typeof vm.$inferSelect, "id" | "organizationId">,
  id: string,
  created: NonNullable<z.infer<typeof doctorUploadSchema>["created"]>,
  named?: DoctorKind,
) {
  const existing = await db.query.doctorSession.findFirst({ where: eq(doctorSession.id, id) });
  if (existing) {
    if (existing.organizationId !== box.organizationId || existing.firewallVmId !== box.id) throw new ORPCError("FORBIDDEN");
    return;
  }
  const [agent, membership] = await Promise.all([
    // An agent of this organization, or this firewall itself (Firewall Doctor).
    created.vmId === box.id
      ? Promise.resolve({ id: box.id })
      : db.query.vm.findFirst({ where: and(eq(vm.id, created.vmId), eq(vm.organizationId, box.organizationId), eq(vm.role, "openclaw")), columns: { id: true } }),
    db.query.member.findFirst({ where: and(eq(member.userId, created.startedBy), eq(member.organizationId, box.organizationId)), columns: { role: true } }),
  ]);
  // Refused: the firewall ends the repair it already started (doctor.ts flush), instead of retrying.
  if (!agent || !membership || !["owner", "admin"].includes(membership.role)) throw new DoctorRefused();
  // Only the two repairs exist, and the kind has to fit the target. A firewall older than the field names none.
  const kind = doctorRepairKind(created.vmId === box.id);
  if (named && named !== kind) throw new DoctorRefused();
  const stale = await db.query.doctorSession.findMany({
    where: and(eq(doctorSession.vmId, created.vmId), inArray(doctorSession.state, ["proposed", "running"])),
  });
  for (const row of stale) await transition(row, "ended", "A repair started on the firewall replaced this one.");
  await db.insert(doctorSession).values({
    id,
    organizationId: box.organizationId,
    vmId: created.vmId,
    firewallVmId: box.id,
    kind,
    cli: created.cli,
    credentialId: created.credentialId,
    model: created.model,
    state: "proposed",
    summary: created.summary,
    sentVia: created.sentVia || null,
    createdBy: created.startedBy,
  });
}

/** The console will not record a repair started on the firewall: the firewall must end it. */
export class DoctorRefused extends Error {
  constructor() {
    super("The console refused this repair.");
  }
}

/**
 * The link to the firewall's Doctor start page, carrying the credential choices this page would
 * offer. `vmId` is the agent (or the firewall itself) the page selects first: the one whose Doctor
 * tab opened it. It must be this organization's.
 */
export async function runDoctorStartOnFirewall(org: string, actor: Actor & { email: string | null }, vmId?: string) {
  requireDoctorActor(actor, true);
  const [firewall, target] = await Promise.all([
    findOrgMitmBox(org),
    vmId
      ? db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, org), inArray(vm.role, ["openclaw", "mitm"])), columns: { id: true } })
      : Promise.resolve(null),
  ]);
  if (vmId && !target) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  if (!firewall) throw new ORPCError("PRECONDITION_FAILED", { message: "Your organization has no firewall yet, so Doctor can’t run." });
  // The firewall's page cannot ask for the list later, so wait a little for the agents' catalogs,
  // the preselected agent's first.
  const choices = await liveCredentials(org, target?.id ?? firewall.id, 4_000);
  if (!choices.length) throw new ORPCError("PRECONDITION_FAILED", { message: "Add a provider credential or activate included AI tokens before starting Doctor." });
  return openLink(firewall, { userId: actor.userId, email: actor.email, canWrite: true }, "doctor-start", new Date(), undefined, { choices, ...(target ? { agent: target.id } : {}) });
}

export async function ingestDoctorMetadata(
  box: Pick<typeof vm.$inferSelect, "id" | "organizationId" | "role">,
  input: z.infer<typeof doctorUploadSchema>,
) {
  if (box.role !== "mitm") throw new ORPCError("FORBIDDEN");
  if (input.created) await createFromFirewall(box, input.sessionId, input.created, input.kind);
  const session = await doctorSessionFor(box.organizationId, input.sessionId);
  if (session.firewallVmId !== box.id) throw new ORPCError("FORBIDDEN");
  // A row created from the firewall starts as proposed, so Activity gets `doctor.started` like any other repair.
  if (input.created && session.state === "proposed") await transition(session, "running", undefined, new Date(input.created.endsAt));
  if (input.state && !(input.created && input.state === "running")) await transition(session, input.state, input.endReason);
  return { ok: true };
}
