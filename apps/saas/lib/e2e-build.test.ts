/**
 * `sentryEnabled` (lib/e2e-build.ts): Sentry reports only where a DSN is set, which only the cloud
 * does. The value is fixed when the module loads, so each case runs in a process of its own with its
 * own environment.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const APP = fileURLToPath(new URL("..", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

function enabled(env: Record<string, string>): boolean {
  const out = execFileSync(TSX, ["-e", 'import("./lib/e2e-build.ts").then((m) => process.stdout.write(String(m.sentryEnabled)))'], {
    cwd: APP,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "production", ...env },
    encoding: "utf8",
  });
  return out.trim() === "true";
}

const DSN = "https://key@o1.ingest.us.sentry.io/2";

test("Sentry: on only where a DSN is set (the cloud's Vercel env), never in a build without one", () => {
  assert.equal(enabled({ NEXT_PUBLIC_SENTRY_DSN: DSN }), true, "a deployed cloud build");
  assert.equal(enabled({ NEXT_PUBLIC_SENTRY_DSN: DSN, VERCEL_ENV: "production" }), true, "Vercel production");
  assert.equal(enabled({}), false, "no DSN: a self-hosted console, the console image, a build of the open source tree");
  assert.equal(enabled({ VERCEL_ENV: "production" }), false, "no DSN on Vercel either");
  assert.equal(enabled({ NEXT_PUBLIC_SENTRY_DSN: DSN, NODE_ENV: "development" }), false, "next dev");
});
