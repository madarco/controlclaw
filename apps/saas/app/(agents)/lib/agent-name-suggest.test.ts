/**
 * Unit tests for the onboarding name suggestion: the model and the availability check are mocked.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(agents)/lib/agent-name-suggest.test.ts"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { buildAgentNamePrompt, cleanSuggestion, fallbackAgentName, suggestAgentName, type AgentNameDeps } from "./agent-name-suggest";

type Raw = Array<{ name: string; subdomain: string }>;

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
};

/** A model that answers each call with the next list (or text), and records the prompts it saw. */
function mockModel(answers: Array<Raw | string>) {
  const prompts: string[] = [];
  let call = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      const answer = answers[Math.min(call++, answers.length - 1)]!;
      const text = typeof answer === "string" ? answer : JSON.stringify({ suggestions: answer });
      return { content: [{ type: "text", text }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] };
    },
  });
  return { model, prompts, calls: () => call };
}

/** An availability check where `taken` are taken, and that records what it was asked. */
function availability(taken: string[]) {
  const asked: string[][] = [];
  const unavailable = async (slugs: string[]) => {
    asked.push(slugs);
    return new Set(slugs.filter((s) => taken.includes(s)));
  };
  return { unavailable, asked };
}

const MARCO = { personName: "Marco D'Alia", email: "marco4@example.com" };

const ROUND_1: Raw = [
  { name: "Marcobot", subdomain: "marcobot" },
  { name: "Marco's Assistant", subdomain: "marco-dalia" },
  { name: "Dalia", subdomain: "dalia-assistant" },
];
const ROUND_2: Raw = [
  { name: "Madarco Assistant", subdomain: "madarco-assistant" },
  { name: "Marco's Aide", subdomain: "marco-aide" },
];

test("the first choice is free: it is taken, after one call and one check", async () => {
  const { model, calls } = mockModel([ROUND_1]);
  const { unavailable, asked } = availability([]);
  const got = await suggestAgentName(MARCO, { model, unavailable });
  assert.deepEqual(got, { name: "Marcobot", slug: "marcobot", source: "model" });
  assert.equal(calls(), 1);
  assert.deepEqual(asked, [["marcobot", "marco-dalia", "dalia-assistant"]]);
});

test("the first choice is taken: the next free one in order", async () => {
  const { model } = mockModel([ROUND_1]);
  const { unavailable } = availability(["marcobot"]);
  assert.deepEqual(await suggestAgentName(MARCO, { model, unavailable }), { name: "Marco's Assistant", slug: "marco-dalia", source: "model" });
});

test("all taken: a second round, told which are taken", async () => {
  const { model, prompts, calls } = mockModel([ROUND_1, ROUND_2]);
  const { unavailable, asked } = availability(["marcobot", "marco-dalia", "dalia-assistant"]);
  const got = await suggestAgentName(MARCO, { model, unavailable });
  assert.deepEqual(got, { name: "Madarco Assistant", slug: "madarco-assistant", source: "model" });
  assert.equal(calls(), 2);
  assert.ok(!prompts[0]!.includes("Taken subdomains"));
  assert.ok(prompts[1]!.includes("marcobot, marco-dalia, dalia-assistant"));
  assert.deepEqual(asked[1], ["madarco-assistant", "marco-aide"]);
});

test("a subdomain repeated in a later round is not checked again", async () => {
  const { model } = mockModel([ROUND_1, [{ name: "Marcobot", subdomain: "marcobot" }, ...ROUND_2]]);
  const { unavailable, asked } = availability(["marcobot", "marco-dalia", "dalia-assistant"]);
  await suggestAgentName(MARCO, { model, unavailable });
  assert.deepEqual(asked[1], ["madarco-assistant", "marco-aide"]);
});

test("every round taken: capped, then the person's name with the first free suffix", async () => {
  const { model, calls } = mockModel([ROUND_1]);
  const { unavailable } = availability(["marcobot", "marco-dalia", "dalia-assistant", "marco-d-alia"]);
  const got = await suggestAgentName(MARCO, { model, unavailable, rounds: 3 });
  assert.equal(calls(), 3);
  assert.deepEqual(got, { name: "Marco D'Alia", slug: "marco-d-alia-2", source: "fallback" });
});

test("invalid output is dropped before the check: bad characters, reserved, too short, too long, dash at the end", async () => {
  const { model } = mockModel([
    [
      { name: "Marco Bot", subdomain: "marco.bot" },
      { name: "Firewall", subdomain: "mitm-marco" },
      { name: "Mb", subdomain: "mb" },
      { name: "Long", subdomain: "m".repeat(40) },
      { name: "Dash", subdomain: "marco-" },
      { name: "", subdomain: "empty-name" },
      { name: "x".repeat(70), subdomain: "long-name" },
      { name: "  Marco   Bot ", subdomain: " MarcoBot " },
    ],
  ]);
  const { unavailable, asked } = availability([]);
  const got = await suggestAgentName(MARCO, { model, unavailable });
  assert.deepEqual(got, { name: "Marco Bot", slug: "marcobot", source: "model" });
  assert.deepEqual(asked, [["marcobot"]]);
});

