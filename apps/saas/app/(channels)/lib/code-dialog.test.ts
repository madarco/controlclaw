/**
 * Unit tests for the code dialog's state machine and the confirm step's reading of a change
 * (no DB, no React).
 * Run: npx tsx "app/(channels)/lib/code-dialog.test.ts"
 */
import assert from "node:assert/strict";
import {
  busyLine,
  canSubmit,
  CODE_DIALOG_IDLE,
  CodeConfirmError,
  codeDialogReducer,
  confirmVerdict,
  failureOf,
  holdsOpen,
  isBusy,
  submitLabel,
  type CodeDialogEvent,
  type CodeDialogPhase,
} from "./code-dialog";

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

const run = (...events: CodeDialogEvent[]) => events.reduce<CodeDialogPhase>(codeDialogReducer, CODE_DIALOG_IDLE);

t("Confirm makes the dialog busy and read-only", () => {
  const p = run({ type: "submit" });
  assert.deepEqual(p, { kind: "confirming" });
  assert.equal(isBusy(p), true);
  assert.equal(canSubmit(p), false);
  assert.equal(submitLabel(p), "Confirming…");
  assert.equal(busyLine(p), "Checking the code with your firewall…");
});

t("a second Confirm while busy changes nothing", () => {
  assert.deepEqual(run({ type: "submit" }, { type: "submit" }), { kind: "confirming" });
  assert.deepEqual(run({ type: "submit" }, { type: "progress", step: "applying" }, { type: "submit" }), { kind: "applying" });
});

t("the code accepted moves it to Applying, still busy", () => {
  const p = run({ type: "submit" }, { type: "progress", step: "applying" });
  assert.deepEqual(p, { kind: "applying" });
  assert.equal(isBusy(p), true);
  assert.equal(submitLabel(p), "Applying…");
});

t("it never goes back to idle between Confirm and the end", () => {
  // The poll loop answering "still awaiting_code" is not an event the dialog knows: only done,
  // failed or reset leave a busy state.
  for (const p of [run({ type: "submit" }), run({ type: "submit" }, { type: "progress", step: "applying" })]) {
    assert.equal(holdsOpen(p), true);
    assert.equal(isBusy(codeDialogReducer(p, { type: "progress", step: "applying" })), true);
  }
});

t("done ends it, and the dialog no longer holds itself open", () => {
  const p = run({ type: "submit" }, { type: "progress", step: "applying" }, { type: "done" });
  assert.deepEqual(p, CODE_DIALOG_IDLE);
  assert.equal(holdsOpen(p), false);
});

t("a long change that has started closes it straight from Confirming", () => {
  assert.deepEqual(run({ type: "submit" }, { type: "done" }), CODE_DIALOG_IDLE);
});

t("a wrong code shows the error and lets the person try again", () => {
  const p = run({ type: "submit" }, { type: "failed", message: "Wrong code.", final: false });
  assert.deepEqual(p, { kind: "failed", message: "Wrong code.", final: false });
  assert.equal(isBusy(p), false);
  assert.equal(canSubmit(p), true);
  assert.equal(holdsOpen(p), false, "the change is still waiting for a code, so the caller keeps it open");
  assert.deepEqual(codeDialogReducer(p, { type: "submit" }), { kind: "confirming" });
});

t("a failed or expired change holds the dialog open with no retry", () => {
  const p = run({ type: "submit" }, { type: "progress", step: "applying" }, { type: "failed", message: "The code expired", final: true });
  assert.equal(holdsOpen(p), true);
  assert.equal(canSubmit(p), false);
  assert.deepEqual(codeDialogReducer(p, { type: "submit" }), p);
});

t("closing resets it from any state", () => {
  for (const p of [run({ type: "submit" }), run({ type: "submit" }, { type: "failed", message: "x", final: true })]) {
    assert.deepEqual(codeDialogReducer(p, { type: "reset" }), CODE_DIALOG_IDLE);
  }
});

t("a late answer after the dialog went idle changes nothing", () => {
  assert.deepEqual(run({ type: "failed", message: "late", final: true }), CODE_DIALOG_IDLE);
  assert.deepEqual(run({ type: "done" }), CODE_DIALOG_IDLE);
  assert.deepEqual(run({ type: "progress", step: "applying" }), CODE_DIALOG_IDLE);
});

t("failureOf reads the message and whether it is final", () => {
  assert.deepEqual(failureOf(new CodeConfirmError("Too many wrong codes.", true)), { message: "Too many wrong codes.", final: true });
  assert.deepEqual(failureOf(new CodeConfirmError("Wrong code.")), { message: "Wrong code.", final: false });
  assert.deepEqual(failureOf(new Error("Network error")), { message: "Network error", final: false });
  assert.deepEqual(failureOf("nope"), { message: "The change didn’t go through.", final: false });
});

t("confirmVerdict: no answer yet is a wait, then a timeout", () => {
  const wait = { attemptsBefore: 5, startedAt: 1_000 };
  assert.equal(confirmVerdict({ status: "awaiting_code", attemptsLeft: 5 }, wait, 2_000), "wait");
  assert.equal(confirmVerdict({ status: "awaiting_code", attemptsLeft: 5 }, wait, 1_000 + 30_001), "timeout");
});

t("confirmVerdict: fewer tries left is a wrong code", () => {
  assert.equal(confirmVerdict({ status: "awaiting_code", attemptsLeft: 4 }, { attemptsBefore: 5, startedAt: 0 }, 1), "wrong_code");
  // No count to compare: wait for the firewall instead of guessing.
  assert.equal(confirmVerdict({ status: "awaiting_code", attemptsLeft: 4 }, { attemptsBefore: null, startedAt: 0 }, 1), "wait");
});

t("confirmVerdict: a change under way in a state that is not the end has started", () => {
  const wait = { attemptsBefore: 5, startedAt: 0 };
  assert.equal(confirmVerdict({ status: "running", attemptsLeft: 5 }, wait, 1), "started");
  assert.equal(confirmVerdict({ status: "awaiting_login", attemptsLeft: null }, wait, 1), "started");
  assert.equal(confirmVerdict({ status: "queued", attemptsLeft: null }, wait, 1), "wait");
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
