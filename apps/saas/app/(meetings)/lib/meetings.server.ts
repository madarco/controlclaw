import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import {
  DEFAULT_MEETING_POLICY,
  autoJoinSummary,
  autoJoinWidens,
  fullAgentSummary,
  fullAgentWidens,
  presentSummary,
  presentWidens,
  parseMeetingPolicy,
  meetingsOff,
  type MeetingPolicy,
} from "@controlclaw/meetings";
import { reportedMeetingsOff } from "@/app/(vm)/lib/software.schema";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { googleAccount, googleAssignment } from "@/lib/db/schema/google";
import { db, cuid } from "@/lib/db";
import { CONSULT_MODEL_MAIN, CONSULT_PROVIDERS, consultModelChoices, type ConsultModelChoice } from "@controlclaw/meetings/consult-model";
import { getVmLlmModels, getVmLlmStatus } from "@/app/(vm)/lib/vm-command";
import { agentSpeechChoices, assertSpeechModel, alwaysSupported, instructionsSupported, assertWakeSupported, followUpSupported, fullAgentSupported, consultModelSupported, localWakeSupported, presentSupported, orgSpeechProviders, wakeSupported } from "./speech.server";
import { agentSpeechFamilies } from "./speech";
import { agentMeetings } from "@/lib/db/schema/meetings";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { encryptSecret } from "@/lib/secrets-crypto";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { forMember, instructionsView, openPendingInstructions, sealInstructions, type InstructionsFailure } from "./meeting-instructions.server";
import { instructionsCodeSummary, meetingsChangeNeedsCode } from "./meetings-code";
import { findOrgMitmBox } from "@/app/(mitm)/lib/firewall-commands.server";
import { openLink } from "@/app/(vm)/lib/open-link.server";

/** Automatic joining needs an agent that keeps the schedule and a firewall that checks each join. */
function autoJoinSupported(features: readonly string[] | null | undefined, firewallAccess: { meetingsAutoJoin?: boolean } | null | undefined): boolean {
  return firewallAccess?.meetingsAutoJoin === true && !!features?.includes("meetings_autojoin");
}
type Actor = { userId: string; memberRole: string; email?: string | null };
const canManage = (actor: Actor) =>
  ["owner", "admin"].includes(actor.memberRole);
async function agent(orgId: string, vmId: string) {
  const row = await db.query.vm.findFirst({
    where: and(
      eq(vm.id, vmId),
      eq(vm.organizationId, orgId),
      eq(vm.role, "openclaw"),
    ),
  });
  if (!row) throw new ORPCError("NOT_FOUND");
  return row;
}
/**
 * The agent's meetings change as it stands now: the firewall's answer to the last command folded
 * into the stored settings, as getMeetings and the light status read both need it. No live call
 * to the agent.
 */
