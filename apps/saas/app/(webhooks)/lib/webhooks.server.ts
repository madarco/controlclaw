import { CONTAINER_SENT_VIA, containerCode } from "@controlclaw/console-ui/lib/container-code";
import "server-only";
import { randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { vm } from "@/lib/db/schema/vm";
import {
  webhookChange,
  webhookRegistration,
  type WebhookChangeKind,
  type WebhookCheckKind,
  type WebhookReadiness,
} from "@/lib/db/schema/webhooks";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname, agentPagesOrigin, type HostedBox } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox, queueFirewallCommand, staleCommandMessage, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import {
  GMAIL_WATCH_PATH,
  GMAIL_WATCH_PORT,
  GOOGLE_OIDC_ISSUER,
  HOOK_PORT_MAX,
  HOOK_PORT_MIN,
  type ListWebhooksOutput,
  type RegisterWebhookInput,
  type WebhookChangeView,
  type WebhookCheckInput,
  type WebhookView,
} from "./webhooks.schema";

/**
 * Inbound webhooks, control-plane side (docs/plans/webhooks.md §5).
 *
 * The shape to keep in mind while reading: **this side proposes and revokes; the firewall decides.**
 * A register, a retarget or a change of checks goes out as a `webhook.*` command and comes back
 * only once a person has confirmed it with a code the firewall minted. Nothing here writes a
 * target or a check onto a registration before that, and the HMAC secret never lands in this
 * database at all: it is generated here, handed to the firewall inside the command's encrypted
 * half, shown to the person once, and then exists only on the firewall.
 */

export type Actor = { userId: string; role: MemberRole };

type RegistrationRow = typeof webhookRegistration.$inferSelect;
type ChangeRow = typeof webhookChange.$inferSelect;

/** The one place a change is reported as still open. Matches the partial unique index. */
const OPEN_STATUSES = ["queued", "code_sent"] as const;

function requireManage(actor: Actor): void {
  // The same permission that gates the rest of the Firewall page: a webhook is firewall state.
  if (!hasPermission(actor.role, "manageFirewall")) {
    throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  }
}

/** `hk_` + 128 bits. It is the URL, so it must not be guessable; it is never the only check (§2). */
export function newHookId(): string {
  return `hk_${randomBytes(16).toString("hex")}`;
}

