import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, ne, lt, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { vm, user } from "@/lib/db/schema";
import {
  agentmailOrg,
  agentmailInbox,
  agentmailChange,
} from "@/lib/db/schema/agentmail";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import {
  findOrgMitmBox,
  queueFirewallCommand,
  type FirewallCommandRow,
} from "@/app/(mitm)/lib/firewall-commands.server";
import {
  agentmailInput,
  agentmailSummary,
  defaultAgentMailSenders,
  type AgentMailInput,
} from "./agentmail.schema";
function allowed(role: string) {
  if (!hasPermission(role as MemberRole, "manageIntegrations"))
    throw new ORPCError("FORBIDDEN");
}
export async function getAgentMail(
  orgId: string,
  role: string,
  userId?: string,
) {
  allowed(role);
  const [account, inboxes, agents, changes, box, owner] = await Promise.all([
    db.query.agentmailOrg.findFirst({
      where: eq(agentmailOrg.organizationId, orgId),
    }),
    db.query.agentmailInbox.findMany({
      where: eq(agentmailInbox.organizationId, orgId),
    }),
    db.query.vm.findMany({
      where: and(
        eq(vm.organizationId, orgId),
        eq(vm.role, "openclaw"),
        ne(vm.status, "deleting"),
      ),
      columns: { id: true, name: true, status: true },
    }),
    db.query.agentmailChange.findMany({
      where: eq(agentmailChange.organizationId, orgId),
      orderBy: [desc(agentmailChange.createdAt)],
      limit: 1,
    }),
    findOrgMitmBox(orgId),
    userId
      ? db.query.user.findFirst({
          where: eq(user.id, userId),
          columns: { email: true },
        })
      : undefined,
  ]);
  return {
    account: account ?? null,
    inboxes,
    agents,
    change: changes.at(0) ?? null,
    supported: !!box?.agentmailSeenAt,
    ownerEmail: owner?.email ?? account?.humanEmail ?? "",
  };
}
export type AgentMailView = Awaited<ReturnType<typeof getAgentMail>>;
export async function changeAgentMail(
  orgId: string,
  actor: { userId: string; memberRole: string },
  raw: AgentMailInput,
) {
  allowed(actor.memberRole);
  const input = agentmailInput.parse(raw),
    box = await findOrgMitmBox(orgId);
  if (!box?.agentmailSeenAt)
    throw new ORPCError("BAD_REQUEST", {
      message: "Update your firewall to enable AgentMail.",
    });
  const payload: Record<string, unknown> = { ...input };
  delete payload.action;
  if (["signup", "create", "import"].includes(input.action)) {
    const [account, signedIn] = await Promise.all([
      db.query.agentmailOrg.findFirst({
        where: eq(agentmailOrg.organizationId, orgId),
      }),
      db.query.user.findFirst({
        where: eq(user.id, actor.userId),
        columns: { email: true },
      }),
    ]);
    const ownerEmail =
      account?.humanEmail ?? ("humanEmail" in input ? input.humanEmail : undefined);
    if (ownerEmail)
      payload.allowedSenders = defaultAgentMailSenders(
        ownerEmail,
        signedIn?.email,
      );
  }
  const secret: Record<string, unknown> = {};
  if (input.action === "claim") {
    secret.otpCode = input.otpCode;
    delete payload.otpCode;
  }
  if (input.action === "import") {
    secret.apiKey = input.apiKey;
    delete payload.apiKey;
  }
  if ("vmId" in input) {
    const agent = await db.query.vm.findFirst({
      where: and(
        eq(vm.id, input.vmId),
        eq(vm.organizationId, orgId),
        eq(vm.role, "openclaw"),
        ne(vm.status, "deleting"),
      ),
    });
    if (!agent) throw new ORPCError("NOT_FOUND");
    payload.hostname = agentHostname(agent);
    payload.name = agent.name;
  }
  if ("inboxId" in input) {
    const inbox = await db.query.agentmailInbox.findFirst({
      where: and(
        eq(agentmailInbox.organizationId, orgId),
        eq(agentmailInbox.address, input.inboxId),
      ),
    });
    if (!inbox) throw new ORPCError("NOT_FOUND");
  }
  // A partial unique index arbitrates simultaneous submissions from separate tabs.
  await db
    .update(agentmailChange)
    .set({ status: "failed", errorCode: "request_uncertain" })
    .where(
      and(
        eq(agentmailChange.organizationId, orgId),
        eq(agentmailChange.status, "queued"),
        lt(agentmailChange.createdAt, new Date(Date.now() - 180_000)),
      ),
    );
  const id = cuid();
  const rows = await db
    .insert(agentmailChange)
    .values({ id, organizationId: orgId, action: input.action })
    .onConflictDoNothing()
    .returning();
  if (!rows.length)
    throw new ORPCError("CONFLICT", {
      message: "An AgentMail change is in progress.",
    });
  try {
    const command = await queueFirewallCommand({
      organizationId: orgId,
      mitmVmId: box.id,
      action: `agentmail.${input.action}`,
      payload: { ...payload, changeId: id },
      secret: Object.keys(secret).length ? secret : undefined,
      requestedByUserId: actor.userId,
    });
    await db
      .update(agentmailChange)
      .set({ commandId: command.id })
      .where(eq(agentmailChange.id, id));
  } catch {
    await db
      .update(agentmailChange)
      .set({ status: "failed", errorCode: "queue_failed" })
      .where(eq(agentmailChange.id, id));
    throw new ORPCError("INTERNAL_SERVER_ERROR", {
      message: "Couldn’t queue the AgentMail change.",
    });
  }
  return { changeId: id };
}
export async function onAgentMailCommandResult(
  box: typeof vm.$inferSelect,
  row: FirewallCommandRow,
) {
  if (row.organizationId !== box.organizationId) return;
  const result = row.result;
  await syncAgentMailSnapshot(box.organizationId, result?.data);
  const parsed = agentmailSummary.safeParse(result?.data);
  const changeId =
    typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (changeId)
    await db
      .update(agentmailChange)
      .set({
        status: result?.ok && parsed.success ? "applied" : "failed",
        errorCode: result?.ok
          ? null
          : typeof result?.data?.errorCode === "string"
            ? result.data.errorCode
            : "upstream_error",
      })
      .where(
        and(
          eq(agentmailChange.id, changeId),
          eq(agentmailChange.organizationId, box.organizationId),
          inArray(agentmailChange.status, ["queued", "failed"]),
        ),
      );
}
export function agentmailFeatureStamp(
  beat: { features?: string[] },
  now: Date,
) {
  return beat.features?.includes("agentmail") ? { agentmailSeenAt: now } : null;
}
export async function queueAgentMailForget(agent: typeof vm.$inferSelect) {
  const box = await findOrgMitmBox(agent.organizationId);
  if (box?.agentmailSeenAt)
    await queueFirewallCommand({
      organizationId: agent.organizationId,
      mitmVmId: box.id,
      action: "agentmail.forget",
      payload: { vmId: agent.id },
    });
}

