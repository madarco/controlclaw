import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { consoleTailnet, type ConsoleTailnetRow } from "@/lib/db/schema/console-tailnet";
import { vm } from "@/lib/db/schema/vm";
import { decryptSecret, encryptSecret } from "@/lib/secrets-crypto";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { isSelfHosted } from "@/lib/runtime-env";
import { setConsoleTailnetOrigin } from "@/lib/console-browser";
import { installId } from "@/app/(vm)/lib/cloud-setup.server";
import { DockerHostError, localTarget } from "@/app/(vm)/lib/docker/docker-target.server";
import { credentialKind, tailnetOrigin, TAILNET_TAGS } from "@/app/(vm)/lib/docker/console-tailnet";
import { privateCallbackEnabled } from "@/app/(vm)/lib/docker/console-private";
import { ensureConsoleTailnet, readConsoleTailnet, reattachConsoleTailnet, removeConsoleTailnet } from "@/app/(vm)/lib/docker/console-tailnet.server";
import { findOrgMitmBox } from "@/app/(mitm)/lib/firewall-commands.server";
import { AUTHKEY_BOXES, TailnetApiError, checkDevicesScope, checkTailnetCredential, deleteTailnetDevice, mintTailnetKey, type TailnetCredential } from "./tailnet-api.server";
import { openChange, runCancelTailscaleChange, runFirewallLeaveTailnet, runJoinTailnetServe, runLeaveTailscale, tailnetRowsOf, type Actor } from "./tailscale.server";
import { member } from "@/lib/db/schema/auth";
import type { ConnectRemoteAccessInput, RemoteAccessView } from "./remote-access.schema";
import { tailnetPolicy } from "./remote-access.schema";

/**
 * Remote access with Tailscale on a self-hosted console (docs/features/tailscale.md, "Remote access
 * to a console on one machine").
 *
 * The owner gives the console a Tailscale OAuth client (or a reusable auth key). The console then:
 * - runs its own Tailscale container and is at `https://<node>.<tailnet>.ts.net` (`console-tailnet.server.ts`);
 * - uses that address for links that go to a person (`lib/console-browser.ts`); the boxes' callback
 *   does not change;
 * - joins its agents and its firewall with a key minted for each, no Tailscale SSH, and Tailscale
 *   Serve for their pages. That part needs a firewall that advertises `tailnet_serve`.
 *
 * The cloud never gets here: every entry point checks `remoteAccessAvailable()` first.
 */

/** Why this console cannot have Remote access; null when it can. */
export function remoteAccessUnavailable(env: Record<string, string | undefined> = process.env): string | null {
  if (!isSelfHosted(env)) return "Remote access is for a self-hosted console.";
  if (!env.CC_CONSOLE_CONTAINER?.trim() || !env.CC_CONSOLE_NETWORK?.trim()) return "Remote access needs the console started with controlclaw console up.";
  // A console with a public address (--public-url, --quick-tunnel) is reached there already, and its
  // links go there: Remote access would move them. Its boxes are made without the Serve site too.
  if (!privateCallbackEnabled(env)) return "Remote access is for a console with nothing public. This console has a public address, which its links use.";
  return null;
}

function need(): void {
  const why = remoteAccessUnavailable();
  if (why) throw new ORPCError("FORBIDDEN", { message: why });
}

function requireManage(actor: Actor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "manageFirewall")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can do this." });
}

/** Sentences for the person from the layers below; anything else is not shown. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ORPCError) throw error;
    if (error instanceof DockerHostError || error instanceof TailnetApiError) throw new ORPCError("BAD_REQUEST", { message: error.message, cause: error });
    throw new Error("Remote access could not be changed.", { cause: error });
  }
}

async function rowOf(organizationId: string): Promise<ConsoleTailnetRow | null> {
  return (await db.query.consoleTailnet.findFirst({ where: eq(consoleTailnet.organizationId, organizationId) })) ?? null;
}

function credentialOf(row: ConsoleTailnetRow): TailnetCredential {
  const secret = decryptSecret({ ciphertext: row.secretCiphertext, iv: row.secretIv, authTag: row.secretAuthTag });
  return row.credential === "oauth" ? { kind: "oauth", clientId: row.clientId ?? "", secret } : { kind: "authkey", key: secret };
}

async function firewallCanServe(organizationId: string): Promise<{ id: string | null; canServe: boolean }> {
  const box = await findOrgMitmBox(organizationId);
  return { id: box?.id ?? null, canServe: box?.updateState?.tailnetServe === true };
}

/** For an agent's Tailscale section: Remote access is on, and whether the firewall can. Null otherwise (always in the cloud). */
export async function remoteAccessFor(organizationId: string): Promise<{ canServe: boolean; oauth: boolean } | null> {
  if (remoteAccessUnavailable()) return null;
  const row = await rowOf(organizationId);
  if (!row || row.state !== "on") return null;
  return { canServe: row.credential === "oauth" && (await firewallCanServe(organizationId)).canServe, oauth: row.credential === "oauth" };
}

