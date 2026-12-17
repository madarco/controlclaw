import type { VmCodeRecipient, VmCodeRecipients } from "@/lib/db/schema/vm";
import type { ApprovedPersonView } from "./channels.schema";

/**
 * "Who can talk to it" on an agent's Channels page: the people approved on the connections that are
 * on this agent now.
 *
 * Read from what the firewall last reported about who gets confirmation codes (`vm.codeRecipients`,
 * mirrored on every firewall beat), the same list the Firewall page shows. The console asks neither
 * the agent nor OpenClaw's config for it. Approvals belong to the connection, so the filter is the
 * connection id and not the agent the firewall named: a connection moved here brings its people.
 *
 * `approved` are on the firewall's list and get codes. `allowed` are people the agent allowed
 * itself (someone pasted their pairing code into the chat); the firewall only reports them once it
 * has read a box, and never lists anyone in both.
 *
 * Null when the firewall has never reported the list, which is not the same as nobody approved.
 */
export function approvedOnAgent(reported: VmCodeRecipients | null | undefined, connectionIds: ReadonlySet<string>): ApprovedPersonView[] | null {
  if (!reported) return null;
  const pick = (rows: VmCodeRecipient[] | undefined, getsCodes: boolean): ApprovedPersonView[] =>
    (rows ?? []).flatMap((r) => {
      if (!connectionIds.has(r.connectionId)) return [];
      if (r.type !== "telegram" && r.type !== "slack" && r.type !== "whatsapp") return [];
      return [{ connectionId: r.connectionId, type: r.type, senderId: r.senderId, label: r.senderLabel, at: r.at, getsCodes }];
    });
  return [...pick(reported.approved, true), ...pick(reported.allowed, false)];
}
