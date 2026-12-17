import "server-only";
import {
  maskPhoneMetadata,
  maskTwilioAccountSids,
} from "@/lib/firewall/phone-activity";
import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, ne, lt, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { agentSpeechChoices, assertSpeechModel, assertWakeSupported, orgSpeechProviders, wakeSupported } from "@/app/(meetings)/lib/speech.server";
import { phoneAccount, phoneChange } from "@/lib/db/schema/phone";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import {
  findOrgMitmBox,
  queueFirewallCommand,
  staleCommandMessage,
  type FirewallCommandRow,
} from "@/app/(mitm)/lib/firewall-commands.server";
import {
  phoneCommand,
  emptyPhone,
  phoneInput,
  phoneSummary,
  phoneError,
  phoneVoiceEditSupported,
} from "./phone.schema";
const open = ["queued", "awaiting_code"] as const;
type Actor = { userId: string; role: MemberRole };
function manage(actor: Actor) {
  if (!hasPermission(actor.role, "manageIntegrations"))
    throw new ORPCError("FORBIDDEN");
}
function view(row: typeof phoneChange.$inferSelect) {
  return {
    ...row,
    summary: maskTwilioAccountSids(row.summary),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    stuck: false,
  };
}
/**
 * Open the agent's call history (`/__cc/phone` on the box) in this browser. The history and its
 * transcripts stay on the agent; this only signs the Open intent the firewall checks.
 */
