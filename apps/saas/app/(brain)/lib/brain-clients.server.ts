import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { agentActivity } from "@/lib/db/schema/activity";
import { brain, brainChange, brainClient, type BrainScope } from "@/lib/db/schema/brain";
import { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname, agentPagesOrigin } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { callVmAgent } from "@/app/(vm)/lib/vm-command";
import { FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { OPEN_STATUSES, openBrainChange, type Actor } from "./brain-connections.server";
import { BRAIN_CLIENTS_FEATURE, type BrainClientView } from "./brain.schema";

/**
 * Outside AI apps on the brain's own MCP address (T-219, docs/features/brain.md "Outside AI apps"),
 * control-plane side.
 *
 * An app (Claude, ChatGPT, Cursor, Claude Code, Codex) signs in on the brain; the brain sends the
 * browser here with the sign-in's id. Any member may ask for it, as Read only or Read and write,
 * with an optional end date; an owner or admin types the firewall's code. The firewall asks the
 * brain itself for the app's name, so what the code message says is not this console's word.
 *
 * Narrowing (Read only, an earlier end date) and removing need no code. Nothing here holds a token:
 * the brain keeps the app's and its own.
 */

type ClientRow = typeof brainClient.$inferSelect;
type ChangeRow = typeof brainChange.$inferSelect;

const canManage = (actor: Actor) => hasPermission(actor.memberRole as MemberRole, "manageAgents");

function requireManage(actor: Actor): void {
  if (!canManage(actor)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change an app’s access to the brain." });
}

async function requireBrain(organizationId: string) {
  const row = await db.query.brain.findFirst({ where: eq(brain.organizationId, organizationId) });
  const box = row?.vmId
    ? await db.query.vm.findFirst({ where: and(eq(vm.id, row.vmId), eq(vm.organizationId, organizationId), eq(vm.role, "gbrain")) })
    : null;
  if (!row || !box) throw new ORPCError("NOT_FOUND", { message: "This organization has no brain." });
  return { row, box };
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running" || !box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t reachable right now. It is what approves apps for the brain, so it has to be up." });
  }
  return box;
}

type BoxRow = typeof vm.$inferSelect;
/** A waiting sign-in as the brain has it: the app's registered name and the site it returns to. */
export type SignIn = { name: string; site: string; approved?: boolean };
export type ReadSignIn = (box: BoxRow, req: string) => Promise<SignIn | null>;

/**
 * Ask the brain itself what a sign-in is. The link the browser brought carries a name and a site
 * too, but anyone can write a link: what the page shows and what is recorded come from here.
 */
export const readSignIn: ReadSignIn = async (box, req) => {
  try {
    const res = (await callVmAgent(box, `/clients/request?req=${encodeURIComponent(req)}`, "GET", 10_000)) as { request?: { name?: unknown; site?: unknown } };
    const name = typeof res.request?.name === "string" ? res.request.name.slice(0, 60) : null;
    if (!name) return null;
    return { name, site: typeof res.request?.site === "string" ? res.request.site.slice(0, 120) : "", approved: (res.request as { approved?: unknown }).approved === true };
  } catch {
    return null;
  }
};

/** The brain's public MCP address. */
export function brainMcpUrl(box: { name: string; domainSuffix: string; transportName?: string | null }): string {
  return `${agentPagesOrigin(box)}/mcp`;
}

