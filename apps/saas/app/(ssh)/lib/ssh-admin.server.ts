import "server-only";
import * as React from "react";
import { ORPCError } from "@orpc/server";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema/auth";
import { vm } from "@/lib/db/schema/vm";
import { sshGrant } from "@/lib/db/schema/ssh";
import { emit } from "@/lib/events";
import { sendEmail } from "@/lib/email";
import { SupportAccessTemplate } from "@/lib/emails/support-access";
import { decryptSecret } from "@/lib/secrets-crypto";
import type { SystemRole } from "@/lib/system-role";
import { recordAdminAudit } from "@/lib/admin/audit.server";
import { expireIfDue } from "./ssh-access.server";
import { rescueKeyFileName, SSH_ADMIN_PAGE_SIZE, type SshAdminList, type SshAdminRow, type SupportKey } from "./ssh.schema";
import { emailBaseUrl } from "@/lib/org-link";

/**
 * The operator side of rescue shell access (`docs/features/admin-panel.md`).
 *
 * Two things live here, and the second is the one to read carefully.
 *
 * **The list** is every live grant across every organisation, so an operator can see what doors
 * are open right now without going organisation by organisation. It never carries a key.
 *
 * **"Get the key"** hands over the private half once, and doing so is itself an event with three
 * consequences that all happen before the key is returned: an `admin_audit` row, an email to
 * every owner of that organisation, and a customer-visible `ssh.accessed` line on their Activity
 * page. That is the whole argument for this feature being acceptable at all — the customer said
 * yes with a code, and then they are told, by name and to the minute, when we actually used it.
 *
 * System `owner` only. A system `admin` can see the page and not the key, the same split the rest
 * of the panel uses for writes.
 */

export type SshAdminActor = { userId: string; email: string | null; role: SystemRole };

const LISTED = ["queued", "awaiting_code", "open", "closed", "expired", "failed", "cancelled"] as const;

function rowView(r: {
  grant: typeof sshGrant.$inferSelect;
  organizationName: string | null;
  vmName: string | null;
  vmRole: string | null;
  grantedBy: string | null;
  lastReadBy: string | null;
}): SshAdminRow {
  const g = r.grant;
  return {
    id: g.id,
    organizationId: g.organizationId,
    organizationName: r.organizationName,
    vmId: g.vmId,
    vmName: r.vmName,
    boxKind: r.vmRole === "mitm" ? "firewall" : "agent",
    status: g.status,
    summary: g.summary,
    note: g.note,
    grantedBy: r.grantedBy,
    sshUser: g.sshUser,
    host: g.host,
    sudo: g.sudo,
    fingerprint: g.fingerprint,
    openedAt: g.openedAt?.toISOString() ?? null,
    endsAt: g.endsAt?.toISOString() ?? null,
    closedAt: g.closedAt?.toISOString() ?? null,
    hasKey: !!g.privateKey,
    readCount: g.readCount,
    lastReadAt: g.lastReadAt?.toISOString() ?? null,
    lastReadBy: r.lastReadBy,
  };
}

/**
 * Grants across every organisation, newest first. Read-only, so a system `admin` may call it;
 * `canReadKey` is what the page hides the button behind, and `getSupportKey` re-checks it anyway.
 *
 * Every open row is passed through `expireIfDue` first: an operator looking at this page is the
 * most likely person to notice a grant that should already be over, so the page must not be the
 * one place that still shows it as live.
 */
export async function listSupportAccess(role: SystemRole, opts: { page?: number; organizationId?: string } = {}): Promise<SshAdminList> {
  const now = new Date();
  const page = Math.max(1, opts.page ?? 1);
  const conditions = [inArray(sshGrant.status, [...LISTED])];
  if (opts.organizationId) conditions.push(eq(sshGrant.organizationId, opts.organizationId));
  const where = and(...conditions);

  const [rows, [total]] = await Promise.all([
    db
      .select({
        grant: sshGrant,
        organizationName: organization.name,
        vmName: vm.name,
        vmRole: vm.role,
        grantedBy: user.email,
      })
      .from(sshGrant)
      .leftJoin(organization, eq(organization.id, sshGrant.organizationId))
      .leftJoin(vm, eq(vm.id, sshGrant.vmId))
      .leftJoin(user, eq(user.id, sshGrant.requestedByUserId))
      .where(where)
      .orderBy(desc(sshGrant.createdAt))
      .limit(SSH_ADMIN_PAGE_SIZE)
      .offset((page - 1) * SSH_ADMIN_PAGE_SIZE),
    db.select({ value: count() }).from(sshGrant).where(where),
  ]);

  // A second pass for the one column a join cannot reach twice, and the expiry settle. Both are
  // per-row and the page is 25 rows, so this is a handful of queries at worst.
  const out: SshAdminRow[] = [];
  for (const r of rows) {
    const grant = r.grant.status === "open" ? await expireIfDue(r.grant, now) : r.grant;
    const lastReadBy = grant.lastReadByUserId
      ? ((await db.query.user.findFirst({ where: eq(user.id, grant.lastReadByUserId), columns: { email: true } }))?.email ?? null)
      : null;
    out.push(rowView({ ...r, grant, lastReadBy }));
  }

  return { rows: out, total: total?.value ?? 0, page, canReadKey: role === "owner" };
}

/**
 * Hand over the private half of a rescue key, once, and tell everybody.
 *
 * Order matters and is deliberate: the audit row, the customer's event and the owners' email all
 * happen BEFORE the key is returned, so there is no window in which somebody has a key and the
 * record does not exist. Honest about the limit: `recordAdminAudit` and `emit` swallow their own
 * failures on purpose (an action that already happened must still be reported to its caller), and
 * a mail provider that is down costs the email and not the rescue — that case writes a second
 * audit row saying the owners could not be told, which is the thing an operator has to follow up
 * by hand.
 */