test("output that is not the schema: no second call, the fallback", async () => {
  const { model, calls } = mockModel(["Sure! Here are some names: Marcobot"]);
  const { unavailable } = availability([]);
  assert.deepEqual(await suggestAgentName(MARCO, { model, unavailable }), { name: "Marco D'Alia", slug: "marco-d-alia", source: "fallback" });
  assert.equal(calls(), 1);
});

test("only invalid names in every round: the fallback, after the capped rounds", async () => {
  const { model, calls } = mockModel([[{ name: "Bad", subdomain: "bad name!" }]]);
  const { unavailable } = availability([]);
  const got = await suggestAgentName(MARCO, { model, unavailable, rounds: 2 });
  assert.equal(got?.source, "fallback");
  assert.equal(calls(), 2);
});

test("a model that does not answer in time: the fallback, within the timeout", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: (options) =>
      new Promise((_resolve, reject) => {
        options.abortSignal?.addEventListener("abort", () => reject(options.abortSignal?.reason ?? new Error("aborted")));
      }),
  });
  const { unavailable } = availability([]);
  const started = Date.now();
  const got = await suggestAgentName(MARCO, { model, unavailable, roundTimeoutMs: 50, totalTimeoutMs: 200 });
  assert.ok(Date.now() - started < 1000, "returns soon after the timeout");
  assert.deepEqual(got, { name: "Marco D'Alia", slug: "marco-d-alia", source: "fallback" });
});

test("a model that throws (no credential, refused): the fallback", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("Unauthenticated request to AI Gateway");
    },
  });
  const { unavailable } = availability([]);
  assert.equal((await suggestAgentName(MARCO, { model, unavailable }))?.source, "fallback");
});

test("past the total deadline, no further round is started", async () => {
  let t = 0;
  const { model, calls } = mockModel([ROUND_1, ROUND_2, [{ name: "Never", subdomain: "never-asked" }]]);
  const unavailable: AgentNameDeps["unavailable"] = async (slugs) => {
    t += 5_000;
    return new Set(slugs);
  };
  const got = await suggestAgentName(MARCO, { model, unavailable, now: () => t, totalTimeoutMs: 8_000 });
  assert.equal(calls(), 2);
  assert.equal(got?.source, "fallback");
});

test("the availability check failing is an error the caller handles", async () => {
  const { model } = mockModel([ROUND_1]);
  await assert.rejects(
    suggestAgentName(MARCO, {
      model,
      unavailable: async () => {
        throw new Error("db down");
      },
    }),
  );
});

test("the fallback: no name, or an email as the name, gives nothing, as before", async () => {
  const { unavailable } = availability([]);
  assert.equal(await fallbackAgentName({ personName: "", email: "a@b.co" }, unavailable), null);
  assert.equal(await fallbackAgentName({ personName: "a@b.co", email: "a@b.co" }, unavailable), null);
  assert.equal(await fallbackAgentName({ personName: "李", email: "a@b.co" }, unavailable), null);
});

test("the fallback keeps the base subdomain when every suffix is taken", async () => {
  const { unavailable } = availability(["jo", "jo-2", "jo-3", "jo-4", "jo-5"]);
  assert.deepEqual(await fallbackAgentName({ personName: "Jo", email: "jo@x.co" }, unavailable), { name: "Jo", slug: "jo", source: "fallback" });
});

test("the prompt carries the name, the email, and the organization only when it is not the email", () => {
  const p = buildAgentNamePrompt({ personName: " Marco ", email: "marco4@example.com", organizationName: "marco4@example.com" }, []);
  assert.ok(p.includes('"Marco"') && p.includes('"marco4@example.com"'));
  assert.ok(!p.includes("Organization"));
  assert.ok(buildAgentNamePrompt({ ...MARCO, organizationName: "Madarco" }, []).includes('Organization: "Madarco"'));
});

test("cleanSuggestion lowercases and trims the subdomain, and collapses spaces in the name", () => {
  assert.deepEqual(cleanSuggestion({ name: " Ops  Runner ", subdomain: " Ops-Runner " }), { name: "Ops Runner", slug: "ops-runner" });
  assert.equal(cleanSuggestion({ name: "Pool", subdomain: "p-abcdefghijklmnopqrstuvwx" }), null);
});
