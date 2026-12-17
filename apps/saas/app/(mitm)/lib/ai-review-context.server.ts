import "server-only";
import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { channelConnection } from "@/lib/db/schema/channels";
import { connectorAssignment, connectorConnection } from "@/lib/db/schema/connectors";
import { mcpServer, mcpServerAssignment } from "@/lib/db/schema/mcp-servers";
import { googleAccount, googleAssignment } from "@/lib/db/schema/google";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { agentLlmBinding, llmCredential } from "@/lib/db/schema/llm";
import { egressRule } from "@/lib/db/schema/mitm";
import { driveAssignment } from "@/lib/db/schema/drive";
import { loadManagedEgressRules } from "./managed-egress.server";

/**
 * What each agent is set up to reach, for AI Log Review (docs/plans/ai-log-review-agent.md, stage
 * 1): its integrations, its own model, and the hosts its integrations, its model and the
 * organization's Allow rules reach. The firewall copies an agent's entry into the review's state as
 * `agent_context`, so ordinary use of what the owner set up is not raised as a finding. The
 * investigating agent reads the same thing (`agent_setup`).
 *
 * Kinds and short names only, never account names or labels: the firewall refuses anything but
 * short tokens and host patterns (`cc_llm::AgentContext`).
 */

/** Mirrored in `cc_llm::AGENT_CONTEXT_MAX`, `AGENT_HOSTS_MAX`, `AGENT_INTEGRATIONS_MAX`. */
export const AI_AGENT_CONTEXT_MAX = 100;
export const AI_AGENT_HOSTS_MAX = 60;
export const AI_AGENT_INTEGRATIONS_MAX = 40;

export type AgentContext = {
  vm_id: string;
  integrations: string[];
  model?: { provider: string; model: string };
  expected_hosts: string[];
};

/** `[a-z0-9:_./-]`, at most 64, as the firewall takes them. */
export function token(s: string): string | null {
  const t = s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:_./-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return t ? t : null;
}

/** A host or a `*.` pattern the firewall takes, lower case, or null. */
export function hostPattern(s: string | null | undefined): string | null {
  if (!s) return null;
  const h = s.trim().toLowerCase();
  const rest = h.startsWith("*.") ? h.slice(2) : h;
  return rest && h.length <= 253 && /^[a-z0-9.\-_:[\]]+$/.test(rest) ? h : null;
}

function hostOfUrl(url: string): string | null {
  try {
    return hostPattern(new URL(url).hostname);
  } catch {
    return null;
  }
}

/** `anthropic/claude-haiku-4.5` → provider and model; an OpenClaw ref keeps its first part as the provider. */
function splitModel(ref: string, credentialProvider: string | null): { provider: string; model: string } | null {
  const i = ref.indexOf("/");
  const provider = token(credentialProvider ?? (i > 0 ? ref.slice(0, i) : ""));
  const model = token(i > 0 ? ref.slice(i + 1) : ref);
  return provider && model ? { provider, model } : null;
}

class Entry {
  integrations: string[] = [];
  hosts: string[] = [];
  model?: { provider: string; model: string };
  addIntegration(s: string | null) {
    if (s && !this.integrations.includes(s) && this.integrations.length < AI_AGENT_INTEGRATIONS_MAX) this.integrations.push(s);
  }
  addHost(h: string | null) {
    if (h && !this.hosts.includes(h) && this.hosts.length < AI_AGENT_HOSTS_MAX) this.hosts.push(h);
  }
}

