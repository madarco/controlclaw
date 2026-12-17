/**
 * Query parameters must not reach Sentry (Sentry 7858671138, 2026-11-20: a disk report's deadlock put
 * a box's sealed recovery blob and public keys in the issue title).
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx -r ./scripts/server-only-shim.cjs lib/sentry-scrub.test.ts
 */
import assert from "node:assert/strict";
import { DrizzleQueryError } from "drizzle-orm/errors";
import type { ErrorEvent } from "@sentry/nextjs";
import { createRequire } from "node:module";
import { scrubQueryParams, scrubSentryBreadcrumb, scrubSentryEvent } from "./sentry-scrub";

// Sentry's own normalize, from the @sentry/core that @sentry/nextjs uses (not a direct dependency).
const sentryCore = createRequire(require.resolve("@sentry/nextjs"))("@sentry/core") as {
  normalize: (input: unknown, depth?: number) => unknown;
};

let fails = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    fails++;
    console.log(`  ❌ ${name}: ${(err as Error).message}`);
  }
}

const SQL =
  'update "vm" set "disk_state" = $1, "disk_seen_at" = $2, "disk_recovery_blob" = $3 where ("vm"."id" = $10 and ' +
  '"vm"."vm_public_key" is not distinct from $11 and "vm"."disk_unlock_identity" is not distinct from $12) returning "id"';
const SECRET_BLOB = '{"v":1,"sealed":"c2VjcmV0LXNlYWxlZC1ibG9i"}';
const SECRET_PEM = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAsecretsecretsecret=\n-----END PUBLIC KEY-----";
const PARAMS = ["unlocked", "2026-11-20T13:52:50.000Z", SECRET_BLOB, "vm_123", SECRET_PEM, SECRET_PEM];

const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
const drizzleError = new DrizzleQueryError(SQL, PARAMS, deadlock);

function assertClean(text: string | undefined) {
  assert.ok(text, "text is missing");
  assert.ok(!text.includes("c2VjcmV0"), `the blob is still there: ${text}`);
  assert.ok(!text.includes("secretsecret"), `the key is still there: ${text}`);
}

console.log("sentry scrub — Drizzle query parameters");

check("the real Drizzle message keeps the SQL and loses the params", () => {
  const out = scrubQueryParams(drizzleError.message);
  assertClean(out);
  assert.equal(out, `Failed query: ${SQL}\nparams: [removed]`);
});

check("a message that is not a Drizzle error is left alone", () => {
  const text = "fetch failed\nparams: none of your business";
  assert.equal(scrubQueryParams(text), text);
  assert.equal(scrubQueryParams("deadlock detected"), "deadlock detected");
});

check("a Drizzle message inside a longer string is cut too, from params: to the end", () => {
  const out = scrubQueryParams(`Error: ${drizzleError.message}\n    at recordDiskReport (disk-encryption.ts:222)`);
  assertClean(out);
  assert.ok(out.startsWith(`Error: Failed query: ${SQL}`));
});

check("beforeSend: every exception in the chain, the message, the log entry, extra, contexts, tags", () => {
  const event: ErrorEvent = {
    type: undefined,
    message: drizzleError.message,
    logentry: { message: drizzleError.message, params: [drizzleError.message] },
    extra: { error: drizzleError.message },
    contexts: { failure: { message: drizzleError.message, query: SQL, params: PARAMS } },
    tags: { failure: drizzleError.message },
    exception: {
      values: [
        { type: "Error", value: "deadlock detected" },
        { type: "Error", value: drizzleError.message },
      ],
    },
  };
  const out = scrubSentryEvent(event);
  assert.equal(out.exception!.values![0]!.value, "deadlock detected");
  assertClean(out.exception!.values![1]!.value);
  assert.ok(out.exception!.values![1]!.value!.includes(SQL), "the SQL text is kept");
  assertClean(out.message);
  assertClean(out.logentry!.message);
  assertClean(JSON.stringify(out.logentry!.params));
  assertClean(JSON.stringify(out.extra));
  assertClean(JSON.stringify(out.contexts));
  assert.equal((out.contexts!.failure as { query: string }).query, SQL, "the SQL text is kept");
  assertClean(JSON.stringify(out.tags));
});

check("beforeSend: a console.error(err) breadcrumb, as Sentry has normalized it by then", () => {
  // What Sentry does to a breadcrumb's data before beforeSend (prepareEvent → normalizeEvent), at
  // the default depth and a deeper one: the error becomes {message, name, stack, query, params, cause}.
  for (const depth of [3, 6]) {
    const data = sentryCore.normalize({ logger: "console", arguments: ["[disk] failed", drizzleError] }, depth) as Record<string, unknown>;
    assert.ok(JSON.stringify(data).includes("c2VjcmV0"), "the fixture carries the secret before scrubbing");
    const event: ErrorEvent = {
      type: undefined,
      breadcrumbs: [{ category: "console", level: "error", message: `[disk] failed Error: ${drizzleError.message}`, data }],
    };
    const crumb = scrubSentryEvent(event).breadcrumbs![0]!;
    assertClean(crumb.message);
    assertClean(JSON.stringify(crumb.data));
    const args = crumb.data!.arguments as Array<Record<string, unknown> | string>;
    assert.equal(args[0], "[disk] failed");
    assert.equal((args[1] as Record<string, unknown>).query, SQL, "the SQL text is kept");
    assert.equal(crumb.data!.logger, "console");
  }
});

check("beforeBreadcrumb: the message, and strings in the raw arguments", () => {
  const crumb = scrubSentryBreadcrumb({
    category: "console",
    level: "error",
    message: `Error: ${drizzleError.message}`,
    data: { logger: "console", arguments: ["[disk] failed", { nested: [drizzleError.message] }] },
  });
  assertClean(crumb.message);
  assertClean(JSON.stringify(crumb.data));
});

check("other values pass through untouched", () => {
  const other = new Error("something else");
  const crumb = scrubSentryBreadcrumb({ category: "console", message: "hello", data: { arguments: [other, 3, null] } });
  assert.equal(crumb.message, "hello");
  assert.deepEqual(crumb.data!.arguments, [other, 3, null]);
});

if (fails > 0) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nall passed");
