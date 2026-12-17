import "server-only";
import { createElement } from "react";
import { and, eq, gt, lte, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { baseImageLease } from "@/lib/db/schema/base-image";
import { event } from "@/lib/db/schema/events";
import { sendEmail } from "@/lib/email";
import { opsRecipients } from "@/lib/ops-email";
import { ansibleBranchTip } from "./base-image.server";

const LEASE_ID = "production";
// Longer than the complete 45m build + 15m snapshot deadline. Every active step renews it.
const LEASE_MS = 90 * 60_000;

/** `ms` is shorter for the hourly cron check, which holds the lease only for a moment. */
export async function claimBaseImageLease(owner: string, now = new Date(), ms = LEASE_MS): Promise<boolean> {
  const claimed = await db.insert(baseImageLease).values({ id: LEASE_ID, owner, expiresAt: new Date(now.getTime() + ms) })
    .onConflictDoUpdate({ target: baseImageLease.id,
      set: { owner, expiresAt: new Date(now.getTime() + ms), commit: null, serverId: null },
      setWhere: or(lte(baseImageLease.expiresAt, now), eq(baseImageLease.owner, owner)),
    }).returning({ id: baseImageLease.id });
  return claimed.length > 0;
}

export async function renewBaseImageLease(owner: string, patch: { commit?: string | null; serverId?: number | null } = {}, now = new Date()): Promise<void> {
  const rows = await db.update(baseImageLease).set({ ...patch, expiresAt: new Date(now.getTime() + LEASE_MS) })
    .where(and(eq(baseImageLease.id, LEASE_ID), eq(baseImageLease.owner, owner), gt(baseImageLease.expiresAt, now)))
    .returning({ id: baseImageLease.id });
  if (!rows.length) throw new Error("Base image build lease expired or belongs to another run");
}

export async function releaseBaseImageLease(owner: string): Promise<void> {
  await db.delete(baseImageLease).where(and(eq(baseImageLease.id, LEASE_ID), eq(baseImageLease.owner, owner)));
}

export async function readBaseImageLease(owner: string) {
  return db.query.baseImageLease.findFirst({ where: and(eq(baseImageLease.id, LEASE_ID), eq(baseImageLease.owner, owner)) });
}

export type BaseImageNotice =
  | { kind: "failed"; commit: string; reason: string }
  | { kind: "ready"; commit: string; imageId: number; durationSeconds: number }
  | { kind: "promoted"; commit: string; imageId: number; previousImageId: number | null; durationSeconds: number };

export function baseImageNoticeText(notice: BaseImageNotice, commitSubject?: string): { subject: string; body: string } {
  const short = notice.commit.slice(0, 12);
  const subject = `[${process.env.VERCEL_ENV || process.env.NODE_ENV || "local"}] Base image ${notice.kind}: ${short}`;
  if (notice.kind === "failed") return { subject, body: `Base image build failed for Ansible commit ${notice.commit}.\nReason: ${notice.reason}\nCheck the live image labels before taking action.` };
  const duration = notice.durationSeconds > 0 ? `${Math.floor(notice.durationSeconds / 60)}m ${notice.durationSeconds % 60}s` : "not recorded (existing candidate)";
  const lines = [`Image ${notice.imageId}, Ansible commit ${notice.commit} (${short})${commitSubject ? `: ${commitSubject}` : "."}`, `Build duration: ${duration}.`];
  if (notice.kind === "ready") {
    lines.push("Candidate passed verification and its snapshot is available. It has not been promoted.", `Fast-forward production main to this exact commit, without rebasing: ${notice.commit}.`);
  } else {
    lines.push(`Auto-promoted image ${notice.imageId}.`, `Rollback: hcloud image remove-label ${notice.imageId} controlclaw-base`,
      notice.previousImageId === null ? "There is no previous live image; removing the label restores stock Ubuntu." : `Image ${notice.previousImageId} becomes live when you remove the label from image ${notice.imageId}.`,
      "Keep cc-base-promoted-at on the image so automation respects this rollback. Use force:true to deliberately build and promote a fresh image.");
  }
  return { subject, body: lines.join("\n") };
}

/** Durable, atomic claim: an hourly retry or another process cannot email twice for one commit. */
export async function notifyBaseImage(notice: BaseImageNotice): Promise<boolean> {
  const key = notice.kind === "failed" ? notice.commit : String(notice.imageId);
  const claimed = await db.insert(event).values({ id: `base-image:${notice.kind}:${key}`, type: `base_image.${notice.kind}`, payload: notice })
    .onConflictDoNothing().returning({ id: event.id });
  if (!claimed.length) return false;
  const metadata = await ansibleBranchTip(notice.commit);
  const { subject, body } = baseImageNoticeText(notice, metadata.sha === notice.commit ? metadata.subject : undefined);
  const recipients = opsRecipients();
  if (!recipients.length) console.error(`[base-image] ${notice.kind}: OPS_ALERT_EMAILS is not set; ${body}`);
  for (const recipient of recipients) {
    await sendEmail(recipient, subject, createElement("pre", { style: { whiteSpace: "pre-wrap" } }, body))
      .catch((error) => console.error("[base-image] ops email failed", error));
  }
  return true;
}

/** Promotion history outlives snapshot pruning, so rolling back remains an operator decision. */
export async function wasBaseImageCommitPromoted(commit: string): Promise<boolean> {
  const rows = await db.select({ id: event.id }).from(event)
    .where(and(eq(event.type, "base_image.promoted"), sql`${event.payload}->>'commit' = ${commit}`)).limit(1);
  return rows.length > 0;
}
