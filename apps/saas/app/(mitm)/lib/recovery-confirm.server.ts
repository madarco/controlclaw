import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { firewallCommand } from "@/lib/db/schema/vm";
import { findOrgMitmBox } from "./firewall-commands.server";
import type { RecoveryChallengeView } from "./recovery-confirm.schema";

/**
 * Confirming a firewall change with the recovery key, control-plane side (T-99,
 * `docs/features/recovery-key-confirm.md`).
 *
 * When no channel can deliver a code, the firewall seals an answer to the organization's recovery
 * key and reports it in the proposal's result, with `sentVia` set to `recovery-key`. The change row
 * of whichever feature it was stores that `sentVia` as it would a channel's, so the code dialog knows
 * to ask for the key; this is where the dialog fetches the sealed challenge itself.
 *
 * It is read off the stored command result rather than copied into each feature's change table, so
 * one function serves every change kind. What it hands out is ciphertext that only the owner's key
 * opens; the answer inside is checked by the firewall, not here.
 */

/** The same people who could open Settings → Backups and paste the key there. */
const ROLES = new Set(["owner", "admin"]);

export async function runGetRecoveryChallenge(
  organizationId: string,
  actor: { memberRole: string },
  changeId: string,
): Promise<RecoveryChallengeView | null> {
  if (!ROLES.has(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: "Only an owner or an admin can confirm a change with the recovery key." });
  }
  const box = await findOrgMitmBox(organizationId);
  if (!box) return null;
  const row = await db.query.firewallCommand.findFirst({
    where: and(
      eq(firewallCommand.organizationId, organizationId),
      eq(firewallCommand.mitmVmId, box.id),
      sql`${firewallCommand.payload}->>'changeId' = ${changeId}`,
      sql`${firewallCommand.result}->'data'->'recovery' is not null`,
    ),
    orderBy: [desc(firewallCommand.createdAt)],
  });
  const data = row?.result?.data;
  const recovery = data?.recovery as { challenge?: unknown; deliveryError?: unknown } | undefined;
  if (!recovery || typeof recovery.challenge !== "string") return null;
  return {
    challenge: recovery.challenge,
    deliveryError: typeof recovery.deliveryError === "string" ? recovery.deliveryError : null,
    expiresAt: typeof data?.expiresAt === "string" ? data.expiresAt : null,
  };
}