/** The shared secret for an HMAC check. Shown once, then only the firewall has it. */
export function newHookSecret(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * The public URL a provider posts to.
 *
 * Built from the firewall's own hostname, which is why phase 1 had to label firewall boxes: the
 * proxy routes the box's hostname by SNI, and until `cc-role=mitm` was set there was nothing to
 * route to. The suffix is the firewall's own (`vm.domainSuffix`), so a firewall created before
 * T-105 keeps handing out `mitm-*.vm.controlclaw.com` URLs that providers already hold. Null before
 * an organization has a firewall.
 */
export function hookUrl(firewall: HostedBox | null | undefined, hookId: string): string | null {
  if (!firewall) return null;
  return `${agentPagesOrigin(firewall)}/hook/${hookId}`;
}

async function openChange(organizationId: string): Promise<ChangeRow | null> {
  const row = await db.query.webhookChange.findFirst({
    where: and(eq(webhookChange.organizationId, organizationId), inArray(webhookChange.status, [...OPEN_STATUSES])),
    orderBy: desc(webhookChange.createdAt),
  });
  return row ?? null;
}

/**
 * One change at a time for the whole organization.
 *
 * Not a convenience: the firewall holds one pending consent code per scope, so a second proposal
 * would overwrite the first one's code and leave somebody holding a code for something that is no
 * longer what is being asked. The partial unique index is the real gate; this is the friendly error.
 */
async function assertNoOpenChange(organizationId: string): Promise<void> {
  const open = await openChange(organizationId);
  if (open) {
    throw new ORPCError("CONFLICT", {
      message: `Another webhook change is still waiting: “${open.summary}”. Finish or cancel it first.`,
    });
  }
}

async function firewallOrThrow(organizationId: string) {
  const box = await findOrgMitmBox(organizationId);
  if (!box) {
    throw new ORPCError("PRECONDITION_FAILED", {
      message: "This organization has no firewall yet. Create an agent first: the firewall comes with it.",
    });
  }
  return box;
}

/**
 * Turn the console's checks into what the firewall stores, minting the HMAC secret here.
 *
 * The secret is returned separately from the payload so the caller can put it in the command's
 * **encrypted** half and show it to the person once. It is never written to a table.
 */
function buildVerify(checks: WebhookCheckInput[], url: string): { verify: Record<string, unknown>[]; secret: string | null } {
  let secret: string | null = null;
  const verify = checks.map((c) => {
    if (c.kind === "hmac") {
      secret = secret ?? newHookSecret();
      return { ...c, secret };
    }
    // An OIDC audience is the registration's own URL and nothing else. Derived here rather than
    // typed, because a mistyped audience is a check that silently passes somebody else's token.
    return { ...c, audience: url };
  });
  return { verify, secret };
}

// ---- reading ----

export async function runListWebhooks(organizationId: string): Promise<ListWebhooksOutput> {
  const [rows, box, agents] = await Promise.all([
    db.select().from(webhookRegistration).where(eq(webhookRegistration.organizationId, organizationId)).orderBy(desc(webhookRegistration.createdAt)),
    findOrgMitmBox(organizationId),
    db.select({ id: vm.id, name: vm.name, domainSuffix: vm.domainSuffix, transportName: vm.transportName }).from(vm).where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), sql`${vm.status} <> 'deleting'`)),
  ]);

  const names = new Map(agents.map((a) => [a.id, a.name]));
  const counts = await deliveryCounts(organizationId, rows.map((r) => r.id));

  return {
    hooks: rows.map((r): WebhookView => {
      const c = counts.get(r.id);
      return {
        id: r.id,
        name: r.name,
        url: hookUrl(box, r.id),
        targetVmId: r.targetVmId,
        targetAgentName: r.targetVmId ? (names.get(r.targetVmId) ?? null) : null,
        targetPort: r.targetPort,
        targetPath: r.targetPath,
        checks: r.checks,
        maxBodyBytes: r.maxBodyBytes,
        perMinute: r.perMinute,
        enabled: r.enabled,
        readiness: r.readiness,
        deliveredToday: c?.delivered ?? 0,
        refusedToday: c?.refused ?? 0,
        lastDeliveryAt: c?.lastAt ?? null,
        lastRefusalReason: c?.lastRefusal ?? null,
        createdAt: r.createdAt.toISOString(),
      };
    }),
    change: viewChange(await openChange(organizationId)),
    firewallHostname: box?.name ? agentHostname(box) : null,
    agents: agents.map((a) => ({ id: a.id, name: a.name, hostname: agentHostname(a) })),
  };
}

/**
 * What each registration has been doing today, read off the Activity rows the firewall ships.
 *
 * The card says "3 delivered, 1 refused, the signature did not match" rather than only existing,
 * which is the difference between a page you check and a page you trust.
 */
async function deliveryCounts(
  organizationId: string,
  ids: string[],
): Promise<Map<string, { delivered: number; refused: number; lastAt: string | null; lastRefusal: string | null }>> {
  const out = new Map<string, { delivered: number; refused: number; lastAt: string | null; lastRefusal: string | null }>();
  if (ids.length === 0) return out;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await db
    .select({ detail: agentActivity.detail, status: agentActivity.status, occurredAt: agentActivity.occurredAt })
    .from(agentActivity)
    .where(and(eq(agentActivity.organizationId, organizationId), eq(agentActivity.source, "webhook"), gte(agentActivity.occurredAt, since)))
    .orderBy(desc(agentActivity.occurredAt))
    .limit(500);

  for (const r of rows) {
    const hookId = (r.detail as { hookId?: string }).hookId;
    if (!hookId || !ids.includes(hookId)) continue;
    const entry = out.get(hookId) ?? { delivered: 0, refused: 0, lastAt: null, lastRefusal: null };
    if (r.status === "allowed") {
      entry.delivered++;
      entry.lastAt = entry.lastAt ?? r.occurredAt.toISOString();
    } else {
      entry.refused++;
      entry.lastRefusal = entry.lastRefusal ?? ((r.detail as { reason?: string }).reason ?? null);
    }
    out.set(hookId, entry);
  }
  return out;
}

function viewChange(row: ChangeRow | null): WebhookChangeView | null {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    error: row.error,
    revealUrl: null,
    revealSecret: null,
    createdAt: row.createdAt.toISOString(),
    stuck: false,
  };
}

