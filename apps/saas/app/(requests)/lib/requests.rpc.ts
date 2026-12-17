import { authedProcedure } from "@/lib/orpc";
import { db, cuid } from "@/lib/db";
import { permissionRequest, securityRule } from "@/lib/db/schema/permissions";
import { vm } from "@/lib/db/schema/vm";
import { user } from "@/lib/db/schema/auth";
import { and, count, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { hasPermission } from "@/lib/permissions";
import {
  approveAlwaysInputSchema,
  createPermissionRequestInputSchema,
  EMAIL_ALWAYS_ALLOW_ID,
  EMAIL_ALWAYS_ALLOW_RULE,
  listPermissionRequestsInputSchema,
  resolvePermissionRequestInputSchema,
  type DetailRow,
  type PermissionRequestListItem,
} from "./requests.schema";
import { runCreatePermissionRequest, runResolvePermissionRequest } from "./permission-request.server";
import { personName } from "@/lib/person-name";
import { currentMcpVia } from "@/lib/mcp/call-context";
import { isAgentAsk } from "@/app/(mcp)/lib/agent-asks";
import { isSkillAsk } from "@/app/(mcp)/lib/skill-asks";
import { isCatalogAsk } from "@/app/(mcp)/lib/catalog-asks";

type Row = typeof permissionRequest.$inferSelect;

/**
 * What a viewer may see of an agent's request. A member sees that an agent asked for new meeting
 * instructions, not the instructions or the input they would set: those are for the owners and
 * admins who decide (docs/features/mcp.md). Everything else is the same for every role.
 */
function proposalFor(proposal: Row["proposal"], viewerRole: string | null | undefined): Row["proposal"] {
  if (!proposal || !isCatalogAsk(proposal) || proposal.tool !== "meetings_save") return proposal ?? null;
  if (viewerRole && hasPermission(viewerRole as Parameters<typeof hasPermission>[0], "manageAgents")) return proposal;
  const { details: _details, input: _input, ...rest } = proposal;
  return { ...rest, input: {} } as unknown as Row["proposal"];
}

export function serializePermissionRequest(
  row: Row,
  vmName: string | null = null,
  actorName: string | null = null,
  /** The viewer's role: what an agent's meetings request says is for owners and admins only. */
  viewerRole?: string | null,
): PermissionRequestListItem {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    detail: (row.detail ?? []) as DetailRow[],
    rule: row.rule,
    externalId: row.externalId,
    status: row.status,
    vmId: row.vmId,
    vmName,
    actorUserId: row.actorUserId,
    actorName,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    proposal: proposalFor(row.proposal, viewerRole),
    appliedAt: row.appliedAt ? row.appliedAt.toISOString() : null,
    applyError: row.applyError ?? null,
  };
}

/**
 * The box a request is shown under: the agent the firewall raised it for when it named one, else
 * the box that raised it. A firewall's ask then reads "lisa", not the firewall's own name.
 */
export const shownVmId = sql<string>`coalesce(case when jsonb_array_length(${permissionRequest.agentVmIds}) = 1 then ${permissionRequest.agentVmIds}->>0 end, ${permissionRequest.vmId})`;

/** Pending and not past its deadline. The expiry sweep marks the rest `expired` later. */
export function pendingWhere(organizationId: string, now = new Date()) {
  return and(
    eq(permissionRequest.organizationId, organizationId),
    eq(permissionRequest.status, "pending"),
    or(isNull(permissionRequest.expiresAt), gt(permissionRequest.expiresAt, now)),
  );
}

const listPermissionRequests = authedProcedure
  .input(listPermissionRequestsInputSchema)
  .handler(async ({ input, context }): Promise<PermissionRequestListItem[]> => {
    const organizationId = context.session.organizationId;

    const where =
      input.status === "pending"
        ? pendingWhere(organizationId)
        : input.status
          ? and(eq(permissionRequest.organizationId, organizationId), eq(permissionRequest.status, input.status))
          : eq(permissionRequest.organizationId, organizationId);

    const rows = await db
      .select({
        pr: permissionRequest,
        vmName: vm.name,
        actorName: user.name,
        actorEmail: user.email,
      })
      .from(permissionRequest)
      .leftJoin(vm, eq(vm.id, shownVmId))
      .leftJoin(user, eq(user.id, permissionRequest.actorUserId))
      .where(where)
      .orderBy(desc(permissionRequest.createdAt));

    return rows.map((r) => serializePermissionRequest(r.pr, r.vmName, personName(r.actorName, r.actorEmail), context.session.memberRole));
  });

/** How many pending requests the Overview's "Waiting for you" card reads: the one it shows and the next two. */
export const PENDING_SUMMARY_SIZE = 3;

