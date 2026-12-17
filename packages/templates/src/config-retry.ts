/**
 * OpenClaw refuses a config write when its config file changed while the command was working, and
 * says to run the same command again. One pattern for everything that writes OpenClaw's config with
 * its CLI: the template steps (`kinds/openclaw.ts`) and the agent's skill switch. No imports.
 */
export const CONFIG_CHANGED_MEANWHILE = /config (file )?changed (while|since)/i;