/** One change, for the console's poll loop while it waits on the firewall and then on a person. */
export async function runGetWebhookChange(organizationId: string, changeId: string, now = new Date()): Promise<WebhookChangeView> {
  const row = await db.query.webhookChange.findFirst({ where: and(eq(webhookChange.id, changeId), eq(webhookChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such change." });
  const view = viewChange(row)!;
  // A command the firewall never took is not a refusal and must not read as one: the box may be
  // down, and the person has to be told that rather than that their code was wrong.
  const stale = row.commandId ? await staleCommandMessage(row.commandId, row.createdAt, now) : null;
  return { ...view, stuck: Boolean(stale), error: view.error ?? stale };
}

// ---- proposing ----

async function insertChange(
  organizationId: string,
  actor: Actor,
  input: { kind: WebhookChangeKind; summary: string; registrationId: string | null },
): Promise<string> {
  const id = cuid();
  await db.insert(webhookChange).values({ ...input, id, organizationId, status: "queued", createdByUserId: actor.userId });
  return id;
}

/**
 * Register a webhook.
 *
 * The registration row is written here, but with `readiness: "unknown"` and nothing the firewall
 * has not agreed to: it exists so the console has something to show while the change is open, and
 * it is deleted again if the change never lands. What decides whether a delivery is genuine goes
 * out in the command and comes back confirmed or not at all.
 */
export async function runRegisterWebhook(
  organizationId: string,
  actor: Actor,
  input: RegisterWebhookInput,
): Promise<{ changeId: string; url: string; secret: string | null }> {
  requireManage(actor);
  await assertNoOpenChange(organizationId);
  const box = await firewallOrThrow(organizationId);

  const agent = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.targetVmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
  });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "That agent isn’t in this organization." });

  // Checked here so the console can say why, and again on the firewall and on the agent box. See
  // the note in webhooks.schema.ts: this is the copy nobody trusts.
  if (input.targetPort < HOOK_PORT_MIN || input.targetPort > HOOK_PORT_MAX) {
    throw new ORPCError("BAD_REQUEST", { message: `A delivery may only reach ports ${HOOK_PORT_MIN}–${HOOK_PORT_MAX} on an agent.` });
  }

  const hookId = newHookId();
  const url = hookUrl(box, hookId)!;
  const { verify, secret } = buildVerify(input.checks, url);

  await db.insert(webhookRegistration).values({
    id: hookId,
    organizationId,
    name: input.name,
    targetVmId: agent.id,
    targetPort: input.targetPort,
    targetPath: input.targetPath,
    checks: input.checks.map((c) => c.kind) as WebhookCheckKind[],
    maxBodyBytes: input.maxBodyBytes,
    perMinute: input.perMinute,
    enabled: true,
    readiness: "unknown",
    createdByUserId: actor.userId,
  });

  const summary = `Let “${input.name}” deliver to port ${input.targetPort} on ${agentHostname(agent)}`;
  const changeId = await insertChange(organizationId, actor, { kind: "register", summary, registrationId: hookId });

  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "webhook.propose",
    payload: {
      changeId,
      kind: "register",
      hookId,
      name: input.name,
      target: { vmId: agent.id, hostname: agentHostname(agent), port: input.targetPort, path: input.targetPath },
      maxBodyBytes: input.maxBodyBytes,
      perMinute: input.perMinute,
      ...(input.gmailTopic ? { gmailTopic: input.gmailTopic } : {}),
    },
    // The verify array carries the HMAC secret, so it rides the ENCRYPTED half and is wiped from
    // the row the moment the firewall takes it.
    secret: { verify },
    requestedByUserId: actor.userId,
  });
  await db.update(webhookChange).set({ commandId: command.id }).where(eq(webhookChange.id, changeId));
  await emit({ type: "webhook.proposed", organizationId, actorUserId: actor.userId, payload: { changeId, hookId, summary } });

  return { changeId, url, secret };
}

