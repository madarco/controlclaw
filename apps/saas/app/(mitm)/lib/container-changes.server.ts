import "server-only";
import { and, desc, eq, sql } from "drizzle-orm";
import { CONTAINER_SENT_VIA, containerCode } from "@controlclaw/console-ui/lib/container-code";
import { db } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { isSelfHosted } from "@/lib/runtime-env";
import type { FirewallCommandRow } from "./firewall-commands.server";

/**
 * The rules and logins a firewall keeps record no Activity row of their own: their state is the
 * firewall's. On a firewall that is a container on this console's Docker a change applies with no
 * code (`lib/container-code.ts`), so nobody's phone saw it either: each one is recorded here, with
 * why no code was needed. Only for those firewalls: the cloud's Activity does not change.
 */
export const CONTAINER_RULE_LABELS: Record<string, string> = {
  "rules.confirm": "Content rules",
  "email.confirm": "Email rules",
  "apps.confirm": "App rules",
  "autoapprove.confirm": "Auto approve rules",
  "logins.confirm": "Website logins",
  "secrets.confirm": "Secrets",
  "auto-update.confirm": "Automatic updates",
};

/**
 * The event a confirmed change of these kinds gets, or null for any other result. A confirm's answer
 * does not say how the change was confirmed: its proposal's answer does (`container:<code>`).
 */
export function containerRuleEvent(
  box: Pick<typeof vm.$inferSelect, "provider">,
  row: Pick<FirewallCommandRow, "action" | "result">,
  proposalSentVia: unknown,
  selfHosted: boolean,
): { label: string } | null {
  const label = CONTAINER_RULE_LABELS[row.action];
  if (!label || !selfHosted || box.provider !== "docker") return null;
  if (!row.result?.ok || row.result.status !== "applied" || !containerCode(typeof proposalSentVia === "string" ? proposalSentVia : null)) return null;
  return { label };
}

export async function onContainerRuleResult(box: typeof vm.$inferSelect, row: FirewallCommandRow): Promise<void> {
  if (!CONTAINER_RULE_LABELS[row.action] || box.provider !== "docker" || !isSelfHosted()) return;
  const changeId = typeof row.payload?.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  // The proposal's answer: what the change was, and how it waited.
  const proposal = await db.query.firewallCommand.findFirst({
    where: and(
      eq(firewallCommand.mitmVmId, box.id),
      eq(firewallCommand.action, row.action.replace(/\.confirm$/, ".propose")),
      sql`${firewallCommand.payload}->>'changeId' = ${changeId}`,
    ),
    orderBy: [desc(firewallCommand.createdAt)],
    columns: { id: true, result: true, payload: true },
  });
  const sentVia = proposal?.result?.data?.sentVia;
  if (!containerCode(typeof sentVia === "string" ? sentVia : null)) return;
  const event = containerRuleEvent(box, row, sentVia, true);
  if (!event) return;
  // Used: the code goes from the stored answer, which keeps `container`.
  if (proposal?.result) {
    await db
      .update(firewallCommand)
      .set({ result: { ...proposal.result, data: { ...proposal.result.data, sentVia: CONTAINER_SENT_VIA } } })
      .where(eq(firewallCommand.id, proposal.id));
  }
  const summary = proposal?.result?.data?.summary ?? changeSummary(proposal?.payload);
  await emit({
    type: "firewall_rules.applied",
    organizationId: box.organizationId,
    actorUserId: row.requestedByUserId ?? null,
    payload: {
      label: event.label,
      changeId,
      ...(typeof summary === "string" && summary ? { summary: summary.slice(0, 300) } : {}),
      sentVia: CONTAINER_SENT_VIA,
    },
  });
}

/**
 * What the change was, from what the console asked for, when the firewall's answer has no summary
 * of its own (the rules modules answer with their snapshot): the rule's or login's name and what was
 * done to it. Names only, never a pattern, a password or a secret's value.
 */
export function changeSummary(payload: unknown): string | null {
  const p = (payload ?? {}) as { change?: { op?: unknown; rule?: { name?: unknown }; id?: unknown; entry?: { value?: unknown } }; action?: unknown; name?: unknown };
  const name = typeof p.change?.rule?.name === "string" ? p.change.rule.name : typeof p.name === "string" ? p.name : null;
  const op = typeof p.change?.op === "string" ? p.change.op : typeof p.action === "string" ? p.action : null;
  const quoted = name ? `“${name.slice(0, 80)}”` : null;
  if (op === "put" || op === "update") return quoted ? `${quoted} saved` : "Saved";
  if (op === "delete" || op === "remove") return quoted ? `${quoted} removed` : "Removed";
  if (op === "move") return quoted ? `${quoted} moved` : "Order changed";
  if (op && /^(add|remove|set)_/.test(op)) {
    const value = typeof p.change?.entry?.value === "string" ? ` ${p.change.entry.value.slice(0, 80)}` : "";
    return `${op.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())}${value}`;
  }
  return quoted;
}
