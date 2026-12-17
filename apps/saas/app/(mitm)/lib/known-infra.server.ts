import "server-only";
import { and, eq, gte, lte, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentTailscale } from "@/lib/db/schema/tailscale";
import { driveAssignment } from "@/lib/db/schema/drive";
import { agentActivity } from "@/lib/db/schema/activity";
import { agentHostname, handleHostname } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox } from "./firewall-commands.server";
import { cached } from "./net-lookup.server";
import { DERP_MAP_URL, FIREWALL_NAMES, firewallName, knownInfra, parseDerpMap, type DerpNode, type KnownInfra } from "./known-infra";
import { bareHost, type HostInfo } from "./net-lookup";

/**
 * Tailscale's DERP map and the agent's Tailscale state, for `knownInfra`. The map is public, so it
 * is kept a day in `net_lookup_cache` for every organization, like the registry answers.
 */

const DAY = 86_400_000;
const MAP_MAX_BYTES = 512 * 1024;

async function fetchDerpMap(): Promise<DerpNode[] | null> {
  const res = await fetch(DERP_MAP_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!res.ok) throw new Error(`DERP map: HTTP ${res.status}`);
  const body = await res.text();
  if (body.length > MAP_MAX_BYTES) throw new Error("DERP map too large");
  const nodes = parseDerpMap(JSON.parse(body));
  return nodes.length ? nodes : null;
}

/** Tailscale's relays; empty when the map could not be fetched. */
export async function derpNodes(get: () => Promise<DerpNode[] | null> = fetchDerpMap): Promise<DerpNode[]> {
  const hit = await cached("tailscale:derpmap", get, DAY);
  return hit.ok ? hit.value : [];
}

/** Whether the agent is on a tailnet (joining counts); null when the finding names no agent. */
export async function tailscaleOn(organizationId: string, vmId: string | null): Promise<boolean | null> {
  if (!vmId) return null;
  const row = await db.query.agentTailscale.findFirst({
    where: and(eq(agentTailscale.organizationId, organizationId), eq(agentTailscale.vmId, vmId)),
    columns: { state: true },
  });
  return !!row && row.state !== "off";
}

/** Whether the agent mounts at least one Google Drive folder; false when the finding names no agent. */
export async function driveOn(organizationId: string, vmId: string | null): Promise<boolean> {
  if (!vmId) return false;
  const row = await db.query.driveAssignment.findFirst({
    where: and(eq(driveAssignment.organizationId, organizationId), eq(driveAssignment.vmId, vmId)),
    columns: { id: true },
  });
  return !!row;
}

/** A matcher for one agent's hosts: what each is, when it is the server's own infrastructure. */
export async function knownInfraFor(organizationId: string, vmId: string | null, deps: { derp?: () => Promise<DerpNode[] | null> } = {}): Promise<(host: string) => KnownInfra | null> {
  const [tailscale, derp, drive, firewall] = await Promise.all([
    tailscaleOn(organizationId, vmId),
    derpNodes(deps.derp),
    driveOn(organizationId, vmId),
    findOrgMitmBox(organizationId).catch(() => null),
  ]);
  const firewallHosts = firewall ? [...new Set([agentHostname(firewall), handleHostname(firewall)])] : [];
  return (host) => knownInfra(host, { tailscale, derp, drive, firewallHosts });
}

/**
 * Which of `hosts` are firewall names this agent's own gates wrote records under in the week around
 * `at`, and nothing else did: a row on the name with the gate's flow-id prefix (`egress:cpm-…`), which
 * only the firewall writes, and no row on it with any other flow id (the agent's own request through
 * the proxy). The firewall resolves names its own way (a tailnet's names, a search domain), so the
 * console's resolver alone proves nothing. Asks the database only about the names that are on the list.
 */
export async function gateNamesSeen(organizationId: string, vmId: string | null, at: Date, hosts: readonly string[]): Promise<Set<string>> {
  const names = [...new Set(hosts.map(bareHost))].filter((h) => FIREWALL_NAMES[h]);
  if (!vmId || names.length === 0) return new Set();
  const week = 7 * 86_400_000;
  const found = await Promise.all(
    names.map(async (host) => {
      const flow = FIREWALL_NAMES[host]!.flow;
      const [r] = await db
        .select({
          gate: sql<boolean>`bool_or(${agentActivity.dedupeKey} like ${`egress:${flow}%`})`,
          other: sql<boolean>`bool_or(${agentActivity.dedupeKey} not like ${`egress:${flow}%`})`,
        })
        .from(agentActivity)
        .where(
          and(
            eq(agentActivity.organizationId, organizationId),
            eq(agentActivity.vmId, vmId),
            eq(agentActivity.source, "egress"),
            gte(agentActivity.occurredAt, new Date(at.getTime() - week)),
            lte(agentActivity.occurredAt, new Date(at.getTime() + week)),
            sql`${agentActivity.detail}->>'host' = ${host}`,
          ),
        );
      return r?.gate && !r.other ? host : null;
    }),
  );
  return new Set(found.filter((h): h is string => h !== null));
}

/**
 * `firewallName` for a looked-up host: only when it has no address and this agent's gate, and nothing
 * else, wrote records under it (`gateNamesSeen`). Every firewall name is a single label, which public
 * DNS answers with an error rather than "no such name", so the gate's records are the proof, not DNS.
 */
export function ownName(info: Pick<HostInfo, "host" | "addresses">, seen: ReadonlySet<string>): KnownInfra | null {
  return firewallName(info.host, info.addresses.length > 0 || !seen.has(bareHost(info.host)));
}

/**
 * What the agent sent through each gate (by its flow prefix) in the let-through rows between `from`
 * and `to`, as the firewall counts it: a row since T-222 says `bytesOut` is what was sent, an older one
 * had the request as `bytesIn`.
 */
export async function gateSentBetween(organizationId: string, vmId: string, from: Date, to: Date): Promise<Map<string, number>> {
  const prefix = sql`split_part(${agentActivity.dedupeKey}, '-', 1)`;
  const rows = await db
    .select({
      prefix: prefix.mapWith(String),
      sent: sql<number>`coalesce(sum(case when (${agentActivity.detail}->>'sizesOutIsSent') = 'true' then (${agentActivity.detail}->>'bytesOut')::float8 else (${agentActivity.detail}->>'bytesIn')::float8 end), 0)::float8`,
    })
    .from(agentActivity)
    .where(
      and(
        eq(agentActivity.organizationId, organizationId),
        eq(agentActivity.vmId, vmId),
        eq(agentActivity.source, "egress"),
        eq(agentActivity.status, "allowed"),
        gte(agentActivity.occurredAt, from),
        lte(agentActivity.occurredAt, to),
        or(...Object.entries(FIREWALL_NAMES).filter(([, n]) => n.flow !== "lgn-").map(([host, n]) => and(sql`${agentActivity.detail}->>'host' = ${host}`, sql`${agentActivity.dedupeKey} like ${`egress:${n.flow}%`}`))),
        sql`coalesce(${agentActivity.detail}->>'ruleId', '') = ''`,
        sql`coalesce(${agentActivity.detail}->>'error', '') = ''`,
        sql`coalesce((${agentActivity.detail}->>'statusCode')::float8, 0) < 400`,
      ),
    )
    .groupBy(prefix);
  // `egress:cpm` → `cpm-`.
  return new Map(rows.map((r) => [`${r.prefix.replace(/^egress:/, "")}-`, Number(r.sent)]));
}
