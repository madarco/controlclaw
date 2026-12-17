import { z } from "zod";
import { serviceName } from "@/app/(integrations)/lib/connector-catalog";
import { EMAIL_GRANT_SECONDS } from "@controlclaw/console-ui/lib/agent/email-rules-schema";
import { AI_CATEGORIES, AI_CATEGORY_LABEL } from "@/app/(activity)/lib/activity-ingest.schema";
import { db } from "@/lib/db";
import { emit } from "@/lib/events";
import { permissionRequest, securityRule } from "@/lib/db/schema/permissions";
import { vm } from "@/lib/db/schema/vm";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { authenticateVm } from "@/app/(vm)/lib/vm-auth";
import { pendingWhere } from "@/app/(requests)/lib/requests.rpc";
import {
  runCreatePermissionRequest,
  runResolvePermissionRequest,
} from "@/app/(requests)/lib/permission-request.server";
import { detailRowSchema, EMAIL_ALWAYS_ALLOW_ID, EMAIL_ALWAYS_ALLOW_RULE, EMAIL_MAILBOX_KEY, EMAIL_RECIPIENT_KEY } from "@/app/(requests)/lib/requests.schema";
import { isMcpService } from "@controlclaw/console-ui/lib/agent/apps-rules-schema";
import { permissionTitle } from "@controlclaw/console-ui/lib/auto-approve";
import { agentBehindFirewall } from "@/app/(mitm)/lib/auto-approve.server";

/**
 * Permission bridge for boxes. Two callers, told apart by the box's role:
 *
 * - the org proxy (mitm box) raises `access` requests for outbound calls the egress rules
 *   want a human for (docs/mitm/plans/part7-permission-flow.md); it polls GET and writes the grant.
 * - an OpenClaw box raises `exec` / `plugin` / `system` requests for OpenClaw's own approvals
 *   (docs/plans/permission-requests-and-observability.md §5); it polls GET and resolves the
 *   approval on the gateway. When OpenClaw settles one by itself (answered in its UI, expired,
 *   turn cancelled) the box posts a `resolution` so the queue clears.
 *
 * A box may only raise the kinds its role owns, so a compromised OpenClaw box cannot fake
 * network permissions. The box's own id for the request is stored as `externalId`, which makes
 * retries idempotent.
 *
 * The firewall also carries OpenClaw's approvals for the agents behind it: their vm-agent sends them
 * to the firewall, whose Auto approve rules answer Allow and Block there and pass Ask on
 * (docs/features/requests.md). Such a raise names the agent (`agent_vm_id`) and carries the rules'
 * verdict (`decided` or `checked`); the row is the agent's, so its card and its reads are as if the
 * agent had raised it. Only for an agent behind this firewall (`agentBehindFirewall`). Settling is
 * never the firewall's to do for an agent: a settle the agent makes through the firewall arrives with
 * the agent's own token, as the agent.
 */

async function auth(request: Request) {
  try {
    const { vm } = await authenticateVm(request);
    return { organizationId: vm.organizationId, vmId: vm.id, role: vm.role };
  } catch {
    return null;
  }
}


/**
 * Which box-raised requests this box may read: its own, and for an agent also the asks the org's
 * firewall raised for it. The firewall's requests are per scope and name the agents that asked;
 * one that names none comes from an older firewall and stays readable by the org's agents.
 */
async function readableWhere(ctx: { organizationId: string; vmId: string; role: string }) {
  const own = eq(permissionRequest.vmId, ctx.vmId);
  if (ctx.role !== "openclaw") return own;
  const mitmBox = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, ctx.organizationId), eq(vm.role, "mitm")),
    columns: { id: true },
  });
  if (!mitmBox) return own;
  return or(
    own,
    and(
      eq(permissionRequest.vmId, mitmBox.id),
      or(sql`${permissionRequest.agentVmIds} = '[]'::jsonb`, sql`${permissionRequest.agentVmIds} @> jsonb_build_array(${ctx.vmId}::text)`),
    ),
  );
}

const KINDS_BY_ROLE: Record<string, readonly string[]> = {
  // `email_recipient`: an agent wants to email somebody new (docs/plans/email-rules.md §2.2).
  // `app_call`: an Apps rule wants a person before an agent's app call (docs/plans/connector-inspection.md §4).
  mitm: ["access", "email_recipient", "app_call"],
  // `meeting_request`: asked of the agent in a meeting, waiting for the owner (docs/plans/meetpost.md).
  openclaw: ["exec", "plugin", "system", "meeting_request"],
};

