import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { llmCredential } from "@/lib/db/schema/llm";
import { channelConnection } from "@/lib/db/schema/channels";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { googleAccount, googleAssignment } from "@/lib/db/schema/google";
import { managedEgressRules, managedEgressSource, type ManagedEgressRule } from "@controlclaw/console-ui/lib/managed-egress";
import type { EgressRuleListItem } from "./egress.schema";

/**
 * The site rules ControlClaw adds by itself for what an organization set up (`managed-egress.ts`):
 * a model provider key or sign-in, for every agent, until it is removed (a key being replaced is
 * `pending` again and keeps its rule); a channel being connected or connected to an agent, an active
 * AgentMail inbox on an agent, or a Google account with Gmail given to an agent, for that agent. They
 * are not rows: they are made from those settings each time the firewall or a page reads the rules,
 * in one query, so they come and go with them and nobody can change them. Ids start with `managed:`.
 */
export async function loadManagedEgressRules(organizationId: string): Promise<ManagedEgressRule[]> {
  const res = await db.execute<{ key: string; vm_id: string | null }>(sql`
    select ${llmCredential.provider}::text as key, null::text as vm_id from ${llmCredential}
      where ${llmCredential.organizationId} = ${organizationId} and ${llmCredential.state} <> 'removed'
    union
    select ${channelConnection.type}::text, ${channelConnection.vmId} from ${channelConnection}
      where ${channelConnection.organizationId} = ${organizationId} and ${channelConnection.state} in ('pending', 'active')
        and ${channelConnection.vmId} is not null
    union
    select 'agentmail', ${agentmailInbox.vmId} from ${agentmailInbox}
      where ${agentmailInbox.organizationId} = ${organizationId} and ${agentmailInbox.status} = 'active'
        and ${agentmailInbox.vmId} is not null
    union
    select 'gmail', ${googleAssignment.vmId} from ${googleAssignment}
      join ${googleAccount} on ${googleAccount.id} = ${googleAssignment.accountId}
      where ${googleAssignment.organizationId} = ${organizationId} and ${googleAccount.state} = 'active'
        and 'gmail' = any(${googleAccount.services})
  `);
  const out = new Map<string, ManagedEgressRule>();
  for (const w of res.rows) {
    const s = managedEgressSource(w.key);
    if (!s) continue;
    for (const r of managedEgressRules(s, w.vm_id)) out.set(r.id, r);
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** A managed rule as the pages and the MCP list it: always on, allow, inspected. */
export function managedRuleListItem(r: ManagedEgressRule): EgressRuleListItem {
  const epoch = new Date(0).toISOString();
  return {
    id: r.id,
    name: r.name,
    matchDomain: r.matchDomain,
    matchPath: r.matchPath,
    matchMethod: null,
    matchPort: null,
    effect: "allow",
    exit: "firewall",
    exitCountry: null,
    priority: r.priority,
    enabled: true,
    vmId: r.vmId,
    aiReview: false,
    aiPolicy: null,
    createdAt: epoch,
    updatedAt: epoch,
    managed: r.managed,
  };
}

/** A managed rule in the form the firewall reads (`/api/vm-agent/egress-rules`). */
export function managedRuleForFirewall(r: ManagedEgressRule) {
  return {
    id: r.id,
    name: r.name,
    match_domain: r.matchDomain,
    ...(r.matchPath ? { match_path: r.matchPath } : {}),
    ...(r.vmId ? { vm_id: r.vmId } : {}),
    effect: "allow" as const,
    priority: r.priority,
    managed: r.managed,
  };
}