async function resolveMeetings(orgId: string, vmId: string) {
  const box = await agent(orgId, vmId);
  let settings = await db.query.agentMeetings.findFirst({
    where: and(
      eq(agentMeetings.vmId, vmId),
      eq(agentMeetings.organizationId, orgId),
    ),
  });
  let confirmationRejected = false;
  // The code's expiry and tries, as the firewall reported them when it sent the code.
  let codeExpiresAt: string | null = null;
  let codeAttemptsLeft: number | null = null;
  // Why the meeting instructions of the last change were not written, as the firewall said it.
  let instructionsFailure: InstructionsFailure | null = null;
  if (settings?.commandId) {
    const command = await db.query.firewallCommand.findFirst({
      where: and(
        eq(firewallCommand.id, settings.commandId),
        eq(firewallCommand.organizationId, orgId),
      ),
    });
    const result = command?.result;
    if (result) {
      confirmationRejected = result.status === "invalid_code";
      if (typeof result.data?.expiresAt === "string") codeExpiresAt = result.data.expiresAt;
      if (typeof result.data?.attemptsLeft === "number") codeAttemptsLeft = result.data.attemptsLeft;
      let state = [
        "applied",
        "awaiting_code",
        "invalid_code",
        "expired",
        "cancelled",
        "conflict",
      ].includes(result.status)
        ? result.status
        : "failed";
      if (state === "invalid_code") state = "awaiting_code";
      if (
        state === "awaiting_code" &&
        Date.now() - command!.createdAt.getTime() > 10 * 60_000
      )
        state = "expired";
      let approved: MeetingPolicy | undefined;
      let revision = settings.revision;
      if (
        result.data?.vmId === vmId &&
        Number.isSafeInteger(result.data.revision) &&
        Number(result.data.revision) >= revision
      ) {
        try {
          approved = parseMeetingPolicy(result.data.policy);
          revision = Number(result.data.revision);
        } catch {
          state = "failed";
        }
      }
      if (state === "applied" && !approved) state = "failed";
      const appliedResult = state === "applied" && approved;
      if (appliedResult && JSON.stringify(approved) !== JSON.stringify(parseMeetingPolicy(settings.desired)))
        state = "out_of_sync";
      const failure = result.data?.instructions;
      if (state === "failed" && typeof failure === "string") instructionsFailure = (["changed", "waiting", "no_code", "too_long", "characters"].includes(failure) ? failure : "failed") as InstructionsFailure;
      // New instructions are kept while their change waits, and after a failure that did not reach
      // them (the firewall or the agent did not answer), so Retry sends them again. Dropped once
      // written, refused for a reason of theirs, cancelled or expired.
      const keepInstructions = state === "awaiting_code" || (["failed", "conflict"].includes(state) && !instructionsFailure && result.data?.instructionsWritten !== true);
      const [updated] = await db
        .update(agentMeetings)
        .set({
          state,
          revision,
          ...(appliedResult ? { applied: approved } : {}),
          // New instructions are kept only while their change waits.
          ...(keepInstructions ? {} : { pendingInstructions: null }),
          sentVia:
            typeof result.data?.sentVia === "string"
              ? result.data.sentVia.slice(0, 200)
              : settings.sentVia,
        })
        .where(
          and(
            eq(agentMeetings.vmId, vmId),
            eq(agentMeetings.commandId, settings.commandId),
          ),
        )
        .returning();
      if (updated) settings = updated;
    } else if (command && Date.now() - command.createdAt.getTime() > 180000) {
      const [updated] = await db
        .update(agentMeetings)
        .set({ state: "failed" })
        .where(
          and(
            eq(agentMeetings.vmId, vmId),
            eq(agentMeetings.commandId, settings.commandId),
          ),
        )
        .returning();
      if (updated) settings = updated;
    }
  }
  const firewall = await findOrgMitmBox(orgId);
  // A wrong code's answer carries no expiry: the code is still the one the proposal sent. Rare
  // (only after a wrong code), and narrowed to this firewall's commands.
  if (settings?.state === "awaiting_code" && !codeExpiresAt && settings.changeId && firewall) {
    const proposal = await db.query.firewallCommand.findFirst({
      where: and(
        eq(firewallCommand.mitmVmId, firewall.id),
        eq(firewallCommand.organizationId, orgId),
        eq(firewallCommand.action, "meetings.propose"),
        sql`${firewallCommand.payload}->>'changeId' = ${settings.changeId}`,
      ),
      orderBy: (c, { desc }) => [desc(c.createdAt)],
    });
    const data = proposal?.result?.data;
    if (typeof data?.expiresAt === "string") codeExpiresAt = data.expiresAt;
  }
  return { box, settings, firewall, confirmationRejected, codeExpiresAt, codeAttemptsLeft, instructionsFailure };
}

/**
 * Where an agent's meetings change is, without the live reads getMeetings makes: for a client that
 * polls while a code is out (change_status, area "meetings").
 */
export async function meetingsStatus(orgId: string, vmId: string) {
  const { settings, confirmationRejected, codeExpiresAt, codeAttemptsLeft, instructionsFailure } = await resolveMeetings(orgId, vmId);
  const waiting = settings?.state === "awaiting_code";
  return {
    state: settings?.state ?? "disabled",
    sentVia: settings?.sentVia ?? null,
    attemptsLeft: waiting && !confirmationRejected ? codeAttemptsLeft : null,
    expiresAt: waiting ? codeExpiresAt : null,
    confirmationRejected: waiting && confirmationRejected,
    /** Why new meeting instructions were not written, as the firewall said it. */
    instructionsFailure,
  };
}

