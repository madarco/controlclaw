import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec } from "./exec.js";
import { cleanTimeZone, cleanVar, lastLine, type AgentVars } from "./kinds/types.js";
import { boxSecrets, makeRedact } from "./redact.js";
import type { RunOptions } from "./runner.js";
import { firewallIpFromKeys, gateUrl, makeSettingsClient } from "./settings-client.js";

/** What the runner needs on a real agent box. Each path can be set from the environment for a test. */
export function boxContext(runId: string | null, vars: AgentVars = { note: "", name: "", timeZone: "UTC" }): Pick<RunOptions, "context" | "restartOpenclaw" | "stateDir" | "redact"> {
  const home = process.env.HOME ?? homedir();
  const keysDir = process.env.KEYS_DIR ?? "/opt/controlclaw/keys";
  const ca = join(keysDir, "mitm-ca.crt");
  return {
    context: {
      home,
      workspace: process.env.CC_WORKSPACE ?? join(home, ".openclaw", "workspace"),
      openclaw: process.env.OPENCLAW_BIN ?? "openclaw",
      exec,
      settings: makeSettingsClient(process.env.CC_SETTINGS_URL ?? gateUrl(firewallIpFromKeys(keysDir))),
      runId,
      vars,
      // Behind the organization's proxy, npm (a plugin install) hangs without the proxy's CA.
      // Named also when this shell already has it: an MCP step writes it into a command server's env.
      env: process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : existsSync(ca) ? { NODE_EXTRA_CA_CERTS: ca } : {},
    },
    redact: makeRedact(boxSecrets(keysDir, join(home, ".openclaw"))),
    stateDir: process.env.CC_RUNBOOK_STATE ?? join(home, ".controlclaw", "runbook"),
    restartOpenclaw: async () => {
      const result = await exec("sudo", ["-n", "systemctl", "restart", "openclaw"], { timeoutMs: 180_000 });
      return result.code === 0 ? { ok: true } : { ok: false, error: lastLine(result) };
    },
  };
}

/** `--vars <file>`: a JSON file with the agent's `note` and `name`. A file, so the text is never an argument. */
export function varsFromFile(path: string | undefined): AgentVars {
  if (!path) return { note: "", name: "", timeZone: "UTC" };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  return { note: cleanVar(raw.note), name: cleanVar(raw.name), timeZone: cleanTimeZone(raw.timeZone) };
}