/** Every agent's context (or only these agents'), in the order of the agents' creation. Empty when the org has no agent. */
export async function firewallAgentContext(organizationId: string, only?: readonly string[]): Promise<AgentContext[]> {
  const agents = await db
    .select({ id: vm.id })
    .from(vm)
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), only ? inArray(vm.id, only.length ? [...only] : [""]) : undefined))
    .orderBy(vm.createdAt)
    .limit(AI_AGENT_CONTEXT_MAX);
  if (agents.length === 0) return [];
  const ids = agents.map((a) => a.id);
  const [channels, connectors, mcp, google, inboxes, bindings, rules, managed, drives] = await Promise.all([
    db
      .select({ vmId: channelConnection.vmId, type: channelConnection.type })
      .from(channelConnection)
      .where(and(eq(channelConnection.organizationId, organizationId), inArray(channelConnection.state, ["pending", "active"]), inArray(channelConnection.vmId, ids))),
    db
      .select({ vmId: connectorAssignment.vmId, service: connectorConnection.service })
      .from(connectorAssignment)
      .innerJoin(connectorConnection, eq(connectorConnection.id, connectorAssignment.connectionId))
      .where(and(eq(connectorAssignment.organizationId, organizationId), ne(connectorAssignment.state, "removed"), inArray(connectorAssignment.vmId, ids))),
    db
      .select({ vmId: mcpServerAssignment.vmId, name: mcpServer.name, url: mcpServer.url })
      .from(mcpServerAssignment)
      .innerJoin(mcpServer, eq(mcpServer.id, mcpServerAssignment.serverId))
      .where(and(eq(mcpServerAssignment.organizationId, organizationId), ne(mcpServerAssignment.state, "removed"), inArray(mcpServerAssignment.vmId, ids))),
    db
      .select({ vmId: googleAssignment.vmId, services: googleAccount.services })
      .from(googleAssignment)
      .innerJoin(googleAccount, eq(googleAccount.id, googleAssignment.accountId))
      .where(and(eq(googleAssignment.organizationId, organizationId), eq(googleAccount.state, "active"), inArray(googleAssignment.vmId, ids))),
    db
      .select({ vmId: agentmailInbox.vmId })
      .from(agentmailInbox)
      .where(and(eq(agentmailInbox.organizationId, organizationId), eq(agentmailInbox.status, "active"), inArray(agentmailInbox.vmId, ids))),
    db
      .select({ vmId: agentLlmBinding.vmId, model: agentLlmBinding.model, role: agentLlmBinding.role, provider: llmCredential.provider })
      .from(agentLlmBinding)
      .leftJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
      .where(and(eq(agentLlmBinding.organizationId, organizationId), inArray(agentLlmBinding.vmId, ids))),
    db
      .select({ vmId: egressRule.vmId, matchDomain: egressRule.matchDomain })
      .from(egressRule)
      .where(and(eq(egressRule.organizationId, organizationId), eq(egressRule.effect, "allow"), eq(egressRule.enabled, true))),
    loadManagedEgressRules(organizationId),
    db
      .selectDistinct({ vmId: driveAssignment.vmId })
      .from(driveAssignment)
      .where(and(eq(driveAssignment.organizationId, organizationId), inArray(driveAssignment.vmId, ids))),
  ]);

  const byVm = new Map(ids.map((id) => [id, new Entry()]));
  const each = (vmId: string | null, f: (e: Entry) => void) => {
    if (vmId === null) byVm.forEach(f);
    else {
      const e = byVm.get(vmId);
      if (e) f(e);
    }
  };
  // The model first: its hosts are the ones an agent talks to most.
  for (const b of bindings.sort((a, b) => (a.role === "primary" ? -1 : 0) - (b.role === "primary" ? -1 : 0))) {
    const e = b.vmId ? byVm.get(b.vmId) : undefined;
    if (e && !e.model) e.model = splitModel(b.model, b.provider) ?? undefined;
  }
  for (const r of managed) each(r.vmId, (e) => e.addHost(hostPattern(r.matchDomain)));
  for (const c of channels) each(c.vmId, (e) => e.addIntegration(token(c.type)));
  for (const g of google) each(g.vmId, (e) => g.services.forEach((s) => e.addIntegration(token(`google:${s}`))));
  for (const i of inboxes) each(i.vmId, (e) => e.addIntegration("agentmail"));
  // Drive folders: the integration only. Its host (www.googleapis.com) is not listed: it also
  // serves Google's other APIs and Drive's sharing, and a host here cannot carry a path. The
  // investigation names rclone's own requests (known-infra.ts).
  for (const d of drives) each(d.vmId, (e) => e.addIntegration("google:drive-folders"));
  for (const c of connectors) each(c.vmId, (e) => e.addIntegration(token(`connector:${c.service}`)));
  for (const m of mcp)
    each(m.vmId, (e) => {
      e.addIntegration(token(`mcp:${m.name}`));
      e.addHost(hostOfUrl(m.url));
    });
  for (const r of rules) each(r.vmId, (e) => e.addHost(hostPattern(r.matchDomain)));

  return ids.map((id) => {
    const e = byVm.get(id)!;
    return { vm_id: id, integrations: e.integrations, ...(e.model ? { model: e.model } : {}), expected_hosts: e.hosts };
  });
}
