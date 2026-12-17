import "server-only";
import { ORPCError } from "@orpc/server";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import { findOrgMitmBox } from "./firewall-commands.server";

/**
 * The link that opens the firewall's own Logs page (docs/features/firewall-logs.md). The console
 * only signs the open intent; the firewall checks the browser and serves the logs itself, so they
 * never pass through here. Owners and admins, like the rest of the Firewall page.
 */
export async function openFirewallLogs(
  organizationId: string,
  actor: { userId: string; email: string | null; memberRole: string },
  now: Date = new Date(),
): Promise<{ url: string }> {
  if (!hasPermission(actor.memberRole as MemberRole, "manageFirewall")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can open the firewall’s logs." });
  }
  const box = await findOrgMitmBox(organizationId);
  if (!box) throw new ORPCError("PRECONDITION_FAILED", { message: "Your organization has no firewall yet, so it has no logs to open." });
  return openLink(box, { userId: actor.userId, email: actor.email, canWrite: false }, "firewall-logs", now);
}
