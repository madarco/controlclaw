import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { googleAccount } from "@/lib/db/schema/google";
import { connectorConnection } from "@/lib/db/schema/connectors";
import type { NavAlerts } from "../components/console-nav";

/**
 * The sidebar's dots. Runs on every console page, so each check is one indexed lookup that
 * stops at the first row, and none of them reads a box.
 *
 * - Agents, red: an agent whose server failed to build or start (`vm.status = error`).
 * - Integrations, amber: a Google account or an app connection that failed and needs redoing.
 */
export async function loadNavAlerts(organizationId: string): Promise<NavAlerts> {
  const [brokenAgent, brokenGoogle, brokenConnector] = await Promise.all([
    db
      .select({ id: vm.id })
      .from(vm)
      .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), eq(vm.status, "error")))
      .limit(1),
    db
      .select({ id: googleAccount.id })
      .from(googleAccount)
      .where(and(eq(googleAccount.organizationId, organizationId), eq(googleAccount.state, "failed")))
      .limit(1),
    db
      .select({ id: connectorConnection.id })
      .from(connectorConnection)
      .where(and(eq(connectorConnection.organizationId, organizationId), eq(connectorConnection.state, "failed")))
      .limit(1),
  ]);
  const alerts: NavAlerts = {};
  if (brokenAgent.length) alerts.agents = "err";
  if (brokenGoogle.length || brokenConnector.length) alerts.integrations = "warn";
  return alerts;
}
