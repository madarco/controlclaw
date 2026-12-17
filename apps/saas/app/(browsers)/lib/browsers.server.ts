import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_STALE_MS } from "@/app/(vm)/lib/open-link.server";
import type { BrowserRow, BrowsersView } from "./browsers.schema";

/**
 * Security → Devices (docs/plans/browser-enrollment.md §4, §6, PR 3).
 *
 * Everything shown here is the firewall's word, from its heartbeat (`vm.access`): the control plane
 * never holds a device cookie and cannot add a browser. What it can do is ask the firewall to forget
 * one (`access.revoke`) or all of them (`access.revoke_all`). Neither needs a code, because both
 * only take access away; the firewall then tells every agent, and those browsers' open sessions end.
 */

type Actor = { userId: string; memberRole: string };

function assertCanManage(role: string): void {
  if (!hasPermission(role as MemberRole, "manageBrowsers")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can manage browsers." });
  }
}

async function firewallOf(organizationId: string) {
  return db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")),
    columns: { id: true, access: true, lastSeenAt: true, status: true },
  });
}

export async function runGetBrowsers(organizationId: string, actor: Actor, now = new Date()): Promise<BrowsersView> {
  assertCanManage(actor.memberRole);
  const canManage = true;
  const firewall = await firewallOf(organizationId);
  const empty = {
    freeWindow: false,
    agentsWithoutChecks: [],
    browsers: [],
    total: 0,
    signingOutAll: false,
    canManage,
    reportedAt: null,
  };
  if (!firewall) return { state: "no-firewall", firewallAnswering: false, ...empty };
  const firewallAnswering = !!firewall.lastSeenAt && now.getTime() - firewall.lastSeenAt.getTime() <= FIREWALL_STALE_MS;
  const access = firewall.access;
  if (!access?.open) return { state: "not-supported", firewallAnswering, ...empty };

  const [agents, open] = await Promise.all([
    db.query.vm.findMany({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), eq(vm.secured, true)),
      columns: { name: true, software: true },
    }),
    db.query.firewallCommand.findMany({
      where: and(eq(firewallCommand.mitmVmId, firewall.id), inArray(firewallCommand.status, ["queued", "sent"]), inArray(firewallCommand.action, ["access.revoke", "access.revoke_all"])),
      columns: { action: true, payload: true },
    }),
  ]);
  const removing = new Set(open.filter((c) => c.action === "access.revoke").flatMap((c) => (Array.isArray(c.payload.deviceIds) ? (c.payload.deviceIds as string[]) : [])));
  const signingOutAll = open.some((c) => c.action === "access.revoke_all");

  // Names as they read today, scoped to this organization's members: a user id the firewall holds
  // that is no longer a member shows as a former member, not as whoever that account is now.
  const userIds = [...new Set(access.devices.map((d) => d.userId))];
  const members = userIds.length
    ? await db
        .select({ userId: member.userId, name: user.name })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(and(eq(member.organizationId, organizationId), inArray(member.userId, userIds)))
    : [];
  const names = new Map(members.map((m) => [m.userId, m.name]));

  const browsers: BrowserRow[] = access.devices.map((d) => ({
    deviceId: d.deviceId,
    label: d.label,
    memberName: names.get(d.userId) ?? null,
    email: d.email,
    isYou: d.userId === actor.userId,
    // A row stored from a PR 5 firewall may still say "migration".
    via: d.via === "code" ? "code" : "tofu",
    createdAt: d.createdAt,
    lastUsedAt: d.lastUsedAt,
    listed: d.listed,
    removing: removing.has(d.deviceId) || signingOutAll,
  }));

  return {
    state: "ok",
    firewallAnswering,
    freeWindow: access.freeWindow,
    agentsWithoutChecks: agents.filter((a) => !a.software?.features?.includes("open_v1")).map((a) => a.name),
    browsers,
    total: access.deviceCount,
    signingOutAll,
    canManage,
    reportedAt: access.at,
  };
}

async function requireReportingFirewall(organizationId: string) {
  const firewall = await firewallOf(organizationId);
  if (!firewall) throw new ORPCError("PRECONDITION_FAILED", { message: "This organization has no firewall." });
  if (!firewall.access?.open) throw new ORPCError("PRECONDITION_FAILED", { message: "Update your firewall to manage browsers." });
  return firewall;
}

export async function runRevokeBrowser(organizationId: string, actor: Actor, deviceId: string): Promise<{ ok: true }> {
  assertCanManage(actor.memberRole);
  const firewall = await requireReportingFirewall(organizationId);
  const device = firewall.access?.devices.find((d) => d.deviceId === deviceId);
  await queueFirewallCommand({ organizationId, mitmVmId: firewall.id, action: "access.revoke", payload: { deviceIds: [deviceId] }, requestedByUserId: actor.userId });
  await emit({
    type: "access.browser.revoke",
    organizationId,
    actorUserId: actor.userId,
    payload: { deviceId, label: device?.label ?? null, email: device?.email ?? null },
  });
  return { ok: true };
}

export async function runSignOutAllBrowsers(organizationId: string, actor: Actor): Promise<{ ok: true }> {
  assertCanManage(actor.memberRole);
  const firewall = await requireReportingFirewall(organizationId);
  await queueFirewallCommand({ organizationId, mitmVmId: firewall.id, action: "access.revoke_all", payload: {}, requestedByUserId: actor.userId });
  await emit({ type: "access.browser.revoke_all", organizationId, actorUserId: actor.userId, payload: { count: firewall.access?.deviceCount ?? 0 } });
  return { ok: true };
}