export async function getRemoteAccess(organizationId: string): Promise<RemoteAccessView> {
  const unavailable = remoteAccessUnavailable();
  const row = unavailable ? null : await rowOf(organizationId);
  const fw = unavailable ? { id: null, canServe: false } : await firewallCanServe(organizationId);
  const boxes = row ? await tailnetRowsOf(organizationId) : [];
  const firewallRow = fw.id ? boxes.find((b) => b.vmId === fw.id) : undefined;
  return {
    unavailable,
    connected: !!row,
    credential: row?.credential ?? null,
    nodeName: row?.nodeName ?? null,
    state: row?.state ?? null,
    url: tailnetOrigin(row?.tailnetName),
    httpsOn: row?.httpsOn ?? null,
    devicesScope: row?.devicesScope ?? null,
    lastError: row?.lastError ?? null,
    agentsJoin: row?.agentsJoin ?? true,
    firewall: { canServe: fw.canServe, state: firewallRow?.state ?? (fw.id ? "off" : null), name: firewallRow?.tailnetName ?? null },
    agentsOn: boxes.filter((b) => b.vmId !== fw.id && b.state === "joined").length,
    tags: { ...TAILNET_TAGS },
    policy: tailnetPolicy(),
  };
}

/**
 * What a status read means for the row: on, failed (no container, a stopped one, or logged out), or
 * null for a state on the way up, which changes nothing.
 */
export function statusToRow(
  s: Awaited<ReturnType<typeof readConsoleTailnet>> & object,
): Partial<typeof consoleTailnet.$inferInsert> | null {
  if (s.container !== "running") {
    return { state: "failed", lastError: s.container === "missing" ? "The console's Tailscale container is gone. Connect again." : "The console's Tailscale container is stopped." };
  }
  if (s.backendState === "Running" && s.dnsName) {
    return { state: "on", tailnetName: s.dnsName, httpsOn: s.httpsOn, lastError: s.httpsOn ? null : "HTTPS certificates are off on your tailnet. Turn them on in the Tailscale admin console, under DNS." };
  }
  if (s.backendState === "NeedsLogin" || s.backendState === "NeedsMachineAuth" || s.backendState === "Stopped") {
    return { state: "failed", lastError: "The console is not on your tailnet. Connect again with a new key." };
  }
  return null;
}

/** The row's state and the console's address from what the container says now. */
async function refreshFrom(row: ConsoleTailnetRow): Promise<void> {
  const s = await readConsoleTailnet(localTarget(), await installId());
  if (!s) return;
  const set = statusToRow(s);
  // Still coming up (Starting, NoState, a restart): what is stored stands until a read says more.
  if (!set) return;
  await db.update(consoleTailnet).set(set).where(eq(consoleTailnet.id, row.id));
  setConsoleTailnetOrigin(set.state === "on" ? tailnetOrigin(set.tailnetName) : null);
}

export async function refreshRemoteAccess(organizationId: string): Promise<RemoteAccessView> {
  need();
  const row = await rowOf(organizationId);
  if (row) await guarded(() => refreshFrom(row));
  return getRemoteAccess(organizationId);
}


