/**
 * dev-ngrok — expose the local Next dev server through a public ngrok tunnel and
 * point the VM->SaaS callbacks at it, so a real Hetzner VM can reach this machine
 * (POST /api/vm-agent/ready, GET /api/vm-agent/config|secrets) during local testing.
 *
 * It writes the temporary public URL into apps/saas/.env as VM_CALLBACK_BASE_URL,
 * which `app/(vm)/rpc/vm.rpc.ts` reads when building the cloud-init callback URLs.
 * VM_CALLBACK_BASE_URL is a plain (non-NEXT_PUBLIC) server var, so Next dev reloads
 * it on .env change — no dev-server restart needed. We deliberately do NOT touch
 * NEXT_PUBLIC_APP_URL / BETTER_AUTH_URL, so browser auth keeps using the local host.
 *
 * Requires an ngrok authtoken: set NGROK_AUTHTOKEN (env or .env) or have ngrok
 * already configured. Without one, this exits 0 with a notice (so token-less
 * agentbox boxes are not broken). Run: `pnpm dev:ngrok`.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const ENV_KEY = "VM_CALLBACK_BASE_URL";
const ENV_PATH = join(process.cwd(), ".env");
const NGROK_API = "http://127.0.0.1:4040/api/tunnels";
// On the host, `pnpm dev` runs Next under `portless controlclaw`, which serves
// https://controlclaw.localhost and proxies to a DYNAMIC inner Next port (not :3000).
// In agentbox, Next binds :3000 directly. So we resolve the real upstream port
// rather than hardcoding it. Override with PORT / first CLI arg.
const PORTLESS_HOST = process.env.NGROK_PORTLESS_HOST ?? "controlclaw.localhost";

function log(msg: string) {
  console.log(`[dev-ngrok] ${msg}`);
}

/** Insert or replace `KEY=value` in the .env file (handles a commented `#KEY=`). */
function upsertEnvVar(key: string, value: string): void {
  const line = `${key}=${value}`;
  let content = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf-8") : "";
  const re = new RegExp(`^#?\\s*${key}=.*$`, "m");
  if (re.test(content)) {
    content = content.replace(re, line);
  } else {
    if (content.length > 0 && !content.endsWith("\n")) content += "\n";
    content += `${line}\n`;
  }
  writeFileSync(ENV_PATH, content);
}

