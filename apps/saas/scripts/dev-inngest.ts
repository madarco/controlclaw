import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const LOCK_PATH = join(process.cwd(), ".next", "dev", "lock");
const INNGEST_URL = "https://controlclaw.localhost/api/inngest";

async function waitForDevServer(): Promise<void> {
  let warned = false;
  while (!existsSync(LOCK_PATH)) {
    if (!warned) {
      console.log(`[dev-inngest] waiting for ${LOCK_PATH} (start \`pnpm dev\` first)...`);
      warned = true;
    }
    await sleep(500);
  }
}

async function main() {
  await waitForDevServer();
  console.log(`[dev-inngest] starting inngest-cli against ${INNGEST_URL}`);

  const child = spawn(
    "npx",
    ["inngest-cli@latest", "dev", "--no-discovery", "-u", INNGEST_URL],
    { stdio: "inherit" },
  );

  child.on("exit", (code) => process.exit(code ?? 0));
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => child.kill(sig));
  }
}

main();
