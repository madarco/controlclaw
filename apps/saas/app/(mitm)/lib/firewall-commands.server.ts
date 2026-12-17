import { maskPhoneMetadata } from "@/lib/firewall/phone-activity";
import { CONTAINER_SENT_VIA, containerCode } from "@controlclaw/console-ui/lib/container-code";
import { isSelfHosted } from "@/lib/runtime-env";
import "server-only";
import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { currentMcpVia } from "@/lib/mcp/call-context";
import { firewallCommand, vm, type FirewallCommandResult } from "@/lib/db/schema/vm";
import { decryptSecret, encryptSecret } from "@/lib/secrets-crypto";
import { FIREWALL_COMMAND_STALE_MS, SERVICE_ACTIONS } from "./firewall.schema";

/**
 * The queue behind the firewall control channel. The control plane cannot reach the org's mitm
 * box, so commands wait here until the box heartbeats (`POST /api/vm-agent/firewall`) and takes
 * the oldest queued one with it. Service commands (start / stop / restart of the proxy) and
 * channel commands (`channels.*`) share the queue; the heartbeat settles their results.
 *
 * A secret riding along (a bot token, a confirmation code) is stored only as ciphertext and is
 * decrypted into the hand-out response in the same update that wipes it from the row, so the
 * database holds it for seconds and never after the firewall has it.
 */

export type FirewallCommandRow = typeof firewallCommand.$inferSelect;

export class FirewallCommandConflict extends Error {}

export async function findOrgMitmBox(organizationId: string) {
  return db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), sql`${vm.status} <> 'deleting'`),
  });
}

export function commandIsStale(row: Pick<FirewallCommandRow, "createdAt">, now: Date): boolean {
  return now.getTime() - row.createdAt.getTime() > FIREWALL_COMMAND_STALE_MS;
}

/** Mark queued/sent rows older than the stale window as expired. Returns how many. */
export async function expireStaleCommands(mitmVmId: string, now: Date): Promise<number> {
  const before = new Date(now.getTime() - FIREWALL_COMMAND_STALE_MS);
  const rows = await db
    .update(firewallCommand)
    .set({ status: "expired", payloadCiphertext: null })
    .where(
      and(
        eq(firewallCommand.mitmVmId, mitmVmId),
        inArray(firewallCommand.status, ["queued", "sent"]),
        lt(firewallCommand.createdAt, before),
      ),
    )
    .returning({ id: firewallCommand.id });
  return rows.length;
}

/**
 * Whether a command the firewall was supposed to take has waited too long, and what to tell the
 * person. Null while it is still within the window.
 *
 * The window runs from the moment the command was queued, never from the change that owns it: a
 * change can legitimately sit for minutes before it is queued (a ChatGPT device login waits for
 * the person to approve at OpenAI), and measuring from the change's own creation spent the
 * firewall's two minutes on the person's time. `fallback` is used when there is no command row at
 * all — nothing was ever queued, so the change's own timestamp is all there is.
 */
export async function staleCommandMessage(commandId: string | null, fallback: Date, now: Date): Promise<string | null> {
  const command = commandId
    ? await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId), columns: { createdAt: true, sentAt: true } })
    : null;
  const since = command?.sentAt ?? command?.createdAt ?? fallback;
  if (now.getTime() - since.getTime() <= FIREWALL_COMMAND_STALE_MS) return null;
  // Taken but never answered is a different failure from never taken; say which.
  return command?.sentAt ? "Your firewall took this but never reported back. Try again." : "Your firewall never picked this up. Try again.";
}

/**
 * The same list, without expiring anything first. For read paths: `listOpenCommands` starts with
 * `expireStaleCommands`, which is a write, and a console page that polls every few seconds should
 * not be issuing one on every poll just to show what is in flight.
 *
 * The cost is that a command which has just gone stale still reads as open here for as long as it
 * takes something else to expire it. That is the right trade for a spinner: the write paths all
 * use `listOpenCommands` and settle it there.
 */
export async function readOpenCommands(mitmVmId: string): Promise<FirewallCommandRow[]> {
  return db.query.firewallCommand.findMany({
    where: and(eq(firewallCommand.mitmVmId, mitmVmId), inArray(firewallCommand.status, ["queued", "sent"])),
    orderBy: [asc(firewallCommand.createdAt)],
  });
}