/** Start a change for one app, under the brain's lock: one open change per brain, as for agents. */
async function startChange(input: {
  organizationId: string;
  brainId: string;
  brainVmId: string;
  firewallId: string;
  client: Pick<ClientRow, "id" | "name">;
  kind: "client_connect" | "client_change";
  scope: BrainScope;
  accessExpiresAt: Date | null;
  req: string | null;
  /** With `req`: sha256 (hex) of the approval secret only the asking Connect page holds. */
  approvalHash?: string | null;
  person: string | null;
  actor: Actor;
  now: Date;
  /** For a new app: its row, inserted in the same transaction. */
  insert?: typeof brainClient.$inferInsert;
}): Promise<string> {
  const id = cuid();
  const until = input.accessExpiresAt ? input.accessExpiresAt.toISOString().slice(0, 10) : null;
  const access = `${input.scope === "read_write" ? "read and write" : "read only"}${until ? `, until ${until}` : ""}`;
  const summary = input.kind === "client_connect" ? `Connect the app ${input.client.name} to your organization’s brain (${access})` : `Change the app ${input.client.name}’s access to your organization’s brain: ${access}`;
  if (await openBrainChange(input.brainId, input.now)) {
    throw new ORPCError("CONFLICT", { message: "Another brain change is waiting for a code. Finish or cancel it first." });
  }
  await db.transaction(async (tx) => {
    await tx.execute(sql`select id from ${brain} where ${brain.id} = ${input.brainId} for update`);
    const open = await tx.query.brainChange.findMany({
      where: and(eq(brainChange.brainId, input.brainId), inArray(brainChange.status, OPEN_STATUSES)),
      columns: { id: true },
    });
    if (open.length > 0) throw new ORPCError("CONFLICT", { message: "Another brain change is waiting for a code. Finish or cancel it first." });
    if (input.insert) await tx.insert(brainClient).values(input.insert);
    await tx.insert(brainChange).values({
      id,
      organizationId: input.organizationId,
      brainId: input.brainId,
      clientId: input.client.id,
      kind: input.kind,
      scope: input.scope,
      accessExpiresAt: input.accessExpiresAt,
      summary,
      status: "queued",
      requestedByUserId: input.actor.userId,
      createdAt: input.now,
    });
  });
  const command = await queueFirewallCommand({
    organizationId: input.organizationId,
    mitmVmId: input.firewallId,
    action: "gbrain.client.propose",
    payload: {
      changeId: id,
      clientId: input.client.id,
      brainVmId: input.brainVmId,
      req: input.req,
      approval: input.approvalHash ?? null,
      scope: input.scope,
      expiresAt: input.accessExpiresAt?.toISOString() ?? null,
      person: input.person,
    },
    requestedByUserId: input.actor.userId,
    now: input.now,
  });
  await db.update(brainChange).set({ commandId: command.id }).where(eq(brainChange.id, id));
  await emit({ type: "brain.connect.proposed", organizationId: input.organizationId, actorUserId: input.actor.userId, payload: { changeId: id, brainId: input.brainId, clientId: input.client.id, kind: input.kind, scope: input.scope, summary } });
  return id;
}

function futureDate(iso: string | null | undefined, now: Date): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new ORPCError("BAD_REQUEST", { message: "That end date isn’t a date." });
  if (d.getTime() <= now.getTime()) throw new ORPCError("BAD_REQUEST", { message: "The end date has to be in the future." });
  return d;
}

/**
 * A person approves an app's sign-in (the Connect page). Any member may ask; the firewall's code is
 * typed by an owner or admin. `brainHost` is the brain the app signed in on: it has to be this
 * organization's.
 *
 * `approval` goes back to the asking page only; the firewall and the brain get its sha256. The
 * brain hands the app's one-time code only to a browser that shows it (and its own sign-in cookie),
 * so whoever else holds the sign-in's id or the Connect link gets nothing. It is not stored here.
 */
export async function runRequestBrainClient(
  organizationId: string,
  actor: Actor & { name?: string | null },
  input: { req: string; brainHost: string; scope: BrainScope; expiresAt?: string | null },
  now: Date = new Date(),
  read: ReadSignIn = readSignIn,
): Promise<{ changeId: string; clientId: string; approval: string }> {
  const { row: brainRow, box } = await requireBrain(organizationId);
  if (agentHostname(box).toLowerCase() !== input.brainHost.toLowerCase()) {
    throw new ORPCError("BAD_REQUEST", { message: "This sign-in is for another organization’s brain. Switch to that organization and open the link again." });
  }
  if (box.status !== "running") throw new ORPCError("PRECONDITION_FAILED", { message: "The brain isn’t running. Start it, then sign in from the app again." });
  if (!box.software?.features?.includes(BRAIN_CLIENTS_FEATURE)) {
    throw new ORPCError("PRECONDITION_FAILED", { message: "Update the brain first: its software is too old to let outside apps in." });
  }
  const firewall = await requireFirewall(organizationId, now);
  const accessExpiresAt = futureDate(input.expiresAt, now);
  const signIn = await read(box, input.req);
  if (!signIn) throw new ORPCError("PRECONDITION_FAILED", { message: "That sign-in has expired, or the brain could not be reached. Start again in the app." });
  const clientId = cuid();
  const approval = randomBytes(32).toString("base64url");
  const { name, site } = signIn;
  const person = (actor.name ?? (await db.query.user.findFirst({ where: eq(user.id, actor.userId), columns: { name: true } }))?.name ?? null)?.slice(0, 80) ?? null;
  const changeId = await startChange({
    organizationId,
    brainId: brainRow.id,
    brainVmId: box.id,
    firewallId: firewall.id,
    client: { id: clientId, name },
    kind: "client_connect",
    scope: input.scope,
    accessExpiresAt,
    req: input.req,
    approvalHash: createHash("sha256").update(approval).digest("hex"),
    person,
    actor,
    now,
    insert: { id: clientId, organizationId, brainId: brainRow.id, name, site: site || null, scope: input.scope, status: "pending", accessExpiresAt, userId: actor.userId, createdAt: now },
  });
  return { changeId, clientId, approval };
}

