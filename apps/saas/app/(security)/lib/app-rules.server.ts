import "server-only";
import { ORPCError } from "@orpc/server";
import { and, asc, eq, isNotNull, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand } from "@/lib/db/schema/vm";
import { connectorConnection } from "@/lib/db/schema/connectors";
import { mcpServer } from "@/lib/db/schema/mcp-servers";
import { hostOf } from "@/app/(integrations)/lib/mcp-host";
import { catalogProvider, serviceName } from "@/app/(integrations)/lib/connector-catalog";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { commandIsStale, findOrgMitmBox, queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { z } from "zod";
import { appRulesChange, appRulesSnapshot, kindFromAnnotations, mcpCatalogServer, type AppActionOption, type AppOption, type AppRulesChange, type McpToolOption } from "./app-rules.schema";

/**
 * Integrations rules (Apps rules before T-179) in the console (docs/plans/connector-inspection.md §3,
 * docs/plans/mcp-inspection.md). The rules live on the firewall,
 * like the email rules: the console reads them with `apps.read`, and proposes each change with
 * `apps.propose`. The firewall applies a change that only narrows at once and holds one that
 * loosens until a person types the code it sent them (`widens` in apps-rules-schema.ts). Nothing is
 * stored here; a pending change is the `firewall_command` row.
 */

type Actor = { organizationId: string; userId: string; memberRole?: string | null };

function allowed(actor: Actor) {
  if (!hasPermission(actor.memberRole as MemberRole, "manageSecurityRules")) throw new ORPCError("FORBIDDEN");
}

async function boxFor(actor: Actor) {
  allowed(actor);
  const box = await findOrgMitmBox(actor.organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Connect a firewall to set integration rules." });
  return box;
}

const OLDER = "Your firewall doesn’t check app and MCP calls yet. Press Update on the Firewall page, then try again.";

/** What the firewall said, unless it is a firewall from before Apps rules saying it has no such command. */
function olderOr(message: string | null | undefined): string {
  return !message || /unknown (command|action)|no handler/i.test(message) ? OLDER : message;
}

export async function proposeAppRulesChange(actor: Actor, raw: AppRulesChange) {
  const box = await boxFor(actor);
  const change = appRulesChange.parse(raw);
  const result = await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: box.id, action: "apps.propose", payload: { change, changeId: cuid() }, requestedByUserId: actor.userId });
  return { changeId: result.id };
}

async function ownedCommand(actor: Actor, id: string) {
  const box = await boxFor(actor);
  const row = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.id, id), eq(firewallCommand.organizationId, actor.organizationId), eq(firewallCommand.mitmVmId, box.id)) });
  if (!row || !row.action.startsWith("apps.")) throw new ORPCError("NOT_FOUND");
  return row;
}

export async function appRulesChangeStatus(actor: Actor, id: string) {
  const row = await ownedCommand(actor, id);
  const parsed = appRulesSnapshot.safeParse(row.result?.data);
  const message = row.result?.message || null;
  return {
    changeId: id,
    status: row.result?.status ?? (commandIsStale(row, new Date()) ? "expired" : row.status),
    ok: row.result?.ok ?? null,
    message: message ? olderOr(message) : null,
    attemptsLeft: typeof row.result?.data?.attemptsLeft === "number" ? row.result.data.attemptsLeft : null,
    sentVia: typeof row.result?.data?.sentVia === "string" ? row.result.data.sentVia.replace(/^dev:\d+$/, "dev") : null,
    snapshot: parsed.success ? parsed.data : null,
  };
}

/** With a code: confirm the held change. Without one: cancel it. */
export async function confirmAppRulesChange(actor: Actor, id: string, code?: string) {
  const row = await ownedCommand(actor, id);
  if (row.action !== "apps.propose" || row.result?.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "This change isn’t awaiting confirmation." });
  const result = await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: row.mitmVmId, action: code ? "apps.confirm" : "apps.cancel", payload: { changeId: row.payload.changeId }, secret: code ? { code } : undefined, requestedByUserId: actor.userId });
  return { changeId: result.id };
}

/** The rules, read from the firewall. */
export async function readAppRules(actor: Actor) {
  allowed(actor);
  return readAppRulesOf(actor.organizationId, actor.userId);
}

/** The rules as the firewall holds them, for a caller already checked (an agent reading its own). */
export async function readAppRulesOf(organizationId: string, userId: string | null = null) {
  const box = await findOrgMitmBox(organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Connect a firewall to set integration rules." });
  const command = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "apps.read", requestedByUserId: userId });
  for (let i = 0; i < 25; i++) {
    const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, command.id), columns: { result: true, status: true, createdAt: true } });
    const parsed = appRulesSnapshot.safeParse(row?.result?.data);
    if (parsed.success) return parsed.data;
    // A firewall from before this answers the command as unknown; any other failure is its own.
    if (row?.result?.ok === false) throw new ORPCError("BAD_REQUEST", { message: olderOr(row.result.message) });
    if (row && commandIsStale(row, new Date())) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ORPCError("TIMEOUT", { message: "The firewall didn’t answer. Start or update it, then refresh." });
}

const KIND = { r: "read", w: "write", d: "destructive" } as const;

/**
 * One app's actions from the pinned catalog (`connector-actions.json`, scripts/gen-connector-catalog.ts).
 * Imported on first use, on the server only: the file lists every app's actions.
 */