/** Queued or sent (not yet settled, not yet stale) commands for the box, oldest first. */
export async function listOpenCommands(mitmVmId: string, now: Date): Promise<FirewallCommandRow[]> {
  await expireStaleCommands(mitmVmId, now);
  return db.query.firewallCommand.findMany({
    where: and(eq(firewallCommand.mitmVmId, mitmVmId), inArray(firewallCommand.status, ["queued", "sent"])),
    orderBy: [asc(firewallCommand.createdAt)],
  });
}

/**
 * A command queued by an MCP tool carries `requestedVia`, so the firewall can add "Requested
 * through <app>" to the code message it writes (docs/plans/controlplane-mcp.md §4.3). Advice only:
 * the firewall's own summary is what the person confirms.
 */
function withRequestedVia(payload: Record<string, unknown>): Record<string, unknown> {
  const via = currentMcpVia();
  return via ? { ...payload, requestedVia: { kind: "mcp", client: via.client } } : payload;
}

export async function queueFirewallCommand(opts: {
  organizationId: string;
  mitmVmId: string;
  action: string;
  payload?: Record<string, unknown>;
  /** Merged into the payload at hand-out; stored encrypted until then. */
  secret?: Record<string, unknown>;
  requestedByUserId?: string | null;
  /** Service commands: refuse while another service command is open (one at a time). */
  exclusive?: boolean;
  now?: Date;
  /** The command's id, when the caller has to record it before the command exists. */
  id?: string;
}): Promise<{ id: string }> {
  const now = opts.now ?? new Date();
  const id = opts.id ?? cuid();
  const values = {
    id,
    organizationId: opts.organizationId,
    mitmVmId: opts.mitmVmId,
    action: opts.action,
    payload: withRequestedVia(opts.payload ?? {}),
    payloadCiphertext: opts.secret ? JSON.stringify(encryptSecret(JSON.stringify(opts.secret))) : null,
    requestedByUserId: opts.requestedByUserId ?? null,
    createdAt: now,
  };
  if (!opts.exclusive) {
    await db.insert(firewallCommand).values(values);
    return { id };
  }
  // One service command at a time: the check and the insert happen under a row lock on the box,
  // so two overlapping requests cannot both pass the check.
  await db.transaction(async (tx) => {
    await tx.execute(sql`select id from ${vm} where ${vm.id} = ${opts.mitmVmId} for update`);
    const before = new Date(now.getTime() - FIREWALL_COMMAND_STALE_MS);
    await tx
      .update(firewallCommand)
      .set({ status: "expired", payloadCiphertext: null })
      .where(
        and(
          eq(firewallCommand.mitmVmId, opts.mitmVmId),
          inArray(firewallCommand.status, ["queued", "sent"]),
          lt(firewallCommand.createdAt, before),
        ),
      );
    const open = await tx.query.firewallCommand.findFirst({
      where: and(
        eq(firewallCommand.mitmVmId, opts.mitmVmId),
        inArray(firewallCommand.status, ["queued", "sent"]),
        inArray(firewallCommand.action, [...SERVICE_ACTIONS]),
      ),
      columns: { id: true },
    });
    if (open) throw new FirewallCommandConflict("A command is already in progress. Wait for it to finish.");
    await tx.insert(firewallCommand).values(values);
  });
  return { id };
}

export type FirewallCommandHandout = { id: string; action: string; payload: Record<string, unknown> };

/**
 * Hand the oldest queued command to the box: mark it sent and wipe its ciphertext in one update,
 * then return the payload with the secret part merged in. Null when nothing is queued.
 */
export async function handoutNextCommand(mitmVmId: string, now: Date, opts: { only?: readonly string[] } = {}): Promise<FirewallCommandHandout | null> {
  await expireStaleCommands(mitmVmId, now);
  const next = await db.query.firewallCommand.findFirst({
    where: and(
      eq(firewallCommand.mitmVmId, mitmVmId),
      eq(firewallCommand.status, "queued"),
      // `only`: an adopted firewall past paid time is handed nothing but these (byoc.md §12).
      ...(opts.only ? [inArray(firewallCommand.action, [...opts.only])] : []),
    ),
    orderBy: [asc(firewallCommand.createdAt)],
  });
  if (!next) return null;
  const [taken] = await db
    .update(firewallCommand)
    .set({ status: "sent", sentAt: now, payloadCiphertext: null })
    .where(and(eq(firewallCommand.id, next.id), eq(firewallCommand.status, "queued")))
    .returning({ id: firewallCommand.id });
  if (!taken) return null; // another beat took it
  let secret: Record<string, unknown> = {};
  if (next.payloadCiphertext) {
    try {
      secret = JSON.parse(decryptSecret(JSON.parse(next.payloadCiphertext))) as Record<string, unknown>;
    } catch (error) {
      console.error("[firewall] could not decrypt the command secret", { commandId: next.id, error });
    }
  }
  return { id: next.id, action: next.action, payload: { ...next.payload, ...secret } };
}