/** Read a single var's value straight from the .env file (tsx doesn't auto-load it). */
function readEnvFileVar(key: string): string | undefined {
  if (!existsSync(ENV_PATH)) return undefined;
  const m = readFileSync(ENV_PATH, "utf-8").match(new RegExp(`^\\s*${key}=(.*)$`, "m"));
  return m?.[1]?.trim().replace(/^["']|["']$/g, "");
}

/** Remove the `KEY=...` line so a dead tunnel URL isn't left behind on shutdown. */
function removeEnvVar(key: string): void {
  if (!existsSync(ENV_PATH)) return;
  const content = readFileSync(ENV_PATH, "utf-8");
  const next = content.replace(new RegExp(`^${key}=.*\\n?`, "m"), "");
  if (next !== content) writeFileSync(ENV_PATH, next);
}

/** Return the existing https public_url from a running ngrok, or null. */
async function fetchPublicUrl(): Promise<string | null> {
  try {
    const res = await fetch(NGROK_API);
    if (!res.ok) return null;
    const data = (await res.json()) as { tunnels?: Array<{ public_url?: string; proto?: string }> };
    const https = data.tunnels?.find((t) => t.public_url?.startsWith("https://"));
    return https?.public_url ?? data.tunnels?.[0]?.public_url ?? null;
  } catch {
    return null;
  }
}

/**
 * True if ngrok has a usable authtoken. ngrok v3 reads NGROK_AUTHTOKEN from the
 * environment natively, so an env var is enough; otherwise look for a config file
 * that already contains an `authtoken` (the typical host setup).
 */
function hasAuthtoken(): boolean {
  if (process.env.NGROK_AUTHTOKEN) return true;
  const candidates = [
    join(homedir(), "Library", "Application Support", "ngrok", "ngrok.yml"), // macOS
    join(homedir(), ".config", "ngrok", "ngrok.yml"), // Linux
    join(homedir(), ".ngrok2", "ngrok.yml"), // legacy
  ];
  return candidates.some((p) => existsSync(p) && /^\s*authtoken:/m.test(readFileSync(p, "utf-8")));
}

/** Parse `portless list` for the controlclaw route's live inner Next port. */
function portlessInnerPort(): string | null {
  const r = spawnSync("portless", ["list"], { encoding: "utf-8" });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  // e.g. "https://controlclaw.localhost  ->  localhost:4900  (pid 13973)"
  const m = out.match(new RegExp(`${PORTLESS_HOST.replace(/\./g, "\\.")}\\s*->\\s*localhost:(\\d+)`));
  return m?.[1] ?? null;
}

/**
 * Resolve the upstream port ngrok should forward to:
 *  - explicit override (PORT env / first CLI arg),
 *  - host: the live `portless` route for controlclaw -> dynamic inner Next port,
 *  - agentbox / plain: Next on :3000.
 */
function resolveUpstreamPort(): string {
  const explicit = process.env.PORT ?? process.argv[2];
  if (explicit) return explicit;
  const viaPortless = portlessInnerPort();
  if (viaPortless) {
    log(`detected portless route ${PORTLESS_HOST} -> localhost:${viaPortless}`);
    return viaPortless;
  }
  return "3000";
}

async function main() {
  // Pull NGROK_AUTHTOKEN from apps/saas/.env if not already in the environment, and
  // expose it so ngrok (which reads NGROK_AUTHTOKEN natively) picks it up.
  if (!process.env.NGROK_AUTHTOKEN) {
    const fromFile = readEnvFileVar("NGROK_AUTHTOKEN");
    if (fromFile) process.env.NGROK_AUTHTOKEN = fromFile;
  }

  // Reuse an already-running tunnel if present.
  const existing = await fetchPublicUrl();
  if (existing) {
    log(`reusing running ngrok tunnel: ${existing}`);
    upsertEnvVar(ENV_KEY, existing);
    log(`set ${ENV_KEY} in apps/saas/.env`);
    log("a tunnel is already running elsewhere; leaving it untouched. Press Ctrl+C to exit.");
    await new Promise(() => {});
    return;
  }

  if (!hasAuthtoken()) {
    log("no NGROK_AUTHTOKEN set and no usable ngrok config — skipping tunnel.");
    log("set NGROK_AUTHTOKEN (env or apps/saas/.env) to enable local VM-agent callback testing.");
    process.exit(0);
  }

  const port = resolveUpstreamPort();
  log(`starting ngrok http ${port} ...`);
  const child = spawn("ngrok", ["http", port, "--host-header", "rewrite", "--log", "stdout"], {
    stdio: ["ignore", "inherit", "inherit"],
  });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    removeEnvVar(ENV_KEY);
    if (!child.killed) child.kill("SIGTERM");
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      cleanup();
      process.exit(0);
    });
  }
  child.on("error", (err) => {
    // e.g. ngrok binary not installed (ENOENT). Don't crash with a stack trace or
    // loop the agentbox service — log and exit cleanly.
    log(`failed to start ngrok: ${(err as Error).message}`);
    log("is ngrok installed? host: `brew install ngrok`; agentbox: the install task installs it.");
    cleanup();
    process.exit(0);
  });
  child.on("exit", (code) => {
    cleanup();
    process.exit(code ?? 0);
  });

  // Poll the local ngrok API for the public URL (up to ~30s).
  let url: string | null = null;
  for (let i = 0; i < 60 && !url; i++) {
    await sleep(500);
    url = await fetchPublicUrl();
  }

  if (!url) {
    log("timed out waiting for ngrok public URL — check ngrok output above (auth/quota?).");
    cleanup();
    process.exit(1);
  }

  upsertEnvVar(ENV_KEY, url);
  log("");
  log(`  Public tunnel: ${url}  ->  http://localhost:${port}`);
  log(`  ${ENV_KEY} written to apps/saas/.env (VM callbacks will use this URL).`);
  log("  Create a VM AFTER this is set — the URL is baked into cloud-init at creation time.");
  log("  Keep this running; Ctrl+C tears down the tunnel and clears the env var.");
  log("");
}

main();