async function loadClient(organizationId: string, clientId: string): Promise<ClientRow> {
  const row = await db.query.brainClient.findFirst({ where: and(eq(brainClient.id, clientId), eq(brainClient.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That app isn’t connected to the brain." });
  return row;
}

/** Change an app's scope or end date. Narrower applies at once on the firewall; wider sends a code. */
export async function runChangeBrainClient(
  organizationId: string,
  actor: Actor,
  input: { clientId: string; scope: BrainScope; expiresAt?: string | null },
  now: Date = new Date(),
): Promise<{ changeId: string | null }> {
  requireManage(actor);
  const client = await loadClient(organizationId, input.clientId);
  if (client.status !== "active") throw new ORPCError("PRECONDITION_FAILED", { message: "That app hasn’t been approved yet." });
  const accessExpiresAt = futureDate(input.expiresAt, now);
  if (client.scope === input.scope && (client.accessExpiresAt?.getTime() ?? null) === (accessExpiresAt?.getTime() ?? null)) return { changeId: null };
  const { row: brainRow, box } = await requireBrain(organizationId);
  const firewall = await requireFirewall(organizationId, now);
  const changeId = await startChange({
    organizationId,
    brainId: brainRow.id,
    brainVmId: box.id,
    firewallId: firewall.id,
    client,
    kind: "client_change",
    scope: input.scope,
    accessExpiresAt,
    req: null,
    person: null,
    actor,
    now,
  });
  return { changeId };
}

/** Take an app off the brain. No code. Owners and admins, or the person who connected it. */
export async function runRemoveBrainClient(organizationId: string, actor: Actor, input: { clientId: string }, now: Date = new Date()): Promise<{ ok: true }> {
  const client = await loadClient(organizationId, input.clientId);
  if (!canManage(actor) && client.userId !== actor.userId) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners, admins and the person who connected an app can remove it." });
  }
  const firewall = await findOrgMitmBox(organizationId);
  if (!firewall || firewall.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running. It is what takes apps off the brain, so it has to be up." });
  }
  // Its change still waiting (a sign-in, a widening) ends with it: nothing is left to confirm.
  const open = await db
    .update(brainChange)
    .set({ status: "cancelled" })
    .where(and(eq(brainChange.clientId, client.id), inArray(brainChange.status, OPEN_STATUSES)))
    .returning({ id: brainChange.id });
  for (const c of open) {
    await queueFirewallCommand({ organizationId, mitmVmId: firewall.id, action: "gbrain.cancel", payload: { changeId: c.id, clientId: client.id }, requestedByUserId: actor.userId, now }).catch(() => undefined);
  }
  await queueFirewallCommand({ organizationId, mitmVmId: firewall.id, action: "gbrain.client.disconnect", payload: { clientId: client.id }, requestedByUserId: actor.userId, now });
  await db.delete(brainClient).where(eq(brainClient.id, client.id));
  if (client.status === "active") {
    await emit({ type: "brain.client.removed", organizationId, actorUserId: actor.userId, payload: { clientId: client.id, brainId: client.brainId, name: client.name } });
  }
  return { ok: true };
}

/** When each of the brain's apps last called it, from the Activity rows (kept 30 days). */
async function lastUsed(organizationId: string, boxId: string, ids: string[]): Promise<Map<string, Date>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: sql<string>`${agentActivity.detail} ->> 'brainClientId'`, at: sql<Date>`max(${agentActivity.occurredAt})` })
    .from(agentActivity)
    .where(
      and(
        eq(agentActivity.organizationId, organizationId),
        eq(agentActivity.source, "brain_call"),
        sql`${agentActivity.detail} ->> 'brainVmId' = ${boxId}`,
        inArray(sql<string>`${agentActivity.detail} ->> 'brainClientId'`, ids),
      ),
    )
    .groupBy(sql`${agentActivity.detail} ->> 'brainClientId'`);
  return new Map(rows.map((r) => [r.id, new Date(r.at)]));
}

