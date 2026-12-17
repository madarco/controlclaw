import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { member } from "@/lib/db/schema/auth";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { findOrgMitmBox, queueFirewallCommand, commandIsStale } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_STALE_MS, openLink } from "@/app/(vm)/lib/open-link.server";
import { loginChange, loginSnapshot, type LoginChange, type LoginSnapshot } from "./logins.schema";
import { LOGINS_DID_NOT_ANSWER, LOGINS_NEED_UPDATE, loginsNeedUpdate } from "./logins-availability";

/**
 * Website logins in the console (docs/plans/website-credentials.md §4.8). The console lists them,
 * changes who and where, and deletes them, all through the firewall's command queue. It never
 * carries a password: adding a login or replacing one opens the firewall's own page.
 */

type Actor = { organizationId: string; userId: string; memberRole?: string | null };

function allowed(actor: Actor) {
  if (!hasPermission(actor.memberRole as MemberRole, "manageSecretsPage")) throw new ORPCError("FORBIDDEN");
}

async function boxFor(actor: Actor) {
  allowed(actor);
  const box = await findOrgMitmBox(actor.organizationId);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Connect a firewall to use website logins." });
  return box;
}

export async function loginAgents(actor: Actor) {
  allowed(actor);
  return db.query.vm.findMany({
    where: and(eq(vm.organizationId, actor.organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    columns: { id: true, name: true },
  });
}

/** Where to send the browser: the firewall's logins page, signed for this person. */
export async function openLoginsPage(actor: Actor & { email: string | null }, loginIdToReplace?: string) {
  const box = await boxFor(actor);
  const { url } = await openLink(box, { userId: actor.userId, email: actor.email, canWrite: true }, "logins");
  return { url: loginIdToReplace ? `${url}&login=${encodeURIComponent(loginIdToReplace)}` : url };
}

export async function changeLogin(actor: Actor, raw: LoginChange) {
  const box = await boxFor(actor);
  const input = loginChange.parse(raw);
  if (input.action === "update") {
    const agents = await loginAgents(actor);
    if (input.vmIds.some((id) => !agents.some((a) => a.id === id))) throw new ORPCError("NOT_FOUND");
  }
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: box.id,
    action: "logins.propose",
    payload: { ...input, changeId: cuid() },
    requestedByUserId: actor.userId,
  });
  return { changeId: result.id };
}

/** Read 1Password now, or disconnect it. Neither widens anything, so neither needs a code. */
export async function onePasswordAction(actor: Actor, action: "sync" | "disconnect") {
  const box = await boxFor(actor);
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: box.id,
    action: action === "sync" ? "logins.1password_sync" : "logins.1password_disconnect",
    payload: {},
    requestedByUserId: actor.userId,
  });
  return { changeId: result.id };
}

async function ownedCommand(actor: Actor, id: string) {
  const box = await boxFor(actor);
  const row = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.id, id), eq(firewallCommand.organizationId, actor.organizationId), eq(firewallCommand.mitmVmId, box.id)),
  });
  if (!row || !row.action.startsWith("logins.")) throw new ORPCError("NOT_FOUND");
  return row;
}

export async function loginStatus(actor: Actor, id: string) {
  const row = await ownedCommand(actor, id);
  const parsed = loginSnapshot.safeParse(row.result?.data);
  return {
    changeId: id,
    status: row.result?.status ?? (commandIsStale(row, new Date()) ? "expired" : row.status),
    ok: row.result?.ok ?? null,
    message: row.result?.message || null,
    attemptsLeft: typeof row.result?.data?.attemptsLeft === "number" ? row.result.data.attemptsLeft : null,
    sentVia: typeof row.result?.data?.sentVia === "string" ? row.result.data.sentVia.replace(/^dev:\d+$/, "dev") : null,
    snapshot: parsed.success ? parsed.data : null,
  };
}

export async function confirmLogin(actor: Actor, id: string, code?: string) {
  const row = await ownedCommand(actor, id);
  if (row.action !== "logins.propose" || row.result?.status !== "awaiting_code") {
    throw new ORPCError("BAD_REQUEST", { message: "This change no longer needs a code. Refresh to see its state." });
  }
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: row.mitmVmId,
    action: code ? "logins.confirm" : "logins.cancel",
    payload: { changeId: row.payload.changeId, id: row.payload.id },
    secret: code ? { code } : undefined,
    requestedByUserId: actor.userId,
  });
  return { changeId: result.id };
}

export async function readLogins(actor: Actor): Promise<LoginSnapshot> {
  const box = await boxFor(actor);
  // A running firewall that does not keep logins would never answer the read: say what to do now.
  if (loginsNeedUpdate(box, new Date(), FIREWALL_STALE_MS)) throw new ORPCError("PRECONDITION_FAILED", { message: LOGINS_NEED_UPDATE });
  const command = await queueFirewallCommand({ organizationId: actor.organizationId, mitmVmId: box.id, action: "logins.read", requestedByUserId: actor.userId });
  for (let i = 0; i < 25; i++) {
    const result = await loginStatus(actor, command.id);
    if (result.snapshot) return result.snapshot;
    if (result.ok === false || result.status === "expired") break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ORPCError("TIMEOUT", { message: LOGINS_DID_NOT_ANSWER });
}

/**
 * A link an agent sent in chat (`login_request` on the firewall): `/logins/r/<firewall>/<request>`.
 * The firewall made it, so the console checks only who is opening it: an owner or admin of the
 * firewall's organization, which need not be the active one. Then it hands the browser to the
 * firewall's page, which checks the enrolled browser and shows the request. The console learns the
 * request id and nothing else.
 *
 * `screen` is the other half of a session request: the agent's browser (Screen), for the agent the
 * firewall named, after the firewall has opened the site in a new tab there.
 */
export async function openLoginRequest(
  person: { userId: string; email: string | null },
  firewallId: string,
  requestId: string,
  screen?: { vmId: string },
): Promise<{ url: string }> {
  if (!/^lr_[A-Za-z0-9_-]{8,40}$/.test(requestId)) throw new ORPCError("NOT_FOUND", { message: "That link isn’t valid." });
  const box = await db.query.vm.findFirst({ where: and(eq(vm.id, firewallId), eq(vm.role, "mitm"), ne(vm.status, "deleting")) });
  if (!box) throw new ORPCError("NOT_FOUND", { message: "That link is for a firewall that is gone. Ask the agent to send a new one." });
  const row = await db.query.member.findFirst({ where: and(eq(member.organizationId, box.organizationId), eq(member.userId, person.userId)), columns: { role: true } });
  if (!row || !hasPermission(row.role as MemberRole, "manageSecretsPage")) {
    throw new ORPCError("FORBIDDEN", { message: "Only an owner or admin of the agent’s organization can answer this. Forward the link to one of them." });
  }
  if (screen) {
    const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, screen.vmId), eq(vm.organizationId, box.organizationId), eq(vm.role, "openclaw")) });
    if (!agent) throw new ORPCError("NOT_FOUND", { message: "That agent no longer exists. Ask another agent to send a new link." });
    const link = await openLink(agent, { userId: person.userId, email: person.email, canWrite: true }, "screen");
    await emit({ type: "vm.browser.open", organizationId: box.organizationId, actorUserId: person.userId, payload: { vmId: agent.id, name: agent.name, via: "login request" } });
    return link;
  }
  const { url } = await openLink(box, { userId: person.userId, email: person.email, canWrite: true }, "logins");
  return { url: `${url}&request=${encodeURIComponent(requestId)}` };
}