/** OpenClaw's approvals a firewall carries for an agent behind it, with its rules' verdict. */
const CARRIED_KINDS: readonly string[] = ["exec", "plugin", "system"];
/** The requests a firewall's Auto approve rules give a verdict on: what it carries, and its own asks. */
const VERDICT_KINDS: readonly string[] = [...CARRIED_KINDS, ...KINDS_BY_ROLE.mitm!];

async function ruleNameInCopy(organizationId: string, ruleId: string): Promise<string | null> {
  const row = await db.query.securityRule.findFirst({ where: and(eq(securityRule.organizationId, organizationId), eq(securityRule.id, ruleId)), columns: { name: true } });
  return row?.name ?? null;
}

const ruleRef = { rule_id: z.string().min(1).max(200).nullable().default(null), rule_name: z.string().max(200).nullable().default(null) };

const raiseSchema = z.object({
  permission_id: z.string().min(1).max(128),
  kind: z.enum(["access", "email_recipient", "app_call", "exec", "plugin", "system", "meeting_request"]).default("access"),
  title: z.string().max(2048).optional(),
  detail: z.array(detailRowSchema).max(20).optional(),
  expires_at: z.coerce.date().nullish(),
  // egress fields (mitm-agent): `scope` is "METHOD host/path", as long as the path
  scope: z.string().max(4096).optional(),
  summary: z.string().max(4096).optional(),
  host: z.string().max(253).optional(),
  method: z.string().max(16).optional(),
  path: z.string().max(2048).optional(),
  /** The inline AI review's category when it, not a rule, asked (egress only). */
  ai_reason: z.enum(AI_CATEGORIES).optional().catch(undefined),
  /** Egress and email asks: the agent the firewall raised it for (one id may be raised for several). */
  agent_vm_id: z.string().max(100).optional(),
  /** `email_recipient`: who, and from which mailbox, as the firewall's email rules name them. */
  recipient: z.string().max(254).optional(),
  mailbox: z.string().regex(/^(agentmail|gmail):\S+$/).max(300).optional().catch(undefined),
  /** `app_call`: which app, action (or `METHOD /path`), its kind, connection and rule. Never the call's input. */
  /** From a firewall: its Auto approve rules answered (Allow or Block) or passed it on to a person (Ask). */
  decided: z.object({ effect: z.enum(["allow", "block"]), ...ruleRef }).optional(),
  checked: z.object(ruleRef).optional(),
  app: z
    .object({
      // An app's id, or an MCP server as mcp:<host> (a host is up to 253 characters, and a port).
      service: z.string().max(270),
      action: z.string().max(400),
      operation: z.enum(["read", "write", "destructive"]).nullish().catch(null),
      connection: z.string().max(200).nullish(),
      rule: z.string().max(200).nullish(),
    })
    .optional(),
});

const OPERATION_WORDS = { read: "Reads", write: "Changes something", destructive: "Deletes something" } as const;

const resolutionSchema = z.object({
  permission_id: z.string().min(1).max(128),
  resolution: z.enum(["approved", "denied", "expired", "revoked"]),
  resolved_by: z.string().max(32).optional(),
  /** Refused: a firewall settles only its own requests (an agent settles its own with its own token). */
  agent_vm_id: z.string().max(100).optional(),
  /** Set by the firewall's gate on a settle it carries: OpenClaw's own approvals only. */
  via_gate: z.literal(true).optional(),
});

type Ctx = { organizationId: string; vmId: string; role: string };

/**
 * The box a firewall acts for: the agent it names, when that agent is behind it, else null (403).
 * Any other box acts for itself, and `agent_vm_id` does not change that.
 */
async function actingFor(ctx: Ctx, agentVmId: string | null | undefined): Promise<Ctx | null> {
  if (ctx.role !== "mitm" || !agentVmId) return ctx;
  const firewall = await db.query.vm.findFirst({ where: eq(vm.id, ctx.vmId), columns: { id: true, organizationId: true, hetznerNetworkId: true, provider: true } });
  const agent = firewall ? await agentBehindFirewall(firewall, agentVmId) : null;
  return agent ? { organizationId: ctx.organizationId, vmId: agent.id, role: "openclaw" } : null;
}


