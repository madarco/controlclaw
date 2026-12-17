/**
 * What the console shows for a Tailscale error that came from the agent box.
 *
 * Boxes built before 2026-09-27 have no `cc-tailscale` helper and no sudoers line for it (the
 * Ansible role installed them only behind `tailscale_enabled`). A current vm-agent says so itself
 * with a 409, but those boxes also run the vm-agent they were built with, which reports the raw
 * sudo failure: `agent 500: Tailscale could not join the network: sudo: a password is required`.
 * An Update installs both the helper and the new vm-agent, so the message says to update.
 *
 * Same sentence as `TAILSCALE_UNSUPPORTED_MESSAGE` in rust/bins/vm-agent/src/boxside/tailscale.rs.
 */
export const TAILSCALE_UNSUPPORTED_MESSAGE =
  "This agent was built before Tailscale support. Update the agent (or rebuild it) to use Tailscale.";

/** The ways a box without the helper, its sudoers line or the package answers. */
const UNSUPPORTED_RE = /a password is required|a terminal is required|command not found|\/tailscale: not found|tailscale: No such file/i;

export function tailscaleBoxError(message: string): string;
export function tailscaleBoxError(message: string | null | undefined): string | null;
export function tailscaleBoxError(message: string | null | undefined): string | null {
  if (!message) return null;
  // The firewall prefixes an agent refusal with its HTTP status (`agent 409: …`). The person
  // needs the sentence.
  const text = message.replace(/^agent \d{3}: /, "");
  return UNSUPPORTED_RE.test(text) ? TAILSCALE_UNSUPPORTED_MESSAGE : text;
}