/**
 * The newest pending requests and how many there are, for the Overview's "Waiting for you" card.
 * Capped, unlike `listPermissionRequests`: the card shows one, and it is read again each time a
 * request is created or answered anywhere in the organization.
 */
export async function loadPendingSummary(organizationId: string, viewerRole?: string | null): Promise<{ items: PermissionRequestListItem[]; count: number }> {
  const [rows, total] = await Promise.all([
    db
      .select({ pr: permissionRequest, vmName: vm.name, actorName: user.name, actorEmail: user.email })
      .from(permissionRequest)
      .leftJoin(vm, eq(vm.id, shownVmId))
      .leftJoin(user, eq(user.id, permissionRequest.actorUserId))
      .where(pendingWhere(organizationId))
      .orderBy(desc(permissionRequest.createdAt))
      .limit(PENDING_SUMMARY_SIZE),
    db.select({ value: count() }).from(permissionRequest).where(pendingWhere(organizationId)),
  ]);
  return {
    items: rows.map((r) => serializePermissionRequest(r.pr, r.vmName, personName(r.actorName, r.actorEmail), viewerRole)),
    count: total[0]?.value ?? 0,
  };
}

const pendingSummary = authedProcedure.handler(({ context }) => loadPendingSummary(context.session.organizationId, context.session.memberRole));

const createPermissionRequest = authedProcedure
  .input(createPermissionRequestInputSchema)
  .handler(async ({ input, context }): Promise<PermissionRequestListItem> => {
    const { row } = await runCreatePermissionRequest(
      context.session.organizationId,
      { ...input, source: "console" },
      { actorUserId: context.session.userId },
    );
    return serializePermissionRequest(row, null, null, context.session.memberRole);
  });

function requireResolve(memberRole: string) {
  if (!hasPermission(memberRole as Parameters<typeof hasPermission>[0], "resolvePermissionRequest")) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }
}

const resolvePermissionRequest = authedProcedure
  .input(resolvePermissionRequestInputSchema)
  .handler(async ({ input, context }): Promise<PermissionRequestListItem> => {
    requireResolve(context.session.memberRole);
    // An ask that cannot be carried out right now stays waiting, with the reason, instead of failing.
    if (input.decision === "approved") {
      const [waiting] = await db.select().from(permissionRequest).where(and(eq(permissionRequest.id, input.id), eq(permissionRequest.organizationId, context.session.organizationId), eq(permissionRequest.status, "pending"))).limit(1);
      // New agents, a template for a running one, or a skill or shared notes installed or removed,
      // because an agent asked: a person approves that, looking at the card. A connected app may
      // deny it, not approve it, or an app and an agent together would create agents or install
      // on them with nobody in between. The rule is the same for all of these asks: it stops a
      // call that comes in over the MCP server, and nothing else.
      if (waiting?.kind === "settings_change" && (isAgentAsk(waiting.proposal) || isSkillAsk(waiting.proposal) || isCatalogAsk(waiting.proposal)) && currentMcpVia())
        throw new ORPCError("FORBIDDEN", { message: "An agent asked for this, so a person approves it: on Permission requests in the ControlClaw console. You can deny it here." });
      // A console tool an agent asked for: only someone who may make that change in the console approves it.
      if (waiting?.kind === "settings_change" && isCatalogAsk(waiting.proposal)) {
        const { catalog } = await import("@/lib/tools/catalog");
        const tool = catalog.find((t) => t.name === (waiting.proposal as { tool?: string }).tool);
        if (!tool || !hasPermission(context.session.memberRole as Parameters<typeof hasPermission>[0], tool.permission))
          throw new ORPCError("FORBIDDEN", { message: "You can’t make this change in the console, so you can’t approve it. Ask an owner." });
      }
      if (waiting?.kind === "settings_change" && isAgentAsk(waiting.proposal)) {
        const { approvalHeldBack } = await import("@/lib/mcp/agent-asks.server");
        const why = await approvalHeldBack(waiting);
        if (why) throw new ORPCError("CONFLICT", { message: why });
      }
    }
    // "Always allow" on an email recipient: the person listed them with the code, so the approval
    // does not end after 30 minutes. Only someone who may change the email rules says so.
    let rule: { id: string; name: string } | null = null;
    if (input.alwaysAllow && input.decision === "approved") {
      if (!hasPermission(context.session.memberRole as Parameters<typeof hasPermission>[0], "manageSecurityRules"))
        throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
      const [waiting] = await db.select({ kind: permissionRequest.kind }).from(permissionRequest).where(and(eq(permissionRequest.id, input.id), eq(permissionRequest.organizationId, context.session.organizationId))).limit(1);
      if (waiting?.kind !== "email_recipient") throw new ORPCError("BAD_REQUEST", { message: "Only an email recipient is allowed this way." });
      rule = { id: EMAIL_ALWAYS_ALLOW_ID, name: EMAIL_ALWAYS_ALLOW_RULE };
    }
    const updated = await runResolvePermissionRequest(
      context.session.organizationId,
      { id: input.id },
      input.decision,
      { resolvedBy: "user", actorUserId: context.session.userId, rule },
    );
    if (!updated) {
      throw new ORPCError("NOT_FOUND", {
        message: "Permission request not found or already resolved",
      });
    }
    // An agent's settings change is applied the moment a person approves it, through the console's
    // own procedure and with this person's session: their role check, their name on the decision.
    // An ask about agents or templates: the function behind the console's own button, as this person.
    if (updated.kind === "settings_change" && input.decision === "approved" && isSkillAsk(updated.proposal)) {
      const { applySkillAsk } = await import("@/lib/mcp/skill-asks.server");
      return serializePermissionRequest(await applySkillAsk(updated, { userId: context.session.userId, memberRole: context.session.memberRole }), null, null, context.session.memberRole);
    }
    if (updated.kind === "settings_change" && input.decision === "approved" && isAgentAsk(updated.proposal)) {
      const { applyAgentAsk } = await import("@/lib/mcp/agent-asks.server");
      return serializePermissionRequest(await applyAgentAsk(updated, { userId: context.session.userId, memberRole: context.session.memberRole, ...(input.timeZone ? { timeZone: input.timeZone } : {}) }), null, null, context.session.memberRole);
    }
    if (updated.kind === "settings_change" && input.decision === "approved") {
      const [{ createRouterClient }, { router }, { applySettingsChange }, { applyCatalogAsk }] = await Promise.all([
        import("@orpc/server"),
        import("@/lib/orpc.router"),
        import("@/lib/mcp/agent-requests.server"),
        import("@/lib/mcp/agent-catalog.server"),
      ]);
      const client = createRouterClient(router, { context: { headers: context.headers, principal: context.principal } });
      // A console tool an agent asked for (docs/plans/mcp-parity.md): the same tool, as this person.
      const apply = isCatalogAsk(updated.proposal) ? applyCatalogAsk : applySettingsChange;
      const applied = await apply(updated, {
        userId: context.session.userId,
        memberRole: context.session.memberRole,
        client,
      });
      return serializePermissionRequest(applied, null, null, context.session.memberRole);
    }
    return serializePermissionRequest(updated, null, null, context.session.memberRole);
  });