export async function runRetargetWebhook(
  organizationId: string,
  actor: Actor,
  input: { id: string; targetVmId: string; targetPort: number; targetPath: string },
): Promise<{ changeId: string }> {
  requireManage(actor);
  await assertNoOpenChange(organizationId);
  const box = await firewallOrThrow(organizationId);
  const reg = await registrationOrThrow(organizationId, input.id);
  const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, input.targetVmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")) });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "That agent isn’t in this organization." });
  if (input.targetPort < HOOK_PORT_MIN || input.targetPort > HOOK_PORT_MAX) {
    throw new ORPCError("BAD_REQUEST", { message: `A delivery may only reach ports ${HOOK_PORT_MIN}–${HOOK_PORT_MAX} on an agent.` });
  }

  const summary = `Point “${reg.name}” at port ${input.targetPort} on ${agentHostname(agent)}`;
  const changeId = await insertChange(organizationId, actor, { kind: "retarget", summary, registrationId: reg.id });
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "webhook.propose",
    payload: {
      changeId,
      kind: "retarget",
      hookId: reg.id,
      name: reg.name,
      target: { vmId: agent.id, hostname: agentHostname(agent), port: input.targetPort, path: input.targetPath },
    },
    requestedByUserId: actor.userId,
  });
  await db.update(webhookChange).set({ commandId: command.id }).where(eq(webhookChange.id, changeId));
  return { changeId };
}

export async function runReverifyWebhook(
  organizationId: string,
  actor: Actor,
  input: { id: string; checks: WebhookCheckInput[] },
): Promise<{ changeId: string; secret: string | null }> {
  requireManage(actor);
  await assertNoOpenChange(organizationId);
  const box = await firewallOrThrow(organizationId);
  const reg = await registrationOrThrow(organizationId, input.id);
  const url = hookUrl(box, reg.id)!;
  const { verify, secret } = buildVerify(input.checks, url);

  const summary = `Change how “${reg.name}” checks that a delivery is genuine`;
  const changeId = await insertChange(organizationId, actor, { kind: "reverify", summary, registrationId: reg.id });
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "webhook.propose",
    // `checkKinds` is the display half: kinds only, so the applied change can update the card
    // without the console ever seeing the material behind a check.
    payload: { changeId, kind: "reverify", hookId: reg.id, name: reg.name, checkKinds: input.checks.map((c) => c.kind) },
    secret: { verify },
    requestedByUserId: actor.userId,
  });
  await db.update(webhookChange).set({ commandId: command.id }).where(eq(webhookChange.id, changeId));
  return { changeId, secret };
}

/**
 * Revoke.
 *
 * Deliberately **not** a coded change (§5.3): revocation only ever narrows, and a webhook somebody
 * wants off is an incident that must not wait on a channel being up. The row is deleted here and
 * the next sync drops it from the firewall, which is fail-closed on its own; the `webhook.propose`
 * with kind `forget` is belt and braces so the firewall forgets the secret promptly rather than at
 * the next sync.
 */
export async function runRevokeWebhook(organizationId: string, actor: Actor, id: string): Promise<{ ok: true }> {
  requireManage(actor);
  const reg = await registrationOrThrow(organizationId, id);
  const box = await findOrgMitmBox(organizationId);
  await db.delete(webhookRegistration).where(eq(webhookRegistration.id, reg.id));
  if (box) {
    await queueFirewallCommand({
      organizationId,
      mitmVmId: box.id,
      action: "webhook.forget",
      payload: { hookId: reg.id },
      requestedByUserId: actor.userId,
    }).catch(() => undefined);
  }
  await emit({ type: "webhook.revoked", organizationId, actorUserId: actor.userId, payload: { hookId: reg.id, name: reg.name } });
  return { ok: true };
}

/** Enable or disable. Rides the sync, so no code and no channel (§5.3). */
export async function runSetWebhookEnabled(organizationId: string, actor: Actor, id: string, enabled: boolean): Promise<{ ok: true }> {
  requireManage(actor);
  const reg = await registrationOrThrow(organizationId, id);
  await db.update(webhookRegistration).set({ enabled }).where(eq(webhookRegistration.id, reg.id));
  await emit({
    type: enabled ? "webhook.enabled" : "webhook.disabled",
    organizationId,
    actorUserId: actor.userId,
    payload: { hookId: reg.id, name: reg.name },
  });
  return { ok: true };
}