export async function getSupportKey(actor: SshAdminActor, input: { grantId: string }): Promise<SupportKey> {
  if (actor.role !== "owner") {
    await recordAdminAudit({
      actor,
      action: "ssh.key_read.denied",
      result: "refused",
      detail: "Only a system owner can take a shell key.",
    });
    throw new ORPCError("FORBIDDEN", { message: "Only a system owner can take a shell key." });
  }

  const now = new Date();
  const found = await db
    .select({ grant: sshGrant, organizationName: organization.name, vmName: vm.name, vmRole: vm.role })
    .from(sshGrant)
    .leftJoin(organization, eq(organization.id, sshGrant.organizationId))
    .leftJoin(vm, eq(vm.id, sshGrant.vmId))
    .where(eq(sshGrant.id, input.grantId))
    .limit(1);
  const row = found[0];
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such grant." });

  const entry = {
    actor,
    action: "ssh.key_read",
    organization: { id: row.grant.organizationId, name: row.organizationName },
    vm: { id: row.grant.vmId, name: row.vmName },
    note: row.grant.note,
  };

  // Settles a grant whose window has passed, which also deletes the key — so this read is
  // refused rather than serving a key for a session the box has already ended.
  const grant = await expireIfDue(row.grant, now);
  if (grant.status !== "open" || !grant.privateKey) {
    await recordAdminAudit({ ...entry, result: "refused", detail: `This grant is ${grant.status}; there is no key to take.` });
    throw new ORPCError("BAD_REQUEST", { message: `This grant is ${grant.status}. There is no key to take.` });
  }

  let privateKey: string;
  try {
    privateKey = decryptSecret(JSON.parse(grant.privateKey) as { ciphertext: string; iv: string; authTag: string });
  } catch (error) {
    await recordAdminAudit({ ...entry, result: "refused", detail: "The stored key couldn’t be unsealed." });
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "The stored key couldn’t be unsealed.", cause: error });
  }

  // Incremented in SQL, not read-modify-write: two operators pressing this at the same moment
  // must both be counted, because the number is shown to the customer as "how often we looked".
  const [counted] = await db
    .update(sshGrant)
    .set({ readCount: sql`${sshGrant.readCount} + 1`, lastReadAt: now, lastReadByUserId: actor.userId })
    .where(eq(sshGrant.id, grant.id))
    .returning({ readCount: sshGrant.readCount });

  const boxKind: "agent" | "firewall" = row.vmRole === "mitm" ? "firewall" : "agent";
  const stamp = `${now.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  await recordAdminAudit({
    ...entry,
    result: "ok",
    // The fingerprint, never the key — an audit row is read by more people than this call is.
    after: { fingerprint: grant.fingerprint, endsAt: grant.endsAt?.toISOString() ?? null, readCount: counted?.readCount ?? grant.readCount + 1 },
    detail: `Took the shell key for ${row.vmName ?? grant.vmId} (${grant.fingerprint ?? "no fingerprint"}); the owners were emailed.`,
  });
  // The customer's own feed, not only ours. `admin.*` events are hidden from customers by design
  // (`OPERATOR_ONLY_EVENT_PREFIXES`), which is exactly why this one is not an `admin.*` event.
  await emit({
    type: "ssh.accessed",
    organizationId: grant.organizationId,
    payload: { grantId: grant.id, vmId: grant.vmId, name: row.vmName, at: stamp, fingerprint: grant.fingerprint },
  });
  try {
    await tellOwners(grant.organizationId, {
      boxName: row.vmName ?? grant.vmId,
      boxKind,
      at: stamp,
      endsAt: grant.endsAt ? `${grant.endsAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : "its deadline",
      note: grant.note,
    });
  } catch (error) {
    console.error("[ssh] could not email the owners about a key read", { grantId: grant.id, error });
    await recordAdminAudit({
      ...entry,
      action: "ssh.key_read.not_notified",
      result: "refused",
      detail: "The key was taken but the owners' email couldn’t be sent. Tell them by hand.",
    });
  }

  const host = grant.host ?? "the box";
  return {
    grantId: grant.id,
    privateKey,
    // Same fallback as ssh-access.server.ts, for the same reason: the key is in ccsupport's
    // authorized_keys and nowhere else, so an `ssh controlclaw@…` line could never log in.
    command: `ssh -i ./${rescueKeyFileName(grant.id)} ${grant.sshUser ?? "ccsupport"}@${host}`,
    sshUser: grant.sshUser ?? "ccsupport",
    host,
    fingerprint: grant.fingerprint,
    endsAt: grant.endsAt?.toISOString() ?? null,
    sudo: grant.sudo,
    boxKind,
  };
}

/** Tell every owner of the organisation that we came in. Throws; the caller records a failure. */
async function tellOwners(
  organizationId: string,
  input: { boxName: string; boxKind: "agent" | "firewall"; at: string; endsAt: string; note: string | null },
): Promise<void> {
  const [org, recipients] = await Promise.all([
    db.query.organization.findFirst({ where: eq(organization.id, organizationId), columns: { name: true } }),
    db
      .select({ email: user.email })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, organizationId), eq(member.role, "owner"))),
  ]);
  const link = `${emailBaseUrl()}/dashboard`;
  for (const to of recipients) {
    await sendEmail(
      to.email,
      `ControlClaw support accessed ${input.boxName}`,
      React.createElement(SupportAccessTemplate, {
        organizationName: org?.name ?? "Your organization",
        boxName: input.boxName,
        boxKind: input.boxKind,
        at: input.at,
        endsAt: input.endsAt,
        note: input.note,
        link,
      }),
    );
  }
}
