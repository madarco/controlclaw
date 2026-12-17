import assert from "node:assert/strict";
import { test } from "node:test";
import type { TemplateTodoItem } from "@/app/(templates)/lib/template-run.schema";
import { buildSetupSteps, formatSetupSkips, hasRequiredLeft, nextSetupStep, parseSetupSkips, skipStep, type SetupFacts } from "./setup-wizard";

const facts = (over: Partial<SetupFacts> = {}): SetupFacts => ({ vmId: "vm1", name: "Atlas", model: "ok", modelProblem: null, channel: false, google: false, todo: [], ...over });
const todo = (over: Partial<TemplateTodoItem> & { id: string }): TemplateTodoItem => ({ label: over.id, why: null, href: null, required: true, done: false, manual: false, ...over });

test("with no template: the model, a channel, and Google as optional, in that order", () => {
  const steps = buildSetupSteps(facts());
  assert.deepEqual(steps.map((s) => [s.id, s.required, s.done]), [
    ["_model", true, true],
    ["_channel", true, false],
    ["_google", false, false],
  ]);
  assert.equal(steps[1].href, "/dashboard/agents/vm1/channels");
});

test("a model on its way counts as done; none does not; a failing one says the problem", () => {
  assert.equal(buildSetupSteps(facts({ model: "applying" }))[0].done, true);
  assert.equal(buildSetupSteps(facts({ model: "none" }))[0].done, false);
  const failing = buildSetupSteps(facts({ model: "failing", modelProblem: "OpenAI refused the key." }))[0];
  assert.equal(failing.title, "Fix the AI model");
  assert.equal(failing.why, "OpenAI refused the key.");
  assert.equal(failing.done, false);
});

test("the template's own channel and Google items replace the console's checks", () => {
  const steps = buildSetupSteps(
    facts({
      todo: [
        todo({ id: "channel", label: "Connect a channel", go: "connect-channel", href: "/dashboard/agents/vm1/channels" }),
        todo({ id: "google", label: "Connect Google", go: "connect-google", href: "/dashboard/integrations/google", required: true }),
      ],
    }),
  );
  assert.deepEqual(steps.map((s) => s.id), ["_model", "channel", "google"]);
  assert.equal(steps[2].required, true);
  assert.equal(steps[2].icon, "google");
});

test("required steps come first, optional ones after, each in its own order", () => {
  const steps = buildSetupSteps(facts({ todo: [todo({ id: "phone", go: "phone-number", required: false }), todo({ id: "secret", go: "add-secret", manual: true })] }));
  assert.deepEqual(steps.map((s) => s.id), ["_model", "_channel", "secret", "phone", "_google"]);
  assert.equal(steps.find((s) => s.id === "secret")?.manual, true);
});

test("an item with no page goes to the Template tab; owner confirmations stay there", () => {
  const steps = buildSetupSteps(facts({ todo: [todo({ id: "_restart", label: "Restart the agent" }), todo({ id: "_confirm-mail", label: "An owner has to confirm: mail" })] }));
  const restart = steps.find((s) => s.id === "_restart");
  assert.equal(restart?.href, "/dashboard/agents/vm1#template");
  assert.equal(restart?.icon, "restart");
  assert.equal(steps.some((s) => s.id === "_confirm-mail"), false);
});

test("the next step skips what is done and what was skipped, and counts in the whole list", () => {
  const steps = buildSetupSteps(facts({ todo: [todo({ id: "secret", go: "add-secret" })] }));
  assert.deepEqual(nextSetupStep(steps, new Set()), { step: steps[1], number: 2, total: 4 });
  assert.equal(nextSetupStep(steps, new Set(["_channel"]))?.step.id, "secret");
  assert.equal(nextSetupStep(steps, new Set(["_channel", "secret"]))?.step.id, "_google");
  assert.equal(nextSetupStep(steps, new Set(["_channel", "secret", "_google"])), null);
});

test("required left: optional steps alone do not count", () => {
  assert.equal(hasRequiredLeft(buildSetupSteps(facts({ channel: true }))), false);
  assert.equal(hasRequiredLeft(buildSetupSteps(facts())), true);
});

test("a required step is skipped for a week, an optional one for good", () => {
  const now = new Date("2026-11-08T12:00:00Z");
  let skips = skipStep([], { id: "_channel", required: true }, now);
  skips = skipStep(skips, { id: "_google", required: false }, now);
  assert.deepEqual(skips, [
    { id: "_channel", until: now.getTime() / 1000 + 7 * 24 * 3600 },
    { id: "_google", until: null },
  ]);
  const later = new Date("2026-11-16T12:00:00Z");
  assert.deepEqual(parseSetupSkips(formatSetupSkips(skips), now).map((s) => s.id), ["_channel", "_google"]);
  assert.deepEqual(parseSetupSkips(formatSetupSkips(skips), later).map((s) => s.id), ["_google"]);
  // Skipping it again moves it to the end, and keeps one entry.
  assert.deepEqual(skipStep(skips, { id: "_channel", required: true }, later).map((s) => s.id), ["_google", "_channel"]);
});

test("skips survive the cookie round trip, decoded already or not, and the list stays short", () => {
  const now = new Date("2026-11-08T12:00:00Z");
  const skips = ["_channel", "bundle-1:secret", "_need-mail-secret:TOKEN"].map((id) => ({ id, until: null }));
  assert.deepEqual(parseSetupSkips(formatSetupSkips(skips), now), skips);
  assert.deepEqual(parseSetupSkips(decodeURIComponent(formatSetupSkips(skips)), now), skips);
  assert.deepEqual(parseSetupSkips("%E0%A4%A", now), [{ id: "%E0%A4%A", until: null }]);
  assert.deepEqual(parseSetupSkips(undefined, now), []);
  let many: ReturnType<typeof skipStep> = [];
  for (let i = 0; i < 30; i++) many = skipStep(many, { id: `step-${i}`, required: false }, now);
  assert.equal(many.length, 20);
  assert.equal(many.at(-1)?.id, "step-29");
});
