import "server-only";
import { firewallRunning } from "@/app/(mitm)/lib/firewall-stats.server";
import { readAppRulesOf } from "./app-rules.server";
import { readContentRules } from "./content-rules.server";
import type { AppRule } from "./app-rules.schema";
import type { FirewallRulesView } from "./rule-overview";

/**
 * The firewall's rules for the Firewall page's Most used rules and Security rules section (T-183):
 * the Integrations rules (the Apps / MCP tools split, their lines, the count of rules) and, when asked,
 * the Messages rules. Each read queues a firewall command and waits for its answer, so: nothing is
 * asked of a firewall that is not running, and an answer is shared by the organization's views for
 * 30 seconds, a read in flight included. No answer is not kept: the next refresh asks again.
 */

type Actor = { organizationId: string; userId: string; memberRole?: string | null };

const FRESH_MS = 30_000;
const MAX_ORGS = 500;

type Cache<T> = Map<string, { at: number; read: Promise<T | null> }>;
const appReads: Cache<AppRule[]> = new Map();
const contentReads: Cache<NonNullable<FirewallRulesView["content"]>> = new Map();

function cached<T>(cache: Cache<T>, org: string, read: () => Promise<T | null>): Promise<T | null> {
  const hit = cache.get(org);
  if (hit && Date.now() - hit.at < FRESH_MS) return hit.read;
  const p = read().catch(() => null);
  cache.set(org, { at: Date.now(), read: p });
  void p.then((r) => r === null && cache.get(org)?.read === p && cache.delete(org));
  if (cache.size > MAX_ORGS) cache.delete(cache.keys().next().value!);
  return p;
}

export async function overviewFirewallRules(actor: Actor, withContent: boolean): Promise<FirewallRulesView> {
  if (!(await firewallRunning(actor.organizationId, new Date()))) return { running: false, apps: null, content: null };
  const [apps, content] = await Promise.all([
    cached(appReads, actor.organizationId, async () => (await readAppRulesOf(actor.organizationId, actor.userId)).rules),
    withContent
      ? cached(contentReads, actor.organizationId, async () => {
          const s = await readContentRules(actor);
          return { rules: s.rules, core: s.core.map((c) => ({ id: c.id, name: c.name })) };
        })
      : Promise.resolve(null),
  ]);
  return { running: true, apps, content };
}