// GET ?permission_id=... -> { status, expiresAt, kind, validUntil }   (single lookup)
// GET (no param)          -> { pending: [...] }     (pull API: this box's own pending requests)
export async function GET(request: Request) {
  const ctx = await auth(request);
  if (!ctx) return Response.json({ error: "Unauthorized" }, { status: 401 });

  const params = new URL(request.url).searchParams;
  const permissionId = params.get("permission_id");
  // A firewall reading the answer to an approval it carried for an agent behind it.
  const forAgent = params.get("agent_vm_id");
  if (permissionId && forAgent) {
    const agentCtx = await actingFor(ctx, forAgent);
    if (!agentCtx) return Response.json({ error: "not an agent behind this firewall" }, { status: 403 });
    return lookup(agentCtx, permissionId);
  }

  if (!permissionId) {
    // Pull API: box-raised requests only (console-created rows have no externalId and never
    // appear). A box sees its own; an OpenClaw box also sees the egress asks the org proxy
    // raised on its behalf, which is what `cc-perm --pending` checks when a tool fails opaquely.
    const rows = await db.query.permissionRequest.findMany({
      // An agent's own settings change is a person's decision in the console, never the box's.
      where: and(pendingWhere(ctx.organizationId), await readableWhere(ctx), ne(permissionRequest.kind, "settings_change")),
      columns: { externalId: true, title: true, createdAt: true },
      orderBy: (t, { desc }) => [desc(t.createdAt)],
      limit: 50,
    });
    return Response.json({
      pending: rows
        .filter((r) => r.externalId)
        .map((r) => ({
          permission_id: r.externalId,
          summary: r.title,
          created_at: r.createdAt,
        })),
    });
  }

  return lookup(ctx, permissionId);
}

/** One request's status, when this box may read it: another agent's answer is not this agent's to see. */
async function lookup(ctx: Ctx, permissionId: string) {
  const row = await db.query.permissionRequest.findFirst({
    where: and(
      eq(permissionRequest.organizationId, ctx.organizationId),
      eq(permissionRequest.externalId, permissionId),
      await readableWhere(ctx),
    ),
    columns: { status: true, expiresAt: true, kind: true, updatedAt: true, rule: true, ruleId: true, resolvedBy: true },
  });
  // "Always allow" on an email recipient is a person's: a row an Auto approve rule answered has its
  // rule's id, and a rule named like the marker is still a rule.
  // Set only by a person's Always allow on the email rules (`requests.rpc.ts`), name and id together.
  const always = row?.rule === EMAIL_ALWAYS_ALLOW_RULE && row.ruleId === EMAIL_ALWAYS_ALLOW_ID;
  return Response.json({
    // An approval the box itself settled (answered in OpenClaw) is not handed back to the box as an
    // approval to carry out: whatever is on the box could have sent it.
    status: row?.status === "approved" && row.resolvedBy === "openclaw" ? "approved_on_box" : (row?.status ?? "unknown"),
    expiresAt: row?.expiresAt ?? null,
    kind: row?.kind ?? null,
    // "Always allow" listed the recipient: no end, until someone removes them (then: revoked).
    alwaysAllowed: row?.status === "approved" && row.kind === "email_recipient" && always,
    // Approve once: the recipient may be emailed for 30 minutes from the approval, then is asked again.
    validUntil: row?.status === "approved" && row.kind === "email_recipient" && !always ? new Date(row.updatedAt.getTime() + EMAIL_GRANT_SECONDS * 1000) : null,
  });
}

