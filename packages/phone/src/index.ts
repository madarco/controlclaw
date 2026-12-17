/** Fixed metadata only. Never forward plugin stderr, configuration, or credentials. */
export const PHONE_SETUP_ERRORS = [
  "openclaw_version",
  "voice_adapter_missing",
  "runtime_unsupported",
  "plugin_busy",
  "plugin_install_failed",
  "plugin_integrity",
  "gateway_unavailable",
  "model_missing",
  "activation_timeout",
  "listener_unavailable",
  "agent_unavailable",
  "routing_not_active",
  "phone_setup_failed",
] as const;
export type PhoneSetupErrorCode = (typeof PHONE_SETUP_ERRORS)[number];
export function phoneSetupErrorCode(
  value: unknown,
): PhoneSetupErrorCode | undefined {
  return typeof value === "string" &&
    (PHONE_SETUP_ERRORS as readonly string[]).includes(value)
    ? (value as PhoneSetupErrorCode)
    : undefined;
}
const messages: Record<PhoneSetupErrorCode, string> = {
  openclaw_version:
    "Phone requires OpenClaw 2026.11.3 or newer. Update the agent, then retry setup.",
  voice_adapter_missing:
    "The phone voice adapter is missing or outdated. Update the agent, then retry setup.",
  runtime_unsupported:
    "The installed OpenClaw runtime is not supported by this phone adapter. Update the agent to a compatible release, then retry setup.",
  plugin_busy:
    "Another OpenClaw plugin operation blocked phone installation. Wait for it to finish, then retry setup.",
  plugin_install_failed:
    "The voice-call plugin could not be installed. Check the agent's package registry connection, then retry setup.",
  plugin_integrity:
    "The voice-call plugin did not pass its integrity check. Update the agent, then retry setup.",
  gateway_unavailable:
    "The agent's OpenClaw gateway is unavailable or restarting. Wait for it to reconnect, then retry setup.",
  model_missing: "Choose an agent model before retrying phone setup.",
  activation_timeout:
    "OpenClaw did not activate the phone settings. Restart or update the agent, then retry setup.",
  listener_unavailable:
    "The voice-call plugin did not start its phone listener. Restart or update the agent, then retry setup.",
  agent_unavailable:
    "The firewall could not reach the agent for phone setup. Start the agent, wait for it to reconnect, then retry setup.",
  routing_not_active:
    "Twilio did not retain the phone routing. Check the number's routing, then retry setup.",
  phone_setup_failed:
    "Phone setup did not finish. Check the agent and firewall, then retry setup.",
};
export function phoneSetupErrorMessage(value: unknown): string {
  return messages[phoneSetupErrorCode(value) ?? "phone_setup_failed"];
}
