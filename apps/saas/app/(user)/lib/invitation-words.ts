import { LINK_IN_LOG_MESSAGE } from "@/lib/self-hosted/words";

/**
 * The toast after inviting someone. `log` is a self-hosted console with no email set up: nothing
 * was sent, and the link is in the console's log (docs/features/self-hosted.md).
 */
export function invitationSentLine(email: string, delivery: "email" | "log", options: { again?: boolean } = {}): string {
  if (delivery === "log") return `Invitation for ${email} created. ${LINK_IN_LOG_MESSAGE} Send it to them yourself.`;
  return options.again ? `Invitation sent again to ${email}` : `Invitation sent to ${email}`;
}