/**
 * "Always allow": approve this request and add an allow rule that matches its kind, its exact
 * title and its agent, so the next identical ask is decided without a person. The rule lives on
 * the Security page like any other and can be edited or deleted there.
 */
/** The request "Always allow" is for, checked: waiting, and a kind a standing rule may answer. */
async function alwaysAllowable(context: { session: { organizationId: string; memberRole: string } }, id: string) {
  const organizationId = context.session.organizationId;
  const role = context.session.memberRole as Parameters<typeof hasPermission>[0];
  if (!hasPermission(role, "resolvePermissionRequest") || !hasPermission(role, "manageSecurityRules")) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }

  const pending = await db.query.permissionRequest.findFirst({
    where: and(eq(permissionRequest.id, id), eq(permissionRequest.organizationId, organizationId)),
  });
  if (!pending || pending.status !== "pending") {
    throw new ORPCError("NOT_FOUND", {
      message: "Permission request not found or already resolved",
    });
  }
  // An agent's settings change is never made a standing rule (docs/plans/controlplane-mcp.md §6.3).
  // Nor is something asked in a meeting: the next one is other people's words.
  if (pending.kind === "settings_change" || pending.kind === "meeting_request") {
    throw new ORPCError("BAD_REQUEST", { message: "Approve this request once instead." });
  }

  // Allowing a recipient for good widens the firewall's email rules, which needs a confirmation
  // code (docs/plans/email-rules.md §3). A console rule that approved every later ask would not.
  // Allowing an app call for good is an Apps rule, kept on the firewall: a looser one needs its code.
  if (pending.kind === "app_call") {
    throw new ORPCError("BAD_REQUEST", { message: "To always allow this, change the rule under Integrations in Security rules." });
  }
  if (pending.kind === "email_recipient") {
    throw new ORPCError("BAD_REQUEST", {
      message: "To always allow this recipient, add them under Email in Security rules.",
    });
  }
  const agent = pending.vmId
    ? await db.query.vm.findFirst({ where: eq(vm.id, pending.vmId), columns: { name: true } })
    : null;
  const title = pending.title.slice(0, 200);
  const name =
    `Allow ${title.length > 60 ? `${title.slice(0, 59)}…` : title}${agent ? ` on ${agent.name}` : ""}`.slice(0, 120);
  return { pending, title, name };
}

