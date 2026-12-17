/**
 * Unit tests for which change outcomes close the form that started them (no DB, no React).
 * Run: npx tsx "app/(channels)/lib/firewall-change.test.ts"
 */
import assert from "node:assert/strict";
import { closingCancels, endsTheForm, type FirewallChangeStatus } from "./firewall-change";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

t("a change that landed closes the dialog that started it", () => {
  assert.equal(endsTheForm("applied"), true);
  assert.equal(endsTheForm("open"), true);
});

t("an approval the agent never answered closes it too — there is nothing to retry", () => {
  assert.equal(endsTheForm("unconfirmed"), true);
});

t("a failure keeps the dialog open, so the error sits next to the field", () => {
  assert.equal(endsTheForm("failed"), false);
  assert.equal(endsTheForm("expired"), false);
});

t("nothing still in flight closes anything", () => {
  const inFlight: FirewallChangeStatus[] = ["queued", "awaiting_code", "awaiting_login", "awaiting_authorization"];
  for (const s of inFlight) assert.equal(endsTheForm(s), false, s);
});

t("what the person cancelled themselves is not reported as done", () => {
  assert.equal(endsTheForm("cancelled"), false);
  assert.equal(endsTheForm("closed"), false);
});

t("a dialog dismissed while the change is only queued cancels it", () => {
  assert.equal(closingCancels("queued"), true);
});

t("a sign-in the dismissed dialog was itself showing is the person's to abandon", () => {
  assert.equal(closingCancels("awaiting_login"), true);
  assert.equal(closingCancels("awaiting_authorization"), true);
});

t("once a code has been sent the code dialog owns the change, so nothing else cancels it", () => {
  // The bug: a click in the code dialog reads as an outside click for anything still mounted
  // underneath, and that cancelled the change before a digit was typed.
  assert.equal(closingCancels("awaiting_code"), false);
});

t("a change that is already over is not cancelled on the way out", () => {
  const over: FirewallChangeStatus[] = ["applied", "open", "closed", "failed", "expired", "cancelled", "unconfirmed"];
  for (const s of over) assert.equal(closingCancels(s), false, s);
});

t("nothing in flight, nothing to cancel", () => {
  assert.equal(closingCancels(null), false);
  assert.equal(closingCancels(undefined), false);
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
