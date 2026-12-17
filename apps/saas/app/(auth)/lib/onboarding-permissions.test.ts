import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

// The onboarding entry points must read the current role, even if a browser kept an old Admin tool.
// Shared code, so this test ships in the open source build too (docs/plans/oss-fleet-seam.md); the
// cloud's plan change has its own in `app/(payments)/lib/server-permissions.test.ts`.
// Replace the session and storage providers before loading the entry points; any DB work fails.
const require = createRequire(import.meta.url);
let storageCalls = 0;
const forbiddenStorage = new Proxy({}, { get() { storageCalls++; throw new Error("Unexpected DB access"); } });
function replace(id: string, exports: unknown) {
  const resolved = require.resolve(id);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports } as NodeJS.Module;
}
replace("@/lib/auth", {
  getSession: async () => ({ memberRole: "member", organizationId: "org", userId: "user" }),
  auth: { api: { getSession: async () => ({
    memberRole: "member", session: { activeOrganizationId: "org" }, user: { id: "user" },
  }) } },
});
replace("@/lib/db", { db: forbiddenStorage });
replace("@/app/(iam)/lib/two-factor-gate", { twoFactorRequirementUnmet: async () => false });

const { createOnboardingCheckout } = require("@/app/(auth)/lib/onboarding.actions") as typeof import("@/app/(auth)/lib/onboarding.actions");

test("current Member cannot start paid or local onboarding", async () => {
  const prior = process.env.ONBOARDING_SKIP_PAYMENT;
  try {
    for (const value of ["true", "false"]) {
      process.env.ONBOARDING_SKIP_PAYMENT = value;
      assert.deepEqual(await createOnboardingCheckout(), {
        url: null, error: "Only owners and admins can complete onboarding",
      });
    }
  } finally {
    if (prior === undefined) delete process.env.ONBOARDING_SKIP_PAYMENT;
    else process.env.ONBOARDING_SKIP_PAYMENT = prior;
  }
  assert.equal(storageCalls, 0);
});

test("current Member cannot write onboarding agent or plan drafts", async () => {
  const { createRouterClient } = require("@orpc/server") as typeof import("@orpc/server");
  const { onboardingRouter } = require("@/app/(auth)/lib/onboarding.rpc") as typeof import("@/app/(auth)/lib/onboarding.rpc");
  const client = createRouterClient(onboardingRouter, { context: { headers: new Headers() } });
  for (const action of [
    () => client.saveAgentConfig({ name: "Test", slug: "test-agent", template: "blank", channels: [] }),
    () => client.savePlanSelection({ name: "Starter", interval: "monthly" }),
  ]) {
    await assert.rejects(action(), (error: unknown) =>
      !!error && typeof error === "object" && "code" in error && error.code === "FORBIDDEN");
  }
  assert.equal(storageCalls, 0);
});