export type FirewallResultInput = { command_id: string; ok: boolean; status: string; message?: string; data?: Record<string, unknown> };

/**
 * A firewall that is a container on this console's Docker answers its code to the console
 * (`container:123456`, `lib/container-code.ts`), which confirms with it. The firewall decides that
 * from its own image; the console takes the code only from a firewall it holds the Docker of: a
 * `docker` row on a self-hosted console. From any other firewall the code is dropped before it is
 * stored, so nothing here can confirm with it, and the change waits for a person as it would.
 */
/**
 * A firewall this console holds the Docker of: a `docker` box on a self-hosted console. Its codes go
 * to the console, which confirms with them (`withoutForeignContainerCode`), so nobody gets one.
 */
export function isConsoleContainerFirewall(box: { provider: string }): boolean {
  return isSelfHosted() && box.provider === "docker";
}

export async function withoutForeignContainerCode(mitmVmId: string, result: FirewallCommandResult): Promise<FirewallCommandResult> {
  const sentVia = result.data?.sentVia;
  if (typeof sentVia !== "string" || !containerCode(sentVia)) return result;
  if (isSelfHosted()) {
    const box = await db.query.vm.findFirst({ where: eq(vm.id, mitmVmId), columns: { provider: true } });
    if (box && isConsoleContainerFirewall(box)) return result;
  }
  console.warn("[firewall] a firewall that is not this console's Docker box answered a code; dropped", { mitmVmId });
  return { ...result, data: { ...result.data, sentVia: CONTAINER_SENT_VIA } };
}

/** How long a container firewall's code may stay in a stored answer: its 10 minutes, and a margin. */
export const CONTAINER_CODE_KEPT_MS = 15 * 60_000;

/**
 * A container firewall's code (`container:123456`) leaves the stored answers once it is spent: when
 * the change it confirms is settled (a confirm or a cancel with a final answer, matched by the
 * change id both carry), and in any case once it has expired. Every action, not only the rules':
 * the answer then keeps `container`. Called after each settled result of the box.
 */
export async function scrubSpentContainerCodes(mitmVmId: string, settled: Pick<FirewallCommandRow, "action" | "payload" | "result">, now = new Date()): Promise<void> {
  const hasCode = sql`(${firewallCommand.result}->'data'->>'sentVia') ~ '^container:[0-9]{6}$'`;
  const scrubbed = sql`jsonb_set(${firewallCommand.result}, '{data,sentVia}', ${JSON.stringify(CONTAINER_SENT_VIA)}::jsonb)`;
  const changeId = typeof settled.payload?.changeId === "string" ? settled.payload.changeId : null;
  const final = settled.result?.status !== "invalid_code" && settled.result?.status !== "awaiting_code";
  const spent = changeId && final && /\.(confirm|cancel)$/.test(settled.action);
  const before = new Date(now.getTime() - CONTAINER_CODE_KEPT_MS);
  await db
    .update(firewallCommand)
    .set({ result: scrubbed })
    .where(
      and(
        eq(firewallCommand.mitmVmId, mitmVmId),
        hasCode,
        spent ? or(lt(firewallCommand.createdAt, before), sql`${firewallCommand.payload}->>'changeId' = ${changeId}`) : lt(firewallCommand.createdAt, before),
      ),
    );
}

/** Settle a sent command with the box's result. Null when the id is unknown or already settled. */
export async function settleFirewallResult(mitmVmId: string, input: FirewallResultInput): Promise<FirewallCommandRow | null> {
  const command = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.id, input.command_id), eq(firewallCommand.mitmVmId, mitmVmId)),
    columns: { action: true },
  });
  if (!command) return null;
  let result: FirewallCommandResult = {
    ok: input.ok,
    status: input.status,
    message: input.message ?? "",
    ...(input.data ? { data: input.data } : {}),
  };
  if (command.action.startsWith("phone.")) result = maskPhoneMetadata(result);
  result = await withoutForeignContainerCode(mitmVmId, result);
  const [row] = await db
    .update(firewallCommand)
    .set({ status: input.ok ? "done" : "failed", result, payloadCiphertext: null })
    .where(
      and(
        eq(firewallCommand.id, input.command_id),
        eq(firewallCommand.mitmVmId, mitmVmId),
        inArray(firewallCommand.status, ["sent", "queued"]),
      ),
    )
    .returning();
  return row ?? null;
}