/** The Agents tab's outside apps. Pending ones are those still waiting for their code. */
export async function brainClientsView(organizationId: string, brainId: string, boxId: string | null, now: Date = new Date()): Promise<BrainClientView[]> {
  const rows = await db.query.brainClient.findMany({ where: eq(brainClient.brainId, brainId), orderBy: [brainClient.createdAt] });
  if (rows.length === 0) return [];
  const people = await db.query.user.findMany({ where: inArray(user.id, rows.map((r) => r.userId).filter((u): u is string => !!u)), columns: { id: true, name: true } });
  const used = boxId ? await lastUsed(organizationId, boxId, rows.map((r) => r.id)) : new Map<string, Date>();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    site: r.site,
    scope: r.scope,
    person: people.find((p) => p.id === r.userId)?.name ?? null,
    userId: r.userId,
    status: r.status === "pending" ? "waiting" : r.accessExpiresAt && r.accessExpiresAt.getTime() <= now.getTime() ? "expired" : "connected",
    accessExpiresAt: r.accessExpiresAt?.toISOString() ?? null,
    since: r.createdAt.toISOString(),
    lastUsedAt: used.get(r.id)?.toISOString() ?? null,
  }));
}

/** The names a brain call's Activity row shows: the app's, and the person's who connected it. */
export async function brainClientLabels(organizationId: string, ids: string[]): Promise<Map<string, { name: string; person: string | null }>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: brainClient.id, name: brainClient.name, person: user.name })
    .from(brainClient)
    .leftJoin(user, eq(user.id, brainClient.userId))
    .where(and(eq(brainClient.organizationId, organizationId), inArray(brainClient.id, ids)));
  return new Map(rows.map((r) => [r.id, { name: r.name, person: r.person }]));
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * A `gbrain.client.*` result, for its change. Applied: the app's row takes the change's access and
 * the brain's name for it. A sign-in that ends any other way takes its waiting row with it.
 */
export async function settleBrainClientChange(change: ChangeRow, row: FirewallCommandRow, status: string | undefined, data: Record<string, unknown>): Promise<void> {
  if (row.action === "gbrain.client.disconnect") return;
  const appliedId = str(data.clientId) ?? str(row.payload.clientId);
  if (!change.clientId) {
    // Applied on the boxes after its row was removed here (cancelled, removed): take it off again,
    // or the brain keeps an app nobody can see or remove.
    if (status === "applied" && appliedId) await queueOrphanDisconnect(change.organizationId, appliedId);
    return;
  }
  if (status === "applied") {
    const updated = await db
      .update(brainClient)
      .set({
        status: "active",
        scope: change.scope,
        accessExpiresAt: change.accessExpiresAt,
        ...(str(data.name) ? { name: String(data.name).slice(0, 60) } : {}),
        ...(str(data.site) ? { site: String(data.site).slice(0, 120) } : {}),
      })
      .where(eq(brainClient.id, change.clientId))
      .returning({ id: brainClient.id });
    if (updated.length === 0) await queueOrphanDisconnect(change.organizationId, change.clientId);
    return;
  }
  // The name the firewall read from the brain, shown while the code is awaited.
  if (status === "awaiting_code" && str(data.name)) {
    await db
      .update(brainClient)
      .set({ name: String(data.name).slice(0, 60), ...(str(data.site) ? { site: String(data.site).slice(0, 120) } : {}) })
      .where(and(eq(brainClient.id, change.clientId), eq(brainClient.status, "pending")));
  }
}

async function queueOrphanDisconnect(organizationId: string, clientId: string): Promise<void> {
  const firewall = await findOrgMitmBox(organizationId);
  if (!firewall) return;
  await queueFirewallCommand({ organizationId, mitmVmId: firewall.id, action: "gbrain.client.disconnect", payload: { clientId }, requestedByUserId: null, now: new Date() }).catch(() => undefined);
}

/** A sign-in that will not be approved: its waiting row goes (an active app is untouched). */
export async function dropWaitingClient(change: Pick<ChangeRow, "clientId" | "kind">): Promise<void> {
  if (!change.clientId || change.kind !== "client_connect") return;
  await db.delete(brainClient).where(and(eq(brainClient.id, change.clientId), eq(brainClient.status, "pending")));
}

/** The firewall's code-waiting change for this brain, if it is an app's (the Connect page polls it). */
export async function latestClientChange(organizationId: string, clientId: string): Promise<ChangeRow | null> {
  const row = await db.query.brainChange.findFirst({
    where: and(eq(brainChange.organizationId, organizationId), eq(brainChange.clientId, clientId)),
    orderBy: [desc(brainChange.createdAt)],
  });
  return row ?? null;
}
