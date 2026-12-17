import "server-only";
import { ORPCError } from "@orpc/server";
import { findOrgMitmBox } from "./firewall-commands.server";
import type { CodeTapView } from "./code-tap.schema";

/**
 * Approve with a button, control-plane side (docs/plans/channel-approval-buttons.md).
 *
 * The firewall reports each code it sent with Telegram buttons on its heartbeat, in
 * `vm.codeRecipients.taps`: the number the code dialog shows, and, once the right number was tapped
 * in Telegram, the change's own code. The dialog polls this and sends that code like a typed one, so
 * every feature's confirm works unchanged.
 *
 * Nothing here decides anything. The firewall checked the tap; a control plane that never saw one
 * has no code to hand out. Read off the beat rather than any feature's change table, so one
 * function serves every change kind, like the recovery challenge.
 */
/** Members are read-only and confirm nothing, so they are not handed a code either. */
const ROLES = new Set(["owner", "admin"]);

export async function runGetCodeTap(
  organizationId: string,
  actor: { memberRole: string },
  changeId: string,
  now: Date = new Date(),
): Promise<CodeTapView | null> {
  if (!ROLES.has(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only an owner or an admin can confirm a change." });
  const box = await findOrgMitmBox(organizationId);
  const tap = box?.codeRecipients?.taps?.find((t) => t.changeId === changeId);
  if (!tap || Date.parse(tap.expiresAt) <= now.getTime()) return null;
  return { number: tap.number, state: tap.state, code: tap.state === "approved" ? (tap.code ?? null) : null };
}