export async function openPhoneHistory(orgId: string, actor: Actor & { email: string | null }, vmId: string) {
  manage(actor);
  const box = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, orgId), eq(vm.role, "openclaw")),
  });
  if (!box) throw new ORPCError("NOT_FOUND");
  return openLink(box, { userId: actor.userId, email: actor.email, canWrite: true }, "phone");
}
export async function getPhone(orgId: string) {
  const [account, box, agents, change] = await Promise.all([
    db.query.phoneAccount.findFirst({
      where: eq(phoneAccount.organizationId, orgId),
    }),
    findOrgMitmBox(orgId),
    db
      .select({ id: vm.id, name: vm.name, software: vm.software })
      .from(vm)
      .where(
        and(
          eq(vm.organizationId, orgId),
          eq(vm.role, "openclaw"),
          ne(vm.status, "deleting"),
        ),
      ),
    db.query.phoneChange.findFirst({
      where: and(
        eq(phoneChange.organizationId, orgId),
        inArray(phoneChange.status, [...open]),
      ),
      orderBy: desc(phoneChange.createdAt),
    }),
  ]);
  const speechProviders = await orgSpeechProviders(orgId);
  return {
    speechProviders,
    summary: maskPhoneMetadata(account?.snapshot ?? emptyPhone),
    needsToken: account?.needsToken ?? false,
    supported: !!box?.phoneSeenAt,
    // Each agent with the speech models its voice adapter can run, per provider (D13/D14).
    agents: await Promise.all(
      agents.map(async ({ software, ...a }) => ({
        ...a,
        speechModels: await agentSpeechChoices(software?.features, box?.access?.speechFamilies === true),
        wakeSupported: wakeSupported(software?.features, box?.access),
        // Speech model, wake words and limits change in one save on the assigned number (T-phonevoice).
        voiceEditSupported: phoneVoiceEditSupported(software?.features, box?.access),
        // The agent's `speech_*` features, when the firewall lets them count: none means only
        // gpt-realtime-1.5 (an adapter or firewall from before the speech families).
        speechFamilies: box?.access?.speechFamilies === true ? (software?.features ?? []).filter((f) => f.startsWith("speech_")) : [],
      })),
    ),
    change: change ? view(change) : null,
  };
}
export async function changePhone(orgId: string, actor: Actor, raw: unknown) {
  manage(actor);
  const input = phoneInput.parse(raw),
    box = await findOrgMitmBox(orgId);
  if (!box?.phoneSeenAt)
    throw new ORPCError("PRECONDITION_FAILED", {
      message: "Update your firewall to enable Phone.",
    });
  const payload: Record<string, unknown> = {},
    secret: Record<string, unknown> = {};
  if (input.action === "connect") {
    // Reserve before forwarding credentials. A hash keeps an unvalidated SID out of display metadata.
    const key = createHash("sha256")
      .update(input.accountSid.toLowerCase())
      .digest("hex");
    payload.accountKey = key;
    secret.accountSid = input.accountSid;
    secret.authToken = input.authToken;
    payload.kind = "connect";
  }
  if (input.action === "assign") {
    const target = await db.query.vm.findFirst({
      where: and(
        eq(vm.id, input.vmId),
        eq(vm.organizationId, orgId),
        eq(vm.role, "openclaw"),
        ne(vm.status, "deleting"),
      ),
    });
    if (!target) throw new ORPCError("NOT_FOUND");
    const account = await db.query.phoneAccount.findFirst({
      where: eq(phoneAccount.organizationId, orgId),
    });
    if (input.speech && !account?.snapshot?.realtimeSupported)
      throw new ORPCError("PRECONDITION_FAILED", {
        message:
          "Refresh Phone after updating your firewall for realtime calls.",
      });
    if (input.speech || input.wake) {
      const firewall = await findOrgMitmBox(orgId);
      if (input.speech) await assertSpeechModel(input.speech, target.software?.features, firewall?.access?.speechFamilies === true);
      if (input.wake) assertWakeSupported(target.software?.features, firewall?.access);
    }
    if (!account?.accountSid || account.assignedVmId || account.needsToken)
      throw new ORPCError("CONFLICT", {
        message: "Connect the account and unassign its current agent first.",
      });
    Object.assign(payload, input, {
      kind: "assign",
      hostname: agentHostname(target),
      name: target.name,
    });
    delete payload.action;
  }
  if (input.action === "callers")
    Object.assign(payload, {
      kind: "callers",
      allowFrom: input.allowFrom,
      allowAll: input.allowAll,
    });
  if (input.action === "wake") {
    const firewall = await findOrgMitmBox(orgId);
    const account = await db.query.phoneAccount.findFirst({ where: eq(phoneAccount.organizationId, orgId) });
    const target = account?.assignedVmId ? await db.query.vm.findFirst({ where: and(eq(vm.id, account.assignedVmId), eq(vm.organizationId, orgId)) }) : null;
    assertWakeSupported(target?.software?.features, firewall?.access);
    Object.assign(payload, { kind: "wake", wake: input.wake });
  }
  if (input.action === "voice") {
    const [firewall, account] = await Promise.all([
      findOrgMitmBox(orgId),
      db.query.phoneAccount.findFirst({ where: eq(phoneAccount.organizationId, orgId) }),
    ]);
    const target = account?.assignedVmId
      ? await db.query.vm.findFirst({ where: and(eq(vm.id, account.assignedVmId), eq(vm.organizationId, orgId)) })
      : null;
    if (!target || !account?.snapshot?.assignment) throw new ORPCError("CONFLICT", { message: "Assign a number first." });
    if (!phoneVoiceEditSupported(target.software?.features, firewall?.access))
      throw new ORPCError("PRECONDITION_FAILED", { message: "Update this agent and its firewall to change the voice here." });
    if (input.speech) {
      if (!account.snapshot.realtimeSupported)
        throw new ORPCError("PRECONDITION_FAILED", { message: "Refresh Phone after updating your firewall for realtime calls." });
      // The model the number already uses stays acceptable, so lowering a limit is never refused for it.
      await assertSpeechModel(input.speech, target.software?.features, firewall?.access?.speechFamilies === true, account.snapshot.assignment.speech);
    }
    if (input.wake) assertWakeSupported(target.software?.features, firewall?.access);
    Object.assign(payload, {
      kind: "voice",
      speech: input.speech,
      ...(input.wake ? { wake: input.wake } : {}),
      maxDurationSeconds: input.maxDurationSeconds,
      maxConcurrentCalls: input.maxConcurrentCalls,
    });
  }
  if (input.action === "limits")
    Object.assign(payload, {
      kind: "limits",
      maxDurationSeconds: input.maxDurationSeconds,
      maxConcurrentCalls: input.maxConcurrentCalls,
    });
  await db
    .update(phoneChange)
    .set({ status: "expired", error: "The change expired. Start again." })
    .where(
      and(
        eq(phoneChange.organizationId, orgId),
        inArray(phoneChange.status, [...open]),
        lt(phoneChange.createdAt, new Date(Date.now() - 10 * 60_000)),
      ),
    );
  // Revocation must remain available while a proposal is awaiting consent.
  if (input.action === "unassign" || input.action === "disconnect")
    await db
      .update(phoneChange)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(phoneChange.organizationId, orgId),
          inArray(phoneChange.status, [...open]),
        ),
      );
  const id = cuid();
  const inserted = await db
    .insert(phoneChange)
    .values({
      id,
      organizationId: orgId,
      summary:
        input.action === "unassign"
          ? "Unassign Phone and clear its Twilio routing"
          : input.action === "disconnect"
            ? "Disconnect Twilio account and clear its routing"
            : input.action === "voice"
              ? "Phone: voice settings"
              : `Phone: ${input.action}`,
    })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length)
    throw new ORPCError("CONFLICT", {
      message: "Finish or cancel the current Phone change first.",
    });
  let queued = false;
  let reserved = false;
  try {
    if (input.action === "connect") {
      const key = payload.accountKey as string;
      await db
        .insert(phoneAccount)
        .values({ organizationId: orgId })
        .onConflictDoNothing();
      try {
        const prior = await db.query.phoneAccount.findFirst({
          where: eq(phoneAccount.organizationId, orgId),
        });
        const rows = await db
          .update(phoneAccount)
          .set({ accountKey: key })
          .where(
            and(
              eq(phoneAccount.organizationId, orgId),
              sql`(${phoneAccount.accountKey} is null or ${phoneAccount.accountKey} = ${key})`,
            ),
          )
          .returning();
        if (!rows.length) throw new Error("account mismatch");
        reserved = !prior?.accountKey;
      } catch {
        throw new ORPCError("CONFLICT", {
          message:
            "This Twilio account is reserved by another organization, or this organization already uses a different account.",
        });
      }
    }
    if (input.action === "disconnect") {
      const account = await db.query.phoneAccount.findFirst({
        where: eq(phoneAccount.organizationId, orgId),
      });
      payload.accountKey = account?.accountKey ?? null;
    }
    const command = await queueFirewallCommand({
      organizationId: orgId,
      mitmVmId: box.id,
      action: phoneCommand(input.action),
      payload: { ...payload, changeId: id },
      secret: Object.keys(secret).length ? secret : undefined,
      requestedByUserId: actor.userId,
    });
    queued = true;
    await db
      .update(phoneChange)
      .set({ commandId: command.id })
      .where(eq(phoneChange.id, id));
  } catch (error) {
    await db.transaction(async (tx) => {
      if (reserved && !queued)
        await tx
          .update(phoneAccount)
          .set({ accountKey: null })
          .where(
            and(
              eq(phoneAccount.organizationId, orgId),
              eq(phoneAccount.accountKey, payload.accountKey as string),
              sql`${phoneAccount.accountSid} is null`,
            ),
          );
      await tx
        .update(phoneChange)
        .set({ status: "failed", error: "Couldn’t queue the change." })
        .where(eq(phoneChange.id, id));
    });
    if (error instanceof ORPCError) throw error;
    throw new ORPCError("INTERNAL_SERVER_ERROR", {
      message: "Couldn’t queue the Phone change.",
    });
  }
  return { changeId: id };
}
export async function getPhoneChange(orgId: string, id: string) {
  const row = await db.query.phoneChange.findFirst({
    where: and(eq(phoneChange.id, id), eq(phoneChange.organizationId, orgId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND");
  const stale = row.commandId
    ? await staleCommandMessage(row.commandId, row.createdAt, new Date())
    : null;
  return { ...view(row), stuck: !!stale, error: row.error ?? stale };
}
export async function answerPhone(
  orgId: string,
  actor: Actor,
  id: string,
  code?: string,
) {
  manage(actor);
  const row = await getPhoneChange(orgId, id),
    box = await findOrgMitmBox(orgId);
  if (!box || !open.includes(row.status as (typeof open)[number]))
    throw new ORPCError("CONFLICT", {
      message: "That change is no longer waiting.",
    });
  const original = row.commandId
    ? await db.query.firewallCommand.findFirst({
        where: and(
          eq(firewallCommand.id, row.commandId),
          eq(firewallCommand.organizationId, orgId),
        ),
        columns: { payload: true },
      })
    : null;
  await queueFirewallCommand({
    organizationId: orgId,
    mitmVmId: box.id,
    action: code ? "phone.confirm" : "phone.cancel",
    payload: {
      changeId: id,
      ...(typeof original?.payload.accountKey === "string"
        ? { accountKey: original.payload.accountKey }
        : {}),
    },
    ...(code ? { secret: { code } } : {}),
    requestedByUserId: actor.userId,
  });
  if (!code)
    await db
      .update(phoneChange)
      .set({ status: "cancelled" })
      .where(eq(phoneChange.id, id));
  return { ok: true };
}
export async function syncPhoneSnapshot(orgId: string, raw: unknown) {
  const parsed = phoneSummary.safeParse(raw);
  if (!parsed.success) return;
  const data = parsed.data;
  const previous = await db.query.phoneAccount.findFirst({
    where: eq(phoneAccount.organizationId, orgId),
  });
  const needsToken = !!previous?.accountSid && !data.accountSid;
  // Preserve the display copy after a firewall rebuild, but never use it to authorize an assignment.
  const snapshot = needsToken ? maskPhoneMetadata(previous.snapshot) : data;
  await db
    .insert(phoneAccount)
    .values({
      organizationId: orgId,
      accountSid: data.accountSid,
      assignedVmId: data.assignment?.vmId ?? null,
      snapshot,
      needsToken,
      seenAt: new Date(),
    })
    .onConflictDoUpdate({
      target: phoneAccount.organizationId,
      set: {
        accountSid:
          data.accountSid ??
          (previous?.accountSid
            ? maskTwilioAccountSids(previous.accountSid)
            : null),
        assignedVmId: needsToken ? null : (data.assignment?.vmId ?? null),
        snapshot,
        needsToken,
        seenAt: new Date(),
        updatedAt: new Date(),
      },
    });
}
export async function onPhoneResult(
  box: typeof vm.$inferSelect,
  row: FirewallCommandRow,
) {
  if (row.organizationId !== box.organizationId) return;
  if (row.action === "phone.disconnect") {
    const parsed = phoneSummary.safeParse(row.result?.data);
    const success =
      row.result?.ok === true &&
      row.result.status === "applied" &&
      parsed.success &&
      parsed.data.accountSid === null &&
      parsed.data.status === "disconnected" &&
      parsed.data.assignment === null &&
      !parsed.data.cleanupPending;
    // Consume the matching command once. A late or replayed result must not release a new reservation.
    await db.transaction(async (tx) => {
      const changed = await tx
        .update(phoneChange)
        .set({
          status: success ? "applied" : "failed",
          error: success ? null : phoneError(row.result?.message),
        })
        .where(
          and(
            eq(phoneChange.organizationId, box.organizationId),
            eq(phoneChange.id, String(row.payload.changeId ?? "")),
            eq(phoneChange.commandId, row.id),
            inArray(phoneChange.status, [...open]),
          ),
        )
        .returning({ id: phoneChange.id });
      if (!success || !changed.length) return;
      await tx
        .update(phoneAccount)
        .set({
          accountSid: null,
          accountKey: null,
          assignedVmId: null,
          snapshot: parsed.data,
          needsToken: false,
          seenAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(phoneAccount.organizationId, box.organizationId),
            sql`${phoneAccount.accountKey} is not distinct from ${row.payload.accountKey ?? null}`,
          ),
        );
    });
    return;
  }
  await syncPhoneSnapshot(box.organizationId, row.result?.data);
  const id =
    typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!id) return;
  const r = row.result,
    d = r?.data ?? {};
  const status =
    r?.status === "code_sent" || r?.status === "invalid_code"
      ? "awaiting_code"
      : r?.status === "expired"
        ? "expired"
        : r?.status === "cancelled"
          ? "cancelled"
          : r?.ok
            ? "applied"
            : "failed";
  if (
    ["failed", "expired", "cancelled"].includes(status) &&
    d.accountSid === null &&
    typeof row.payload.accountKey === "string"
  ) {
    await db
      .update(phoneAccount)
      .set({ accountKey: null })
      .where(
        and(
          eq(phoneAccount.organizationId, box.organizationId),
          eq(phoneAccount.accountKey, row.payload.accountKey),
          sql`${phoneAccount.accountSid} is null`,
        ),
      );
  }
  await db
    .update(phoneChange)
    .set({
      status,
      ...(r?.status === "code_sent" && typeof r.message === "string"
        ? { summary: maskTwilioAccountSids(r.message) }
        : {}),
      tofu:
        r?.ok === true &&
        typeof r.message === "string" &&
        r.message.startsWith("Applied without a code"),
      ...(typeof d.sentVia === "string" ? { sentVia: d.sentVia } : {}),
      ...(typeof d.expiresAt === "string"
        ? { expiresAt: new Date(d.expiresAt) }
        : {}),
      ...(typeof d.attemptsLeft === "number"
        ? { attemptsLeft: d.attemptsLeft }
        : {}),
      error: r?.ok ? null : phoneError(r?.message || r?.status),
    })
    .where(
      and(
        eq(phoneChange.id, id),
        eq(phoneChange.organizationId, box.organizationId),
        inArray(phoneChange.status, [...open]),
      ),
    );
}
export async function queuePhoneForget(agent: typeof vm.$inferSelect) {
  const box = await findOrgMitmBox(agent.organizationId);
  if (box?.phoneSeenAt)
    await queueFirewallCommand({
      organizationId: agent.organizationId,
      mitmVmId: box.id,
      action: "phone.forget",
      payload: { vmId: agent.id },
    });
}
