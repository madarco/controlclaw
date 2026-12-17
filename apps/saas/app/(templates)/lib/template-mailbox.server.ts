import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { emailChange, emailRulesSnapshot } from "@/app/(email)/lib/email-rules.schema";
import { mailboxMode, OUTBOUND_RANK, refreshEmailRules, type OutboundModeName } from "@/app/(email)/lib/email-rules.server";
import { queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { recordTemplateSettingMade } from "./apply-grant.server";
import { templateOf } from "./system-templates";
import { mergeTemplateMetadata, settingSteps } from "./template-run.server";

/**
 * A template's mailbox step for an agent that had no mailbox when the template ran. An owner
 * confirmed the step at Create; the server makes it when the mailbox appears, with the same
 * narrowing a template run uses, so a mailbox added later is not left on the organization's looser
 * mode.
 *
 * All of this is called from the firewall's heartbeat, and the heartbeat's own response is the only
 * way a command reaches the firewall. So nothing here waits for the firewall: each step queues a
 * command and returns, and the next step runs when that command's result arrives in a later beat.
 *
 *   new inbox seen  -> queue `email.read`
 *   its result      -> already strict enough: recorded. Otherwise queue `email.propose` (narrowing)
 *   its result      -> applied: recorded. Held for a code (the rules changed in between): cancelled.
 */

const CHANGE_WAIT_MS = 10 * 60_000;
const MODES: readonly string[] = ["listed", "ask", "block"];

/** The mailbox steps of an agent's template that were confirmed and never made. */
function waitingSteps(metadata: VmConfigMetadata | null | undefined): Array<{ id: string; mode: OutboundModeName }> {
  if (!metadata?.templateApply || !metadata.template) return [];
  const confirmed = new Set(metadata.templateSettingsConfirmed ?? []);
  const made = new Set(metadata.templateSettingsMade ?? []);
  return settingSteps(templateOf(metadata, metadata.template))
    .filter((s) => s.setting.tool === "email_set_agent_outbound" && confirmed.has(s.id) && !made.has(s.id) && MODES.includes(String(s.setting.values.mode)))
    .map((s) => ({ id: s.id, mode: s.setting.values.mode as OutboundModeName }));
}

const templatedAgents = (organizationId: string) =>
  db
    .select({ id: vm.id, metadata: vmConfig.metadata })
    .from(vm)
    .innerJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), sql`${vmConfig.metadata}->>'templateApply' = 'true'`))
    .limit(500);

/** Inboxes the heartbeat has just seen for the first time: ask for the rules if a step waits on one of them. */
export async function templateMailboxesAdded(organizationId: string, vmIds: string[]): Promise<void> {
  if (!vmIds.length) return;
  const agents = await templatedAgents(organizationId);
  if (agents.some((a) => vmIds.includes(a.id) && waitingSteps(a.metadata).length)) await refreshEmailRules(organizationId);
}

/** The firewall answered an email command. Never throws: a template must not break the heartbeat. */
export async function onEmailCommandResult(box: { id: string; organizationId: string }, row: FirewallCommandRow): Promise<void> {
  try {
    if (row.action === "email.read") {
      const parsed = emailRulesSnapshot.safeParse(row.result?.data);
      if (parsed.success) await narrowWaitingMailboxes(box, parsed.data.rules);
    } else if (row.action === "email.propose") await settleMailboxChange(box, row);
  } catch (error) {
    console.error("[templates] mailbox step could not be handled", { organizationId: box.organizationId, error });
  }
}

async function narrowWaitingMailboxes(box: { id: string; organizationId: string }, rules: Parameters<typeof mailboxMode>[0]): Promise<void> {
  const agents = (await templatedAgents(box.organizationId)).filter((a) => waitingSteps(a.metadata).length);
  if (!agents.length) return;
  const inboxes = await db.select({ vmId: agentmailInbox.vmId, address: agentmailInbox.address }).from(agentmailInbox).where(eq(agentmailInbox.organizationId, box.organizationId)).limit(1000);
  for (const agent of agents) {
    const address = inboxes.find((i) => i.vmId === agent.id)?.address;
    const asked = agent.metadata?.templateMailboxChange;
    // One change at a time per agent; one that never came back is forgotten after ten minutes.
    if (!address || !agent.metadata?.template || (asked && Date.now() - new Date(asked.at).getTime() < CHANGE_WAIT_MS)) continue;
    const mailbox = `agentmail:${address.toLowerCase()}`;
    const [step] = waitingSteps(agent.metadata);
    if (OUTBOUND_RANK[mailboxMode(rules, mailbox)] <= OUTBOUND_RANK[step.mode]) {
      await recordTemplateSettingMade({ id: agent.id, name: "", organizationId: box.organizationId }, agent.metadata.template, step.id);
      continue;
    }
    // Narrowing only, so the firewall applies it without a code.
    const change = emailChange.parse({ action: "set_mailbox_mode", mailbox, mode: step.mode });
    const command = await queueFirewallCommand({ organizationId: box.organizationId, mitmVmId: box.id, action: "email.propose", payload: { change, changeId: cuid() } });
    await mergeTemplateMetadata(agent.id, { templateMailboxChange: { commandId: command.id, stepId: step.id, at: new Date().toISOString() } });
  }
}

async function settleMailboxChange(box: { id: string; organizationId: string }, row: FirewallCommandRow): Promise<void> {
  const [agent] = await db
    .select({ id: vm.id, metadata: vmConfig.metadata })
    .from(vm)
    .innerJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, box.organizationId), sql`${vmConfig.metadata}->'templateMailboxChange'->>'commandId' = ${row.id}`))
    .limit(1);
  const asked = agent?.metadata?.templateMailboxChange;
  if (!agent || !asked || !agent.metadata?.template) return;
  if (row.result?.status === "awaiting_code") {
    // The rules changed between the read and the change, so it would now widen. Taken back: no
    // code is left waiting for something nobody asked a person to confirm.
    await queueFirewallCommand({ organizationId: box.organizationId, mitmVmId: box.id, action: "email.cancel", payload: { changeId: row.payload.changeId } });
  } else if (row.result?.ok === true) {
    await recordTemplateSettingMade({ id: agent.id, name: "", organizationId: box.organizationId }, agent.metadata.template, asked.stepId);
  }
  await mergeTemplateMetadata(agent.id, {}, ["templateMailboxChange"]);
}
