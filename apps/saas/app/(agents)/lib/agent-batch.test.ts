/**
 * Unit test for the batch list: CSV rows, proposed subdomains, a row's own problems.
 * Run: npx tsx "app/(agents)/lib/agent-batch.test.ts"
 */
import assert from "node:assert/strict";
import { BATCH_MAX_ROWS, CSV_MAX_CHARS, memberRows, parseBatchCsv, parseCsvRecords, rowShapeProblem, withProposedSlugs } from "./agent-batch";

let fails = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

console.log("agent batch: CSV");
check("plain rows are name, note, subdomain, and a missing subdomain comes from the name", () => {
  assert.deepEqual(parseBatchCsv("Anna,for Anna in sales,anna-bot\nBen Smith,for Ben\nCleo").rows, [
    { name: "Anna", slug: "anna-bot", note: "for Anna in sales" },
    { name: "Ben Smith", slug: "ben-smith", note: "for Ben" },
    { name: "Cleo", slug: "cleo" },
  ]);
});
check("a header line names the columns, in any order, and is not a row", () => {
  assert.deepEqual(parseBatchCsv("Subdomain,Name,Note\r\nanna-bot,Anna,sales\r\n,Ben,\r\n").rows, [
    { name: "Anna", slug: "anna-bot", note: "sales" },
    { name: "Ben", slug: "ben" },
  ]);
});
check("a first row whose name is Agent or Name is a row, not a header", () => {
  assert.deepEqual(parseBatchCsv("Agent, for Anna, anna\nBen, for Ben, ben").rows, [
    { name: "Agent", slug: "anna", note: "for Anna" },
    { name: "Ben", slug: "ben", note: "for Ben" },
  ]);
});
check("a very long field is cut to what a request carries, and its row is the one reported", () => {
  const row = parseBatchCsv(`Anna,${"x".repeat(5000)}`).rows[0]!;
  assert.equal(row.note!.length, 400);
  assert.equal(rowShapeProblem(row)?.problem, "note");
});
check("quoted fields keep commas, quotes and line breaks; empty lines and a BOM are dropped", () => {
  assert.deepEqual(parseCsvRecords('﻿"Anna, the first","says ""hi""\nto all"\n\n  \nBen'), [["Anna, the first", 'says "hi"\nto all'], ["Ben"]]);
});
check("semicolons and tabs are taken as the separator when there is no comma", () => {
  assert.deepEqual(parseBatchCsv("Anna;sales;anna-bot").rows, [{ name: "Anna", slug: "anna-bot", note: "sales" }]);
  assert.deepEqual(parseBatchCsv("Anna\tsales").rows, [{ name: "Anna", slug: "anna", note: "sales" }]);
});
check("a comma inside quotes on the first line does not decide the separator", () => {
  assert.deepEqual(parseBatchCsv('"Rossi, Anna";for Anna;anna-bot\nBen;for Ben;ben').rows, [
    { name: "Rossi, Anna", slug: "anna-bot", note: "for Anna" },
    { name: "Ben", slug: "ben", note: "for Ben" },
  ]);
  assert.deepEqual(parseCsvRecords('"a,b"\tc'), [["a,b", "c"]]);
});
check("a quote after spaces opens a quoted field; one in the middle of a field is a character", () => {
  assert.deepEqual(parseCsvRecords('  "a, b" ,5" disk'), [["a, b", '5" disk']]);
});
check("a list over the limit is refused whole, pasted or uploaded, and a large one inside it is read quickly", () => {
  assert.deepEqual(parseBatchCsv("x".repeat(CSV_MAX_CHARS + 1)), { rows: [], dropped: 0, tooLarge: true });
  // Mostly spaces and quotes: the shape that made the old check on every quote slow.
  const blob = `${" ".repeat(40_000)}"${'" "'.repeat(15_000)}`;
  const started = Date.now();
  parseBatchCsv(blob.slice(0, CSV_MAX_CHARS));
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
});
check("rows past the cap are dropped and counted", () => {
  const parsed = parseBatchCsv(Array.from({ length: BATCH_MAX_ROWS + 3 }, (_, i) => `Agent ${i}`).join("\n"));
  assert.equal(parsed.rows.length, BATCH_MAX_ROWS);
  assert.equal(parsed.dropped, 3);
});
check("a subdomain typed in capitals is lowered; an empty file has no rows", () => {
  assert.equal(parseBatchCsv("Anna,,Anna-Bot").rows[0]!.slug, "anna-bot");
  assert.deepEqual(parseBatchCsv(" \n"), { rows: [], dropped: 0 });
});

console.log("agent batch: proposed subdomains");
check("two rows with one name do not get one subdomain, and a given one is kept", () => {
  assert.deepEqual(
    withProposedSlugs([{ name: "Anna" }, { name: "Anna" }, { name: "Other", slug: "anna-3" }, { name: "anna" }]).map((r) => r.slug),
    ["anna", "anna-2", "anna-3", "anna-4"],
  );
});
check("an apostrophe in a name does not become a dash", () => {
  assert.equal(withProposedSlugs([{ name: "Ben's agent" }])[0]!.slug, "bens-agent");
});
check("a row with no name gets no subdomain", () => {
  assert.equal(withProposedSlugs([{ name: " " }])[0]!.slug, "");
});
check("a member's agent is named after the person, and namesakes get different subdomains", () => {
  assert.deepEqual(memberRows([{ name: "Anna Rossi", email: "a@x.io" }, { name: "Anna Bianchi", email: "b@x.io" }, { name: "", email: "dev.ops@x.io" }]), [
    { name: "Anna's agent", slug: "anna-agent", note: "for Anna Rossi" },
    { name: "Anna's agent", slug: "anna-agent-2", note: "for Anna Bianchi" },
    { name: "dev.ops's agent", slug: "dev-ops-agent", note: "for dev.ops" },
  ]);
});

console.log("agent batch: a row's own problems");
check("no name, a bad or reserved subdomain and a long note are each named", () => {
  assert.equal(rowShapeProblem({ name: "", slug: "a" })?.problem, "name");
  assert.equal(rowShapeProblem({ name: "A", slug: "" })?.problem, "subdomain");
  assert.equal(rowShapeProblem({ name: "A", slug: "Has Space" })?.problem, "subdomain");
  assert.match(rowShapeProblem({ name: "A", slug: "mitm-abc" })?.message ?? "", /reserved/);
  assert.equal(rowShapeProblem({ name: "A", slug: "a", note: "x".repeat(201) })?.problem, "note");
  assert.equal(rowShapeProblem({ name: "A", slug: "a-1", note: "for A" }), null);
});

console.log(fails ? `\n${fails} check(s) failed` : "\nall checks passed");
process.exit(fails ? 1 : 0);