export async function runConfirmWebhookChange(organizationId: string, actor: Actor, changeId: string, code: string): Promise<{ ok: boolean; message: string }> {
  requireManage(actor);
  const box = await firewallOrThrow(organizationId);
  const change = await db.query.webhookChange.findFirst({ where: and(eq(webhookChange.id, changeId), eq(webhookChange.organizationId, organizationId)) });
  if (!change) return { ok: false, message: "That change is no longer waiting." };
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "webhook.confirm",
    payload: { changeId },
    secret: { code },
    requestedByUserId: actor.userId,
  });
  return { ok: true, message: "Checking that code with your firewall." };
}

export async function runCancelWebhookChange(organizationId: string, actor: Actor, changeId: string): Promise<{ ok: true }> {
  requireManage(actor);
  const box = await findOrgMitmBox(organizationId);
  const change = await db.query.webhookChange.findFirst({ where: and(eq(webhookChange.id, changeId), eq(webhookChange.organizationId, organizationId)) });
  if (change) {
    await db.update(webhookChange).set({ status: "cancelled" }).where(eq(webhookChange.id, change.id));
    // A register that never landed leaves nothing behind: the row existed only to be shown.
    if (change.kind === "register" && change.registrationId) {
      await db.delete(webhookRegistration).where(eq(webhookRegistration.id, change.registrationId));
    }
    if (box) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "webhook.cancel", payload: { changeId }, requestedByUserId: actor.userId }).catch(() => undefined);
  }
  return { ok: true };
}

