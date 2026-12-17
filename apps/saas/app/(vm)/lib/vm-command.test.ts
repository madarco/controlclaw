import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SERVICE_ACTION_TIMEOUT_MS } from "./vm-command";

const repo = join(__dirname, "../../../../..");
const app = join(__dirname, "../../..");

/** `ACTION_TIMEOUT` in a vm-agent source file, in ms. */
function boxLimitMs(file: string): number {
  const src = readFileSync(join(repo, "rust/bins/vm-agent/src/platform", file), "utf8");
  const m = src.match(/const ACTION_TIMEOUT: Duration = Duration::from_secs\((\d+)\);/);
  assert.ok(m, `ACTION_TIMEOUT not found in ${file}`);
  return Number(m[1]) * 1000;
}

/** `export const maxDuration = N` in a route file, in ms. */
function maxDurationMs(route: string): number {
  const src = readFileSync(join(app, route), "utf8");
  const m = src.match(/export const maxDuration = (\d+);/);
  assert.ok(m, `maxDuration not found in ${route}`);
  return Number(m[1]) * 1000;
}

test("the console waits longer than the box's systemctl limit", () => {
  for (const file of ["openclaw.rs", "kill.rs"]) {
    assert.ok(
      SERVICE_ACTION_TIMEOUT_MS >= boxLimitMs(file) + 5_000,
      `SERVICE_ACTION_TIMEOUT_MS (${SERVICE_ACTION_TIMEOUT_MS}) must be above ${file}'s ACTION_TIMEOUT with a margin`,
    );
  }
});

test("every route that awaits a start, stop or restart outlasts it", () => {
  for (const route of ["app/api/rpc/[[...rest]]/route.ts", "app/(mcp)/api/mcp/route.ts", "app/(mcp)/api/mcp/agent/route.ts"]) {
    assert.ok(
      maxDurationMs(route) >= SERVICE_ACTION_TIMEOUT_MS + 10_000,
      `${route}'s maxDuration must be above SERVICE_ACTION_TIMEOUT_MS with a margin`,
    );
  }
});