export async function appActions(actor: Actor, service: string): Promise<AppActionOption[]> {
  allowed(actor);
  const all = (await import("@/app/(integrations)/lib/connector-actions.json")).default as unknown as Record<string, Array<[string, string]>>;
  const list = Object.hasOwn(all, service) && Array.isArray(all[service]) ? all[service] : [];
  return list.map(([name, k]) => ({ id: `${service}.${name}`, name, operation: KIND[k as keyof typeof KIND] ?? "write" }));
}

/** A catalog read shared by the organization's dialogs for this long, and a read in flight: each one queues a firewall command. */
const CATALOG_FRESH_MS = 30_000;
const catalogReads = new Map<string, { at: number; read: Promise<z.output<typeof mcpCatalogServer>[] | null> }>();

function cachedCatalog(actor: Actor, boxId: string): Promise<z.output<typeof mcpCatalogServer>[] | null> {
  const hit = catalogReads.get(actor.organizationId);
  if (hit && Date.now() - hit.at < CATALOG_FRESH_MS) return hit.read;
  const read = readCatalog(actor, boxId);
  catalogReads.set(actor.organizationId, { at: Date.now(), read });
  // No answer is not kept: the next dialog asks again.
  void read.then((r) => r === null && catalogReads.get(actor.organizationId)?.read === read && catalogReads.delete(actor.organizationId));
  if (catalogReads.size > 500) catalogReads.delete(catalogReads.keys().next().value!);
  return read;
}

async function readCatalog(actor: Actor, boxId: string): Promise<z.output<typeof mcpCatalogServer>[] | null> {
  const command = await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: boxId, action: "mcpcatalog.read", requestedByUserId: actor.userId });
  for (let i = 0; i < 15; i++) {
    const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, command.id), columns: { result: true, createdAt: true } });
    const data = row?.result?.data as { servers?: unknown } | undefined;
    if (Array.isArray(data?.servers))
      return data.servers.flatMap((s) => {
        const r = mcpCatalogServer.safeParse(s);
        return r.success ? [r.data] : [];
      });
    // A firewall from before this has no catalog: the organization's own servers are still offered.
    if (row?.result?.ok === false || (row && commandIsStale(row, new Date()))) return null;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}

/**
 * Every MCP server the organization's agents use, for the rule dialog: the organization's own (from
 * here) and the ones agents added themselves, as the firewall learned them from `tools/list`
 * answers (`mcpcatalog.read`). Metadata only: names, descriptions, kinds and which agents.
 */
export async function mcpServerOptions(actor: Actor): Promise<AppOption[]> {
  allowed(actor);
  const managed = await managedMcpOptions(actor.organizationId);
  const box = await findOrgMitmBox(actor.organizationId);
  const servers = box ? await cachedCatalog(actor, box.id) : null;
  const by = new Map(managed.map((o) => [o.service, o]));
  for (const s of servers ?? []) {
    const service = `mcp:${s.host}`;
    const had = by.get(service);
    const agents = Object.keys(s.agents);
    if (had?.mcp) by.set(service, { ...had, mcp: { ...had.mcp, tools: s.tools.length ? s.tools : had.mcp.tools, agents: [...new Set([...had.mcp.agents, ...agents])] } });
    else by.set(service, { service, name: s.host, home: null, connections: [], mcp: { host: s.host, managed: s.managed, tools: s.tools, agents } });
  }
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The organization's own MCP servers, from its rows: offered even before an agent listed their tools. */
async function managedMcpOptions(organizationId: string): Promise<AppOption[]> {
  const rows = await db
    .select({ name: mcpServer.name, url: mcpServer.url, tools: mcpServer.tools })
    .from(mcpServer)
    .where(and(eq(mcpServer.organizationId, organizationId), ne(mcpServer.state, "removed")))
    .orderBy(asc(mcpServer.name));
  return rows.map((r) => {
    const host = hostOf(r.url).toLowerCase();
    const tools: McpToolOption[] = (r.tools ?? []).map((t) => {
      const kind = kindFromAnnotations(t.annotations);
      return { name: t.name, description: t.description ?? null, kind, kindBy: kind ? "annotation" : null };
    });
    return { service: `mcp:${host}`, name: `${r.name} (${host})`, home: null, connections: [], mcp: { host, managed: r.name, tools, agents: [] } };
  });
}

/** The organization's connected apps, by app, with each connection's label: the rule dialog's choices (its MCP servers come with `mcpServerOptions`). */
export async function loadAppOptions(organizationId: string): Promise<AppOption[]> {
  const rows = await db
    .select({ runtimeId: connectorConnection.runtimeId, service: connectorConnection.service, label: connectorConnection.label, accountLabel: connectorConnection.accountLabel })
    .from(connectorConnection)
    .where(and(eq(connectorConnection.organizationId, organizationId), eq(connectorConnection.state, "active"), isNotNull(connectorConnection.runtimeId)))
    .orderBy(asc(connectorConnection.service), asc(connectorConnection.createdAt));
  const by = new Map<string, AppOption>();
  for (const r of rows) {
    const app = by.get(r.service) ?? { service: r.service, name: serviceName(r.service), home: catalogProvider(r.service)?.home ?? null, icon: catalogProvider(r.service)?.icon, connections: [] };
    app.connections.push({ id: r.runtimeId!, label: r.label || r.accountLabel || r.service });
    by.set(r.service, app);
  }
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
}