async function registrationOrThrow(organizationId: string, id: string): Promise<RegistrationRow> {
  const row = await db.query.webhookRegistration.findFirst({ where: and(eq(webhookRegistration.id, id), eq(webhookRegistration.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such webhook." });
  return row;
}

// ---- what the firewall tells us back ----

/** A `webhook.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`. */
export async function onWebhookCommandResult(box: { organizationId: string; id?: string }, row: FirewallCommandRow): Promise<void> {
  const result = row.result;
  if (!result) return;
  const data = (result.data ?? {}) as Record<string, unknown>;
  const changeId = typeof row.payload?.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;

  const change = await db.query.webhookChange.findFirst({ where: eq(webhookChange.id, changeId) });
  if (!change) return;

  // Switch on the STATUS, never on `ok` alone. A wrong digit comes back `ok: false` with
  // `invalid_code` and four attempts left, and treating that as a refusal would delete the
  // registration, the URL and the secret out from under somebody who simply mistyped.
  if (result.status === "invalid_code") {
    const left = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
    await db
      .update(webhookChange)
      .set({
        attemptsLeft: left,
        // Only when the firewall has stopped accepting attempts is the change actually over.
        ...(left !== null && left <= 0 ? { status: "failed" as const, error: "Too many wrong codes. Start again." } : {}),
      })
      .where(eq(webhookChange.id, change.id));
    if (left !== null && left <= 0 && change.kind === "register" && change.registrationId) {
      await db.delete(webhookRegistration).where(eq(webhookRegistration.id, change.registrationId));
    }
    return;
  }

  if (!result.ok) {
    await db.update(webhookChange).set({ status: "failed", error: result.message ?? "The firewall refused that change." }).where(eq(webhookChange.id, change.id));
    // A register that the firewall refused leaves no half-made registration behind.
    if (change.kind === "register" && change.registrationId) {
      await db.delete(webhookRegistration).where(eq(webhookRegistration.id, change.registrationId));
    }
    return;
  }

  if (result.status === "code_sent") {
    // A firewall that is a container on this console's Docker answered its code instead of sending
    // it (lib/container-code.ts): confirmed here at once, as the person who asked. The change row
    // keeps `container`; the command's stored answer keeps the code until it expires.
    const noCode = typeof data.sentVia === "string" ? containerCode(data.sentVia) : null;
    if (noCode && box.id) {
      await queueFirewallCommand({
        organizationId: box.organizationId,
        mitmVmId: box.id,
        action: "webhook.confirm",
        payload: { changeId },
        secret: { code: noCode },
        requestedByUserId: row.requestedByUserId ?? null,
      });
    }
    await db
      .update(webhookChange)
      .set({
        status: "code_sent",
        sentVia: noCode ? CONTAINER_SENT_VIA : typeof data.sentVia === "string" ? data.sentVia : null,
        attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : null,
        expiresAt: typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null,
      })
      .where(eq(webhookChange.id, change.id));
    return;
  }

  if (result.status === "applied") {
    await db.update(webhookChange).set({ status: "applied", tofu: Boolean(row.result?.message?.includes("without a code")) }).where(eq(webhookChange.id, change.id));
    if (change.registrationId) {
      // The display copy catches up only now, on the change the firewall actually applied. A
      // retarget that only flipped `readiness` left the card saying "delivers to <the old agent>"
      // for good, which is the one page somebody reads to check where deliveries go.
      const p = (row.payload ?? {}) as Record<string, unknown>;
      const target = (p.target ?? null) as { vmId?: string; port?: number; path?: string } | null;
      await db
        .update(webhookRegistration)
        .set({
          readiness: "ready",
          ...(change.kind === "retarget" && target
            ? { targetVmId: target.vmId ?? null, targetPort: Number(target.port), targetPath: String(target.path ?? "/") }
            : {}),
          ...(change.kind === "reverify" && Array.isArray(p.checkKinds) ? { checks: p.checkKinds as WebhookCheckKind[] } : {}),
        })
        .where(eq(webhookRegistration.id, change.registrationId));
    }
    await emit({ type: "webhook.applied", organizationId: box.organizationId, payload: { changeId: change.id, summary: change.summary } });
    return;
  }

  if (result.status === "invalid_code") {
    await db.update(webhookChange).set({ attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : null }).where(eq(webhookChange.id, change.id));
  }
}

/**
 * What the beat says about which registrations the firewall can actually serve (§5.2b).
 *
 * A rebuilt firewall holds no secrets, so the console must stop showing those registrations as
 * healthy: their deliveries answer 503 and somebody has to re-enter the secret.
 */
export async function onWebhookInventory(organizationId: string, inventory: Array<{ id: string; ready: boolean }> | undefined): Promise<void> {
  // An ABSENT section means "this box did not say", and is ignored. An EMPTY one means "I hold
  // none", which is exactly the rebuilt firewall this function exists for, so it must not be
  // confused with the first and dropped.
  if (!Array.isArray(inventory)) return;
  const byId = new Map(inventory.map((i) => [i.id, i.ready]));
  const rows = await db.select().from(webhookRegistration).where(eq(webhookRegistration.organizationId, organizationId));
  for (const row of rows) {
    const ready = byId.get(row.id);
    // A registration whose change is still open has not been confirmed yet, so the firewall
    // rightly does not hold it. Badging that "needs its secret again" while somebody is still
    // reading the reveal dialog would be alarming and wrong.
    if (row.readiness === "unknown" && ready !== true) continue;
    const next: WebhookReadiness = ready === undefined ? "unknown" : ready ? "ready" : "needs_setup";
    if (row.readiness !== next) {
      await db.update(webhookRegistration).set({ readiness: next }).where(eq(webhookRegistration.id, row.id));
    }
  }
}

/**
 * The sync payload (§5.2): ids, `enabled`, the name and the limits. Nothing else, ever.
 *
 * The firewall enforces this too; sending only these fields is the second half of the same rule,
 * so a field added to this table later cannot quietly start travelling.
 */
export async function webhookSyncPayload(organizationId: string): Promise<Array<Record<string, unknown>>> {
  const rows = await db.select().from(webhookRegistration).where(eq(webhookRegistration.organizationId, organizationId));
  return (
    rows
      // A row whose change is still open is not a registration yet: the firewall has not agreed to
      // it. Listing it would have the firewall file it as pending and report it not ready, which
      // the console would show as a red badge on a webhook somebody is still in the middle of
      // creating.
      .filter((r) => r.readiness !== "unknown")
      .map((r) => ({ id: r.id, name: r.name, enabled: r.enabled, maxBodyBytes: r.maxBodyBytes, perMinute: r.perMinute }))
  );
}

/**
 * The registration the console offers for a Gmail push.
 *
 * Provider-specific knowledge lives here, on the control plane, and not on the firewall: the
 * firewall only ever learns "an OIDC token from this issuer, for this exact audience".
 */
export function gmailPushDefaults(url: string): { targetPort: number; targetPath: string; checks: WebhookCheckInput[] } {
  return {
    targetPort: GMAIL_WATCH_PORT,
    targetPath: GMAIL_WATCH_PATH,
    checks: [{ kind: "oidc", issuer: GOOGLE_OIDC_ISSUER, audience: url }],
  };
}