export async function connectRemoteAccess(organizationId: string, actor: Actor, input: ConnectRemoteAccessInput): Promise<RemoteAccessView> {
  need();
  requireManage(actor);
  const secret = input.secret.trim();
  const kind = credentialKind(secret);
  if (!kind) throw new ORPCError("BAD_REQUEST", { message: "Paste an OAuth client secret (tskey-client-…) or a reusable auth key (tskey-auth-…)." });
  const clientId = input.clientId?.trim() ?? "";
  if (kind === "oauth" && !clientId) throw new ORPCError("BAD_REQUEST", { message: "An OAuth client needs its client ID too." });
  const cred: TailnetCredential = kind === "oauth" ? { kind, clientId, secret } : { kind, key: secret };
  await guarded(() => checkTailnetCredential(cred));
  // Whether it can remove the machines it makes; not needed to connect, said on the card.
  const devicesScope = await checkDevicesScope(cred);

  const enc = encryptSecret(secret);
  const values = {
    credential: kind,
    clientId: kind === "oauth" ? clientId : null,
    secretCiphertext: enc.ciphertext,
    secretIv: enc.iv,
    secretAuthTag: enc.authTag,
    nodeName: input.nodeName,
    agentsJoin: input.agentsJoin,
    state: "starting" as const,
    lastError: null,
    devicesScope,
  };
  const existing = await rowOf(organizationId);
  // The person connecting now is the one new agents join as (`joinNewAgentTailnet`).
  if (existing) await db.update(consoleTailnet).set({ ...values, createdBy: actor.userId }).where(eq(consoleTailnet.id, existing.id));
  else await db.insert(consoleTailnet).values({ id: cuid(), organizationId, createdBy: actor.userId, ...values });
  const row = (await rowOf(organizationId))!;

  try {
    const install = await installId();
    await ensureConsoleTailnet(localTarget(), install, { hostname: input.nodeName, key: () => mintTailnetKey(cred, "console", `ControlClaw console ${input.nodeName}`) });
  } catch (error) {
    const message = error instanceof DockerHostError || error instanceof TailnetApiError ? error.message : "Remote access could not be turned on. The console's log has the details.";
    await db.update(consoleTailnet).set({ state: "failed", lastError: message }).where(eq(consoleTailnet.id, row.id));
    // Links stop using an address that may not answer any more.
    setConsoleTailnetOrigin(null);
    return guarded(() => Promise.reject(error));
  }
  await guarded(() => refreshFrom(row));
  await emit({ type: "tailnet.connected", organizationId, actorUserId: actor.userId, payload: { credential: kind, nodeName: input.nodeName } });
  // The firewall first: an agent's pages send the browser to it (Open), so it must be reachable too.
  await joinFirewall(organizationId, actor).catch((error) => console.warn("[remote-access] the firewall could not join the tailnet", error instanceof Error ? error.message : error));
  return getRemoteAccess(organizationId);
}

/**
 * Remote access off: every box Remote access joined leaves (agents and the firewall, each a change
 * as when one leaves by hand; a join still on its way is cancelled), then the console's own node logs
 * out and its container goes. A box the owner joined by hand with their own key stays. The stored
 * credential is deleted and the console's address forgotten whatever happens with Docker.
 */
export async function disconnectRemoteAccess(organizationId: string, actor: Actor): Promise<RemoteAccessView & { left: number; loggedOut: boolean; removed: number }> {
  need();
  requireManage(actor);
  const row = await rowOf(organizationId);
  const fw = await findOrgMitmBox(organizationId);
  let left = 0;
  const cred = row ? credentialOf(row) : null;
  const removed: string[] = [];
  for (const b of await tailnetRowsOf(organizationId)) {
    if (!b.viaRemoteAccess) continue;
    // The machine itself, from the owner's list (it was not ephemeral); then the box leaves.
    const tag = fw && b.vmId === fw.id ? TAILNET_TAGS.firewall : TAILNET_TAGS.agent;
    if (cred && b.tailnetName && (await deleteTailnetDevice(cred, b.tailnetName, tag)) === "deleted") removed.push(b.tailnetName);
    try {
      if (b.state === "pending") {
        const open = await openChange(b.vmId, new Date());
        if (open) await runCancelTailscaleChange(organizationId, actor, open.id);
        continue;
      }
      const queued = fw && b.vmId === fw.id ? await runFirewallLeaveTailnet(organizationId, actor) : await runLeaveTailscale(organizationId, actor, b.vmId);
      if (queued) left++;
    } catch (error) {
      console.warn("[remote-access] a box could not be asked to leave", b.vmId, error instanceof Error ? error.message : error);
    }
  }
  let loggedOut = false;
  try {
    loggedOut = (await guarded(async () => removeConsoleTailnet(localTarget(), await installId()))).loggedOut;
    // The console's own machine too, logged out now.
    if (cred && row?.tailnetName && (await deleteTailnetDevice(cred, row.tailnetName, TAILNET_TAGS.console)) === "deleted") removed.push(row.tailnetName);
  } finally {
    if (row) await db.delete(consoleTailnet).where(eq(consoleTailnet.id, row.id));
    setConsoleTailnetOrigin(null);
  }
  await emit({ type: "tailnet.disconnected", organizationId, actorUserId: actor.userId, payload: { left, loggedOut, removed: removed.length } });
  return { ...(await getRemoteAccess(organizationId)), left, loggedOut, removed: removed.length };
}

/** A key for one box, from the stored credential: made only when the join's checks passed. */
function keyFor(row: ConsoleTailnetRow, role: "agent" | "firewall", name: string): () => Promise<string> {
  return () => guarded(() => mintTailnetKey(credentialOf(row), role, `ControlClaw ${role} ${name}`));
}