export async function getMeetings(orgId: string, actor: Actor, vmId: string) {
  const { box, settings, firewall, confirmationRejected, codeExpiresAt, codeAttemptsLeft, instructionsFailure } = await resolveMeetings(orgId, vmId);
  // The two live reads from the agent, side by side.
  const [instructions, consultModel] = await Promise.all([
    instructionsView(box, { supported: instructionsSupported(box.software?.features, firewall?.access), agentUpdated: !!box.software?.features?.includes("meeting_instructions") }, settings?.pendingInstructions ?? null, instructionsFailure),
    consultModelView(box, consultModelSupported(box.software?.features, firewall?.access)),
  ]);
  const speechProviders = await orgSpeechProviders(orgId);
  // Which models this agent's voice adapter can run, per provider (D13/D14).
  const firewallAccess = firewall?.access;
  const firewallFamilies = firewallAccess?.speechFamilies === true;
  const speechModels = await agentSpeechChoices(box.software?.features, firewallFamilies);
  const speechFamilies = firewallFamilies ? agentSpeechFamilies(box.software?.features) : [];
  // Where invites can come from for this agent: its own mailbox, and the organization's Google
  // Calendar when this agent was given the account. Addresses only; no meeting ever reaches here.
  const inbox = await db.query.agentmailInbox.findFirst({ where: and(eq(agentmailInbox.vmId, vmId), eq(agentmailInbox.organizationId, orgId)) });
  const [calendar] = await db
    .select({ label: googleAccount.accountLabel, services: googleAccount.services })
    .from(googleAssignment)
    .innerJoin(googleAccount, eq(googleAccount.id, googleAssignment.accountId))
    .where(and(eq(googleAssignment.vmId, vmId), eq(googleAssignment.organizationId, orgId)));
  return {
    autoJoin: {
      // Both the agent and its firewall have to take the setting: older parsers refuse the key.
      supported: autoJoinSupported(box.software?.features, firewallAccess),
      mailbox: inbox?.address ?? null,
      calendar: calendar && (calendar.services as string[]).includes("calendar") ? (calendar.label ?? "the connected Google account") : null,
    },
    speechProviders,
    speechModels,
    speechFamilies,
    // Wake words can be set only when both the agent and its firewall take them (D4).
    wakeSupported: wakeSupported(box.software?.features, firewallAccess),
    // GPT-Live in wake mode listens on the agent and connects only when called (D6/D7).
    localWake: localWakeSupported(box.software?.features, firewallAccess),
    // Acting on a meeting after it ends: both the agent and its firewall must know the switch.
    followUpSupported: followUpSupported(box.software?.features, firewallAccess),
    // Always listening and the reminders switch (meet-always-listening.md): both sides updated.
    alwaysSupported: alwaysSupported(box.software?.features, firewallAccess),
    // Full agent in meetings (docs/plans/meeting-full-agent.md): both sides updated.
    fullAgentSupported: fullAgentSupported(box.software?.features, firewallAccess),
    // Presenting in meetings (docs/plans/meeting-present.md): both sides updated.
    presentSupported: presentSupported(box.software?.features, firewallAccess),
    // Meeting instructions written here and confirmed with a code (console-v3 unit 11).
    // The text is for owners and admins; members see whether there is any.
    instructions: canManage(actor) ? instructions : forMember(instructions),
    // The meeting model (docs/plans/meeting-model.md): the fast models this agent's providers list.
    consultModel,
    vm: {
      id: box.id,
      name: box.name,
      supported: (box.ramGb ?? 0) >= 8 && box.secured,
      running: box.status === "running",
      // The OpenClaw it runs, and whether that has no meetings (newer than the reviewed Meet patch;
      // the role removes the Meet plugin there). The settings still save; the agent joins nothing.
      openclaw: box.software?.openclaw ?? null,
      meetingsOff: meetingsOff(box.software?.openclaw, reportedMeetingsOff(box.software?.features)),
    },
    canManage: canManage(actor),
    desired: settings?.desired ?? DEFAULT_MEETING_POLICY,
    applied: settings?.applied ?? null,
    revision: settings?.revision ?? 0,
    state: settings?.state ?? "disabled",
    sentVia: settings?.sentVia ?? null,
    confirmationRejected: settings?.state === "awaiting_code" && confirmationRejected,
    /** What the code dialog shows while a code is out: the change it confirms, its expiry and tries. */
    code:
      settings?.state === "awaiting_code"
        ? {
            summary: settings.pendingInstructions
              ? instructionsCodeSummary(agentHostname(box), meetingsChangeNeedsCode(settings.applied ? parseMeetingPolicy(settings.applied) : null, parseMeetingPolicy(settings.desired)))
              : meetingsCodeSummary(parseMeetingPolicy(settings.desired), settings.applied ? parseMeetingPolicy(settings.applied) : null),
            expiresAt: codeExpiresAt,
            attemptsLeft: confirmationRejected ? null : codeAttemptsLeft,
          }
        : null,
  };
}
/** The change a meetings code confirms: the opening of the firewall's message (rust/bins/mitm-agent/src/channels/meetings.rs), word for word. */
export function meetingsCodeSummary(policy: MeetingPolicy, applied: MeetingPolicy | null = null): string {
  // Meetings already on with this speech: the code is only about joining without the owner, or Full agent.
  if (applied?.enabled && JSON.stringify(applied.speech ?? null) === JSON.stringify(policy.speech ?? null)) {
    if (policy.autoJoin && autoJoinWidens(applied.autoJoin, policy.autoJoin)) return autoJoinSummary(policy.autoJoin).replace(/\.$/, "");
    if (policy.fullAgent && fullAgentWidens(applied.fullAgent, policy.fullAgent)) return fullAgentSummary().replace(/\.$/, "");
    if (presentWidens(applied.present, policy.present)) return presentSummary().replace(/\.$/, "");
  }
  return policy.speech
    ? `Enable guest Google Meet from your enrolled browser. Allow Bidi speech through ${policy.speech.provider}, model ${policy.speech.model}, for at most ${policy.speech.maxMinutes} minutes per call`
    : "Enable guest Google Meet from your enrolled browser. Transcript keeps microphone and camera off";
}
export async function changeMeetings(
  orgId: string,
  actor: Actor,
  input: {
    vmId: string;
    action: "save" | "confirm" | "cancel" | "retry";
    policy?: MeetingPolicy;
    code?: string;
    /** New meeting instructions and the version of them that was read, with a save. */
    instructions?: { text: string; version: string };
  },
) {
  if (!canManage(actor)) throw new ORPCError("FORBIDDEN");
  const box = await agent(orgId, input.vmId);
  if (!box.secured || (box.ramGb ?? 0) < 8)
    throw new ORPCError("BAD_REQUEST", {
      message: "Meetings need a secured agent of size Standard or larger.",
    });
  const firewall = await findOrgMitmBox(orgId);
  if (!firewall || firewall.status !== "running")
    throw new ORPCError("PRECONDITION_FAILED", {
      message: "Start your firewall first.",
    });
  const policy =
    input.action === "save" ? parseMeetingPolicy(input.policy) : undefined;
  const view = await getMeetings(orgId, actor, input.vmId);
  if (policy?.enabled && policy.speech && !view.speechProviders.some(p => p.credentialId === policy.speech!.credentialId && p.provider === policy.speech!.provider))
    throw new ORPCError("BAD_REQUEST", {message: "Choose an approved speech provider from this organization."});
  if (policy?.wake) assertWakeSupported(box.software?.features, firewall.access);
  if (policy?.autoJoin && !autoJoinSupported(box.software?.features, firewall.access))
    throw new ORPCError("BAD_REQUEST", { message: "Update this agent and your firewall before turning on automatic joining." });
  if (policy?.followUp && !followUpSupported(box.software?.features, firewall.access))
    throw new ORPCError("BAD_REQUEST", { message: "Update this agent and its firewall to act on meetings after they end." });
  if ((policy?.always !== undefined || policy?.reminders !== undefined) && !alwaysSupported(box.software?.features, firewall.access))
    throw new ORPCError("BAD_REQUEST", { message: "Update this agent and its firewall to use always listening." });
  if (policy?.present !== undefined && !presentSupported(box.software?.features, firewall.access))
    throw new ORPCError("BAD_REQUEST", { message: "Update this agent and its firewall to let it present in meetings." });
  if (policy?.consultModel !== undefined) {
    if (!consultModelSupported(box.software?.features, firewall.access))
      throw new ORPCError("BAD_REQUEST", { message: "Update this agent and its firewall to choose a model for meetings." });
    // Unchanged is always fine (the agent falls back to its default if it can no longer use it).
    const unchanged = policy.consultModel === view.desired.consultModel;
    if (policy.consultModel !== CONSULT_MODEL_MAIN && !unchanged) {
      if (!view.consultModel.choices)
        throw new ORPCError("BAD_REQUEST", { message: "ControlClaw couldn’t read the agent’s models. Start the agent and try again." });
      if (!view.consultModel.choices.some((c) => c.ref === policy.consultModel))
        throw new ORPCError("BAD_REQUEST", { message: "Choose a model this agent can use." });
    }
  }
  if (input.instructions && (input.action !== "save" || !instructionsSupported(box.software?.features, firewall.access)))
    throw new ORPCError("BAD_REQUEST", { message: "Update this agent and its firewall to write its meeting instructions here." });
  if (policy?.fullAgent && !fullAgentSupported(box.software?.features, firewall.access))
    throw new ORPCError("BAD_REQUEST", { message: "Update this agent and its firewall to let it act fully in meetings." });
  if (policy?.enabled && policy.speech)
    await assertSpeechModel(policy.speech, box.software?.features, firewall.access?.speechFamilies === true, view.desired.speech);
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select id from ${vm} where ${vm.id} = ${box.id} for update`,
    );
    let current = await tx.query.agentMeetings.findFirst({
      where: eq(agentMeetings.vmId, box.id),
    });
    if (!current) {
      [current] = await tx
        .insert(agentMeetings)
        .values({
          vmId: box.id,
          organizationId: orgId,
          desired: DEFAULT_MEETING_POLICY,
        })
        .returning();
    }
    if (
      input.action === "save" &&
      ["queued", "awaiting_code"].includes(current.state)
    )
      throw new ORPCError("CONFLICT", {
        message: "Finish or cancel the pending change.",
      });
    if (
      ["confirm", "cancel"].includes(input.action) &&
      current.state !== "awaiting_code"
    )
      throw new ORPCError("CONFLICT");
    if (
      input.action === "retry" &&
      !["failed", "conflict"].includes(current.state)
    )
      throw new ORPCError("CONFLICT");
    let requestedPolicy = policy;
    let retryApproved = current.state === "conflict";
    if (input.action === "retry" && !retryApproved && current.commandId) {
      const previous = await tx.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, current.commandId) });
      const data = previous?.result?.data;
      if (data?.vmId === box.id && Number.isSafeInteger(data.revision) && Number(data.revision) >= current.revision) {
        try { parseMeetingPolicy(data.policy); retryApproved = true; } catch { /* An incomplete result does not prove approval. */ }
      }
    }
    // Instructions still kept after a failure: Retry proposes them again, with the settings, for a new code.
    const retryInstructions = input.action === "retry" ? openPendingInstructions(current.pendingInstructions) : null;
    if (retryInstructions) retryApproved = false;
    if (input.action === "retry" && !retryApproved)
      requestedPolicy = parseMeetingPolicy(current.desired);
    const instructions = input.instructions ?? retryInstructions ?? undefined;
    const changeId = requestedPolicy ? randomUUID() : current.changeId;
    const commandId = cuid();
    const action =
      requestedPolicy
        ? "propose"
        : input.action === "retry"
          ? "push"
          : input.action;
    await tx
      .insert(firewallCommand)
      .values({
        id: commandId,
        organizationId: orgId,
        mitmVmId: firewall.id,
        action: `meetings.${action}`,
        requestedByUserId: actor.userId,
        payload: {
          vmId: box.id,
          changeId,
          ...(requestedPolicy ? { revision: current.revision, policy: requestedPolicy } : {}),
        },
        // The code, or the new instructions: the queue keeps them only until the firewall takes the command.
        payloadCiphertext:
          input.action === "confirm"
            ? JSON.stringify(
                encryptSecret(JSON.stringify({ code: input.code ?? "" })),
              )
            : requestedPolicy && instructions
              ? JSON.stringify(encryptSecret(JSON.stringify({ instructions })))
              : null,
      });
    await tx
      .update(agentMeetings)
      .set({
        ...(requestedPolicy ? { desired: requestedPolicy, pendingInstructions: instructions ? sealInstructions(instructions) : null } : {}),
        changeId,
        commandId,
        state: "queued",
        updatedAt: new Date(),
      })
      .where(eq(agentMeetings.vmId, box.id));
  });
  return getMeetings(orgId, actor, input.vmId);
}
/** The fast models this agent's model providers offer (its live bindings), best first. */
/**
 * The fast models the agent's own OpenClaw lists for its providers, read live from the agent, the same
 * list the agent picks its default from. `choices` is null when the agent could not be asked.
 */
async function consultModelView(box: Awaited<ReturnType<typeof agent>>, supported: boolean): Promise<{ supported: boolean; choices: ConsultModelChoice[] | null }> {
  if (!supported || box.status !== "running") return { supported, choices: null };
  try {
    const { providers } = await getVmLlmStatus(box);
    const listed: Record<string, string[]> = {};
    await Promise.all(CONSULT_PROVIDERS.filter((p) => providers.includes(p)).map(async (p) => {
      listed[p] = (await getVmLlmModels(box, p, 10_000)).models.map((m) => m.id);
    }));
    return { supported, choices: consultModelChoices(providers, listed) };
  } catch (error) {
    console.warn("[meetings] model list failed", { vmId: box.id, error: (error as Error).message });
    return { supported, choices: null };
  }
}
export async function openMeetings(orgId: string, actor: Actor, vmId: string) {
  if (!canManage(actor)) throw new ORPCError("FORBIDDEN");
  return openLink(
    await agent(orgId, vmId),
    { userId: actor.userId, email: actor.email ?? null, canWrite: true },
    "meetings",
  );
}
export type MeetingsView = Awaited<ReturnType<typeof getMeetings>>;