export async function syncAgentMailSnapshot(orgId: string, raw: unknown) {
  const parsed = agentmailSummary.safeParse(raw);

  if (parsed.success) {
    const data = parsed.data;
    const had = new Set((await db.select({ vmId: agentmailInbox.vmId }).from(agentmailInbox).where(eq(agentmailInbox.organizationId, orgId))).map((i) => i.vmId));
    await db.transaction(async (tx) => {
      await tx
        .insert(agentmailOrg)
        .values({
          organizationId: orgId,
          agentmailOrgId: data.orgId,
          humanEmail: data.humanEmail,
          authType: data.authType,
          status: data.status,
          limits: data.limits,
        })
        .onConflictDoUpdate({
          target: agentmailOrg.organizationId,
          set: {
            agentmailOrgId: data.orgId,
            humanEmail: data.humanEmail,
            authType: data.authType,
            status: data.status,
            limits: data.limits,
            updatedAt: new Date(),
          },
        });
      const live = await tx
        .select({ id: vm.id })
        .from(vm)
        .where(and(eq(vm.organizationId, orgId), eq(vm.role, "openclaw")));
      const liveIds = new Set(live.map((a) => a.id));
      // Replace a metadata snapshot atomically, including moves and explicit deletion.
      await tx
        .delete(agentmailInbox)
        .where(eq(agentmailInbox.organizationId, orgId));
      if (data.inboxes.length)
        await tx.insert(agentmailInbox).values(
          data.inboxes.map((i) => ({
            id: cuid(),
            organizationId: orgId,
            address: i.inboxId,
            allowedSenders:
              i.allowedSenders ?? (data.humanEmail ? [data.humanEmail] : []),
            vmId: i.vmId && liveIds.has(i.vmId) ? i.vmId : null,
            status: i.vmId && !liveIds.has(i.vmId) ? "unassigned" : i.status,
          })),
        );
    });
    // An agent that just got a mailbox: a template step that waited for one can be made now
    // (docs/features/agent-templates.md). This runs inside the firewall's heartbeat, so it only
    // queues a question for the firewall and never waits for the answer.
    const added = [...new Set(data.inboxes.map((i) => i.vmId).filter((id): id is string => !!id && !had.has(id)))];
    if (added.length)
      await import("@/app/(templates)/lib/template-mailbox.server")
        .then((m) => m.templateMailboxesAdded(orgId, added))
        .catch((error) => console.error("[templates] mailbox step could not be queued", { orgId, error }));
  }
}
