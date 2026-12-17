/**
 * Unit tests for the pure webhook logic (no DB calls).
 * Run: npx tsx "app/(webhooks)/lib/webhooks.test.ts"
 */
import assert from "node:assert/strict";
import { GMAIL_WATCH_PATH, GMAIL_WATCH_PORT, isGmailPush, registerWebhookSchema } from "./webhooks.schema";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name}: ${(e as Error).message}`);
  }
};

console.log("inbound webhooks (control plane)");

const gmail = { targetPort: GMAIL_WATCH_PORT, targetPath: GMAIL_WATCH_PATH, checks: ["oidc" as const] };

t("the Gmail push registration is found by where it delivers, not by its name", () => {
  assert.equal(isGmailPush(gmail), true);
  assert.equal(isGmailPush({ ...gmail, targetPort: 8789 }), false);
  assert.equal(isGmailPush({ ...gmail, targetPath: "/other" }), false);
  // A hook on Gmail's port checked only by a shared secret is somebody else's; Google signs with OIDC.
  assert.equal(isGmailPush({ ...gmail, checks: ["hmac"] }), false);
  // Both checks is still the Gmail one.
  assert.equal(isGmailPush({ ...gmail, checks: ["hmac", "oidc"] }), true);
});

t("a registration needs at least one check, because none is a public door into the organization", () => {
  const none = registerWebhookSchema.safeParse({ name: "x", targetVmId: "vm1", checks: [] });
  assert.equal(none.success, false);
  assert.match(none.success ? "" : none.error.issues[0].message, /at least one way to check/);
});

t("a delivery may only reach the agent port range, and the refusal says which", () => {
  const base = { name: "x", targetVmId: "vm1", checks: [{ kind: "oidc", issuer: "https://accounts.google.com", audience: "https://fw.test/hooks/a" }] };
  assert.equal(registerWebhookSchema.safeParse({ ...base, targetPort: 22 }).success, false);
  assert.equal(registerWebhookSchema.safeParse({ ...base, targetPort: 9000 }).success, false);
  assert.equal(registerWebhookSchema.safeParse({ ...base, targetPort: GMAIL_WATCH_PORT }).success, true);
});

console.log(fails === 0 ? "\nall webhook control-plane tests passed" : `\n${fails} failed`);
process.exit(fails === 0 ? 0 : 1);