/**
 * "Always allow" where the firewall keeps the Auto approve rules: the rule (this kind, this exact
 * title, this agent) is proposed to the firewall first. It lets more through, so the firewall sends
 * its code; the card asks for it and approves the request once the rule is in (EmailAlwaysAllow
 * works the same way).
 */
const alwaysAllowRule = authedProcedure
  .input(approveAlwaysInputSchema)
  .handler(async ({ input, context }): Promise<{ changeId: string }> => {
    const { pending, title, name } = await alwaysAllowable(context, input.id);
    const { firewallKeepsAutoApprove } = await import("@/app/(mitm)/lib/auto-approve.server");
    if (!(await firewallKeepsAutoApprove(context.session.organizationId))) throw new ORPCError("BAD_REQUEST", { message: "Your firewall doesn’t keep the Auto approve rules yet." });
    const [{ proposeAutoApproveChangeOf }, { itemToAutoRule, newAutoRuleId }] = await Promise.all([
      import("@/app/(security)/lib/auto-approve-rules.server"),
      import("@controlclaw/console-ui/lib/auto-approve-schema"),
    ]);
    // Exact match on the whole title: "ls" allowed once must not cover "ls; rm -rf ~". First in the
    // list, as the rule the console wrote came before the organization's own (priority 50).
    const rule = itemToAutoRule(newAutoRuleId(), {
      name,
      description: "Added from the Requests queue by “Always allow”.",
      kinds: [pending.kind],
      titleLike: title,
      titleMatch: "exact",
      vmId: pending.vmId,
      effect: "allow",
    });
    return proposeAutoApproveChangeOf(context.session.organizationId, { op: "put", rule, at: 0 }, context.session.userId);
  });

/**
 * "Always allow": approve this request and add an allow rule that matches its kind, its exact
 * title and its agent, so the next identical ask is decided without a person. The rule lives on
 * the Security page like any other and can be edited or deleted there. For a firewall that keeps
 * the rules, see `alwaysAllowRule`.
 */
const approveAlways = authedProcedure
  .input(approveAlwaysInputSchema)
  .handler(async ({ input, context }): Promise<PermissionRequestListItem> => {
    const organizationId = context.session.organizationId;
    const { pending, title, name } = await alwaysAllowable(context, input.id);
    const { firewallKeepsAutoApprove } = await import("@/app/(mitm)/lib/auto-approve.server");
    if (await firewallKeepsAutoApprove(organizationId)) throw new ORPCError("BAD_REQUEST", { message: "Your firewall keeps the Auto approve rules: Always allow needs its code. Reload the page." });
    const ruleId = cuid();

    // Approve first: if someone else settled the request meanwhile, no rule must be left behind.
    const updated = await runResolvePermissionRequest(organizationId, { id: pending.id }, "approved", {
      resolvedBy: "user",
      actorUserId: context.session.userId,
      rule: { id: ruleId, name },
    });
    if (!updated) throw new ORPCError("NOT_FOUND", { message: "Permission request already resolved" });

    // The console's own table: the copy of a firewall's list no longer follows it.
    await (await import("@/app/(mitm)/lib/auto-approve.server")).markAutoApproveCopyStale(organizationId);
    // Exact match on the whole title: "ls" allowed once must not cover "ls; rm -rf ~".
    await db.insert(securityRule).values({
      id: ruleId,
      organizationId,
      name,
      description: `Added from the Requests queue by “Always allow”.`,
      enabled: true,
      locked: false,
      priority: 50,
      kinds: [pending.kind],
      titleLike: title,
      titleMatch: "exact",
      vmId: pending.vmId,
      effect: "allow",
    });
    return serializePermissionRequest(updated, null, null, context.session.memberRole);
  });

/** What an ask about agents or templates would do, from the console's own data: for its card. */
const agentAsk = authedProcedure.input(approveAlwaysInputSchema).handler(async ({ input, context }) => {
  const { agentAskDetails } = await import("@/lib/mcp/agent-asks.server");
  return agentAskDetails(context.session.organizationId, context.session.memberRole, input.id);
});

/** The same for an ask about a skill or shared notes. */
const skillAsk = authedProcedure.input(approveAlwaysInputSchema).handler(async ({ input, context }) => {
  const { skillAskDetails } = await import("@/lib/mcp/skill-asks.server");
  return skillAskDetails(context.session.organizationId, context.session.memberRole, input.id);
});

export const requestsRouter = {
  agentAsk,
  skillAsk,
  listPermissionRequests,
  pendingSummary,
  createPermissionRequest,
  resolvePermissionRequest,
  approveAlways,
  alwaysAllowRule,
};