async function joinFirewall(organizationId: string, actor: Actor): Promise<{ changeId: string } | null> {
  const row = await rowOf(organizationId);
  if (!row || row.state !== "on" || row.credential !== "oauth") return null;
  const fw = await findOrgMitmBox(organizationId);
  if (!fw || fw.updateState?.tailnetServe !== true || fw.status !== "running") return null;
  const on = (await tailnetRowsOf(organizationId)).find((b) => b.vmId === fw.id);
  if (on) return null;
  return runJoinTailnetServe(organizationId, actor, fw.id, keyFor(row, "firewall", fw.name));
}

/** "Turn on" for an agent made before Remote access, or one that left: the same join as at create. */
export async function turnOnAgentTailnet(organizationId: string, actor: Actor, vmId: string): Promise<{ changeId: string }> {
  need();
  requireManage(actor);
  const row = await rowOf(organizationId);
  if (!row || row.state !== "on") throw new ORPCError("BAD_REQUEST", { message: "Turn on Remote access with Tailscale first, on Private cloud." });
  // A pasted auth key stays with the console's own machine (`mintTailnetKey`).
  if (row.credential !== "oauth") throw new ORPCError("BAD_REQUEST", { message: AUTHKEY_BOXES });
  const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)), columns: { id: true, name: true, role: true } });
  if (!agent || agent.role !== "openclaw") throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  const fw = await findOrgMitmBox(organizationId);
  if (fw?.updateState?.tailnetServe !== true) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall needs an update before agents can join your tailnet. Update it on the Firewall page, then try again." });
  }
  await joinFirewall(organizationId, actor).catch((error) => console.warn("[remote-access] the firewall could not join the tailnet", error instanceof Error ? error.message : error));
  return runJoinTailnetServe(organizationId, actor, agent.id, keyFor(row, "agent", agent.name));
}

/**
 * A new agent joins at create, when the owner left "New agents join" on. Called when the agent is
 * ready; never throws (the agent works without it, and the section offers Turn on). Acts as the
 * person who turned Remote access on.
 */
export async function joinNewAgentTailnet(organizationId: string, vmId: string): Promise<void> {
  if (remoteAccessUnavailable()) return;
  try {
    const row = await rowOf(organizationId);
    if (!row || row.state !== "on" || !row.agentsJoin || !row.createdBy || row.credential !== "oauth") return;
    // As the person who turned it on, with the role they have now: one who left, or is a member
    // now, joins nothing.
    const m = await db.query.member.findFirst({ where: and(eq(member.organizationId, organizationId), eq(member.userId, row.createdBy)), columns: { role: true } });
    if (!m || !hasPermission(m.role as MemberRole, "manageFirewall")) return;
    const fw = await findOrgMitmBox(organizationId);
    if (fw?.updateState?.tailnetServe !== true) return;
    await turnOnAgentTailnet(organizationId, { userId: row.createdBy, memberRole: m.role }, vmId);
  } catch (error) {
    console.warn("[remote-access] a new agent could not join the tailnet", vmId, error instanceof Error ? error.message : error);
  }
}

/**
 * A box Remote access joined has left, or is being deleted: its machine goes from the owner's list
 * too (it was not ephemeral). Never throws; without the Devices scope the machine stays listed.
 */
export async function forgetTailnetMachine(organizationId: string, name: string | null, role: "agent" | "firewall"): Promise<void> {
  if (!name || remoteAccessUnavailable()) return;
  const row = await rowOf(organizationId).catch(() => null);
  if (!row) return;
  // That box's role's tag only, never the console's: the name is the box's own word.
  const r = await deleteTailnetDevice(credentialOf(row), name, TAILNET_TAGS[role]);
  if (r !== "deleted" && r !== "absent") console.warn(`[remote-access] ${name} stays in the tailnet's machine list (${r})`);
}

/** At the console's start: the container back on its network, and the console's address known again. */
export async function loadRemoteAccessAtStart(): Promise<string | null> {
  if (remoteAccessUnavailable()) return null;
  const rows = await db.query.consoleTailnet.findMany({ limit: 2 });
  if (rows.length === 0) return null;
  const row = rows[0]!;
  // The stored address first: links use it even if bringing the container back fails below. The
  // status may take a moment after a start, and the stored name stands until a read says otherwise.
  setConsoleTailnetOrigin(row.state === "on" ? tailnetOrigin(row.tailnetName) : null);
  await reattachConsoleTailnet(localTarget(), await installId());
  return row.tailnetName;
}