// POST { permission_id, kind, title, detail, expires_at } -> { ok, status }   (raise; idempotent)
// POST { permission_id, resolution }                      -> { ok, status }   (settled on the box)
export async function POST(request: Request) {
  const ctx = await auth(request);
  if (!ctx) return Response.json({ error: "Unauthorized" }, { status: 401 });

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (json && typeof json === "object" && "resolution" in json) {
    const parsed = resolutionSchema.safeParse(json);
    if (!parsed.success) return Response.json({ error: "Invalid body" }, { status: 400 });
    // Never for another box: a firewall that could settle an agent's rows would let anything at the
    // agent's address approve that agent's asks.
    if (parsed.data.agent_vm_id) return Response.json({ error: "a box settles only its own requests" }, { status: 403 });
    const settler = ctx;
    const row = await db.query.permissionRequest.findFirst({
      where: and(
        eq(permissionRequest.organizationId, ctx.organizationId),
        eq(permissionRequest.externalId, parsed.data.permission_id),
      ),
      columns: { id: true, status: true, vmId: true, kind: true, title: true },
    });
    if (!row) return Response.json({ status: "unknown" }, { status: 404 });
    // The agent asked for it over the agent MCP; only a person in the console settles it.
    if (row.kind === "settings_change") return Response.json({ error: "settled in the console only" }, { status: 403 });
    // A box may only settle what it raised.
    if (row.vmId !== settler.vmId) return Response.json({ error: "not this box's request" }, { status: 403 });
    // Through the firewall's gate an agent settles only OpenClaw's own approvals, never a meeting ask.
    if (parsed.data.via_gate && !CARRIED_KINDS.includes(row.kind))
      return Response.json({ error: "through the gate an agent settles only its own approvals" }, { status: 403 });
    // The firewall takes back an email approval when that person is removed from the email rules.
    if (parsed.data.resolution === "revoked") {
      if (row.kind !== "email_recipient") return Response.json({ error: "only email approvals are revoked" }, { status: 403 });
      if (row.status !== "approved") return Response.json({ ok: true, status: row.status });
      const [done] = await db
        .update(permissionRequest)
        .set({ status: "revoked" })
        .where(and(eq(permissionRequest.id, row.id), eq(permissionRequest.status, "approved")))
        .returning({ id: permissionRequest.id });
      if (done) {
        await emit({
          type: "permission.revoked",
          organizationId: ctx.organizationId,
          payload: { id: row.id, kind: row.kind, title: row.title, vmId: row.vmId, auto: true, resolvedBy: "firewall" },
        });
      }
      return Response.json({ ok: true, status: "revoked" });
    }
    if (row.status !== "pending") return Response.json({ ok: true, status: row.status });
    const updated = await runResolvePermissionRequest(ctx.organizationId, { id: row.id }, parsed.data.resolution, {
      resolvedBy: "openclaw",
    });
    return Response.json({ ok: true, status: updated?.status ?? row.status });
  }

  const parsed = raiseSchema.safeParse(json);
  if (!parsed.success) {
    return Response.json({ error: "Invalid body", issues: parsed.error.issues.slice(0, 5) }, { status: 400 });
  }
  const body = parsed.data;
  // OpenClaw's approval for an agent behind this firewall, with its rules' verdict: raised as that agent's.
  const carried = ctx.role === "mitm" && CARRIED_KINDS.includes(body.kind);
  const allowed = KINDS_BY_ROLE[ctx.role] ?? [];
  if (!allowed.includes(body.kind) && !carried) {
    return Response.json({ error: `a ${ctx.role} box may not raise ${body.kind} requests` }, { status: 403 });
  }
  // Only the firewall's rules give a verdict: an agent box saying it has one is refused, and one
  // request has one verdict.
  if ((body.decided || body.checked) && ctx.role !== "mitm") return Response.json({ error: "only a firewall gives a verdict" }, { status: 403 });
  if (body.decided && body.checked) return Response.json({ error: "Invalid body" }, { status: 400 });
  // Only on what a firewall carries or raises itself; an Allow or a Block always names its rule.
  if ((body.decided || body.checked) && !VERDICT_KINDS.includes(body.kind)) return Response.json({ error: `no verdict on ${body.kind} requests` }, { status: 403 });
  if (body.decided && !body.decided.rule_id) return Response.json({ error: "an answered request names its rule" }, { status: 400 });
  const said = body.decided ? { effect: body.decided.effect, ruleId: body.decided.rule_id } : body.checked ? { effect: "ask" as const, ruleId: body.checked.rule_id } : null;
  // The rule's name is the console's copy's, never the firewall's word: an id the copy does not
  // have yet keeps its id for the counts, and no name.
  const verdict = ctx.role !== "mitm" || !said ? null : { ...said, ruleName: said.ruleId ? await ruleNameInCopy(ctx.organizationId, said.ruleId) : null };
  let raiser: Ctx = ctx;
  if (carried) {
    if (!verdict || !body.agent_vm_id) return Response.json({ error: "a firewall raises these only for an agent, with its rules' verdict" }, { status: 403 });
    const agentCtx = await actingFor(ctx, body.agent_vm_id);
    if (!agentCtx) return Response.json({ error: "not an agent behind this firewall" }, { status: 403 });
    raiser = agentCtx;
  }

  const isEgress = body.kind === "access" || body.kind === "email_recipient" || body.kind === "app_call";
  // An app call names the app as people know it, from the catalog, not the firewall's service id.
  // An MCP server (`mcp:<host>`) is named by its host, and what it runs is a tool.
  const mcpHost = body.kind === "app_call" && body.app && isMcpService(body.app.service) ? body.app.service.slice(4) : null;
  // The firewall builds the same title to match its rules against (`auto_approve::request_title`).
  const title = permissionTitle(body, serviceName);
  if (!title) return Response.json({ error: "title required" }, { status: 400 });
  // An email recipient names who and from which mailbox, which is what "Always allow" lists.
  const detail: Array<[string, string]> = body.kind === "email_recipient" && body.recipient && body.mailbox
    ? [
        [EMAIL_RECIPIENT_KEY, body.recipient.trim().toLowerCase()],
        [EMAIL_MAILBOX_KEY, body.mailbox.toLowerCase()],
      ]
    : body.kind === "app_call" && body.app
    ? [
        ...(mcpHost
          ? ([
              ["MCP server", mcpHost],
              ["Tool", body.app.action],
              ["What it does", body.app.operation ? OPERATION_WORDS[body.app.operation] : "Not said, so it counts as deleting something"],
            ] as Array<[string, string]>)
          : ([
              ["App", serviceName(body.app.service)],
              ["Action", body.app.action],
              ...(body.app.operation ? ([["What it does", OPERATION_WORDS[body.app.operation]]] as Array<[string, string]>) : []),
            ] as Array<[string, string]>)),
        ...(body.app.connection ? ([["Connection", body.app.connection]] as Array<[string, string]>) : []),
        ...(body.app.rule ? ([["Rule", body.app.rule]] as Array<[string, string]>) : []),
        ["Input", "Stays on your firewall. Approving lets this one call run once, with the input it was asked with."],
      ]
    : isEgress
    ? [
        ["host", body.host ?? ""],
        ["method", body.method ?? ""],
        ["path", body.path ?? ""],
        ...(body.ai_reason ? ([["AI review", AI_CATEGORY_LABEL[body.ai_reason]]] as Array<[string, string]>) : []),
      ]
    : (body.detail ?? []);

  // The agent this ask is for, when it is one of this org's.
  const agent =
    isEgress && body.agent_vm_id
      ? await db.query.vm.findFirst({
          where: and(eq(vm.id, body.agent_vm_id), eq(vm.organizationId, ctx.organizationId), eq(vm.role, "openclaw")),
          columns: { id: true },
        })
      : undefined;
  const { row, deduped } = await runCreatePermissionRequest(ctx.organizationId, {
    vmId: raiser.vmId,
    // Only a tool call is matched by the agent. Website and email asks keep matching the firewall,
    // as the rules "Always allow" made for them do; widening them to the agent would let a rule
    // written for an agent's shell commands approve its new email recipients.
    agentVmId: body.kind === "app_call" ? (agent?.id ?? null) : null,
    kind: body.kind,
    title,
    detail,
    externalId: body.permission_id,
    expiresAt: body.expires_at ?? null,
    source: isEgress ? "egress" : "openclaw",
    ...(isEgress && body.ai_reason ? { raisedBy: "ai" as const } : {}),
    verdict,
  });
  // Added once, on the first ask or a later one.
  if (agent) {
    await db
      .update(permissionRequest)
      // Not a change to the request: its `updatedAt` (an approval's start) stays.
      .set({ agentVmIds: sql`${permissionRequest.agentVmIds} || jsonb_build_array(${agent.id}::text)`, updatedAt: sql`${permissionRequest.updatedAt}` })
      .where(and(eq(permissionRequest.id, row.id), sql`not (${permissionRequest.agentVmIds} @> jsonb_build_array(${agent.id}::text))`));
  }
  return Response.json({
    ok: true,
    status: row.status,
    ...(deduped ? { deduped: true } : {}),
  });
}
