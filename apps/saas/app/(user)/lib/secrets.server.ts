import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import {
  findOrgMitmBox,
  queueFirewallCommand,
  commandIsStale,
} from "@/app/(mitm)/lib/firewall-commands.server";
import {
  secretInput,
  secretSnapshot,
  type SecretInput,
} from "./secrets.schema";
type Actor = {
  organizationId: string;
  userId: string;
  memberRole?: string | null;
};
function allowed(actor: Actor) {
  if (!hasPermission(actor.memberRole as MemberRole, "manageSecretsPage"))
    throw new ORPCError("FORBIDDEN");
}
async function boxFor(actor: Actor) {
  allowed(actor);
  const box = await findOrgMitmBox(actor.organizationId);
  if (!box)
    throw new ORPCError("BAD_REQUEST", {
      message: "Connect a firewall to use secrets.",
    });
  return box;
}
export async function secretAgents(actor: Actor) {
  allowed(actor);
  return db.query.vm.findMany({
    where: and(
      eq(vm.organizationId, actor.organizationId),
      eq(vm.role, "openclaw"),
      ne(vm.status, "deleting"),
    ),
    columns: { id: true, name: true },
  });
}
export async function changeSecret(actor: Actor, raw: SecretInput) {
  const box = await boxFor(actor),
    input = secretInput.parse(raw);
  const agents =
    "vmIds" in input
      ? await db.query.vm.findMany({
          where: and(
            eq(vm.organizationId, actor.organizationId),
            eq(vm.role, "openclaw"),
            ne(vm.status, "deleting"),
          ),
        })
      : [];
  if (
    "vmIds" in input &&
    input.vmIds.some((id) => !agents.some((a) => a.id === id))
  )
    throw new ORPCError("NOT_FOUND");
  const payload: Record<string, unknown> = {
    ...input,
    changeId: cuid(),
    agents: agents
      .filter((a) => "vmIds" in input && input.vmIds.includes(a.id))
      .map((a) => ({ vmId: a.id, hostname: agentHostname(a) })),
  };
  delete payload.value;
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: box.id,
    action: "secrets.propose",
    payload,
    secret: "value" in input ? { secret: { value: input.value } } : undefined,
    requestedByUserId: actor.userId,
  });
  return { changeId: result.id };
}
async function ownedCommand(actor: Actor, id: string) {
  const box = await boxFor(actor);
  const row = await db.query.firewallCommand.findFirst({
    where: and(
      eq(firewallCommand.id, id),
      eq(firewallCommand.organizationId, actor.organizationId),
      eq(firewallCommand.mitmVmId, box.id),
    ),
  });
  if (!row || !row.action.startsWith("secrets."))
    throw new ORPCError("NOT_FOUND");
  return row;
}
export async function secretStatus(actor: Actor, id: string) {
  const row = await ownedCommand(actor, id);
  const parsed = secretSnapshot.safeParse(row.result?.data);
  return {
    changeId: id,
    status:
      row.result?.status ??
      (commandIsStale(row, new Date()) ? "expired" : row.status),
    ok: row.result?.ok ?? null,
    message: row.result?.message || null,
    attemptsLeft:
      typeof row.result?.data?.attemptsLeft === "number"
        ? row.result.data.attemptsLeft
        : null,
    sentVia:
      typeof row.result?.data?.sentVia === "string"
        ? row.result.data.sentVia.replace(/^dev:\d+$/, "dev")
        : null,
    snapshot: parsed.success ? parsed.data : null,
  };
}
export async function confirmSecret(actor: Actor, id: string, code?: string) {
  const row = await ownedCommand(actor, id);
  if (
    row.action !== "secrets.propose" ||
    row.result?.status !== "awaiting_code"
  )
    throw new ORPCError("BAD_REQUEST", {
      message: "This change no longer needs a code. Refresh to see its state.",
    });
  const result = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: row.mitmVmId,
    action: code ? "secrets.confirm" : "secrets.cancel",
    payload: { changeId: row.payload.changeId, name: row.payload.name },
    secret: code ? { code } : undefined,
    requestedByUserId: actor.userId,
  });
  return { changeId: result.id };
}
/**
 * `seconds`: how long to wait for the firewall's answer. The firewall collects a command on its next
 * beat, so this must never be called from inside the handling of a beat: it would wait for an
 * answer that the beat it is holding up carries.
 */
export async function readSecrets(actor: Actor, seconds = 25) {
  const box = await boxFor(actor);
  const command = await queueFirewallCommand({
    organizationId: actor.organizationId,
    mitmVmId: box.id,
    action: "secrets.read",
    requestedByUserId: actor.userId,
  });
  for (let i = 0; i < seconds; i++) {
    const result = await secretStatus(actor, command.id);
    if (result.snapshot) return result.snapshot;
    if (result.ok === false || result.status === "expired") break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ORPCError("TIMEOUT", {
    message: "Your firewall didn’t answer. Start or update it, then refresh.",
  });
}
