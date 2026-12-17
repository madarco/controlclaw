/**
 * The migration journal has to be in order, and getting it wrong is silent.
 *
 * Drizzle decides what to apply with, in effect:
 *
 *     if (!lastApplied || Number(lastApplied.created_at) < entry.when) apply(entry)
 *
 * `lastApplied` is the newest row in the migrations table. So a journal entry whose `when` is
 * **earlier** than one already applied is not an error — it is skipped, quietly, forever. The
 * database ends up missing a migration that every checkout believes has run.
 *
 * That is not hypothetical. Two branches each generated a migration, both were numbered 0059, and one
 * was renumbered to 0060 to make room — which is only safe if the renumbered entry also carries the
 * later timestamp. Renaming the file does not do that on its own.
 *
 * Run: npx tsx lib/db/migrations.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// `import.meta.dirname` is undefined when tsx compiles this to CJS, so resolve from the repo instead.
const DIR = join(process.cwd(), "lib", "db", "migrations");
const journal = JSON.parse(readFileSync(join(DIR, "meta", "_journal.json"), "utf8")) as {
  entries: Array<{ idx: number; when: number; tag: string }>;
};

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (e) {
    fails++;
    console.error(`FAIL  ${name}\n      ${(e as Error).message}`);
  }
};

t("the migration this branch adds carries the newest `when`", () => {
  /**
   * The rule has been loosened twice, and this is why.
   *
   * It began as "every entry is later than the one before it", which held while branches merged in
   * number order. They stopped doing that: numbers are handed out per task up front, so a
   * higher-numbered migration can reach `main` first. #196 then allowed exactly one backwards pair,
   * provided the entry it went backwards from held the newest `when` — the migration that branch was
   * adding.
   *
   * That does not survive the next merge. `main` now carries 0066 before 0068 with a later `when`,
   * which is a permanent fact of its history: 0066 was stamped past everything so it would run on a
   * database that already had 0068, and both have long since been applied. The moment ANY new branch
   * adds a migration, its `when` becomes the newest, 0066 stops being the newest, and that backwards
   * pair — which is settled, applied and harmless — fails a check about the future.
   *
   * So the invariant is stated about the only entry a branch can still get wrong: its own.
   *
   * Drizzle applies an entry only when its `when` beats the newest `created_at` in the migrations
   * table. On a database that is up to date with `main`, that is the greatest `when` in `main`'s
   * journal. So the migration a branch adds has to hold the greatest `when` in the whole file, and
   * everything already merged is none of this test's business — it has run everywhere it was going
   * to run.
   *
   * Position is how the file identifies "the one being added": `drizzle-kit generate` appends, so a
   * new migration is the last entry. The original bug this file was written for (a migration
   * renumbered without its `when` being moved) still fails here, because a renumbered entry that was
   * never restamped is last in the array without the greatest `when`.
   *
   * If you ever have to place an entry mid-array to keep `idx` increasing — the way #196 placed 0066
   * — then it is the added one and this check needs changing with it. What must not change is the
   * thing being checked: the entry you are adding carries the greatest `when` in the journal, or it
   * is skipped in silence on every database that is already current.
   */
  const last = journal.entries[journal.entries.length - 1]!;
  const newest = Math.max(...journal.entries.map((e) => e.when));
  assert.equal(
    last.when,
    newest,
    `${last.tag} (when=${last.when}) is the migration being added but is not the newest entry in the ` +
      `journal (${newest} is). Drizzle would skip it, silently and for ever, on every database that is ` +
      "already up to date with main. Set its `when` to Date.now() after rebasing.",
  );
});

t("no two entries share a `when`", () => {
  // Drizzle compares with `<`, so two entries on the same millisecond make the second one a coin toss.
  const seen = new Map<number, string>();
  for (const e of journal.entries) {
    const clash = seen.get(e.when);
    assert.ok(!clash, `${e.tag} and ${clash} share when=${e.when}`);
    seen.set(e.when, e.tag);
  }
});

t("idx is strictly increasing (gaps are fine; going backwards is not)", () => {
  for (let i = 1; i < journal.entries.length; i++) {
    assert.ok(journal.entries[i]!.idx > journal.entries[i - 1]!.idx, `idx went backwards at ${journal.entries[i]!.tag}`);
  }
});

t("each tag's number matches its idx", () => {
  for (const e of journal.entries) {
    const n = Number(e.tag.slice(0, 4));
    assert.equal(n, e.idx, `${e.tag} is recorded at idx ${e.idx}`);
  }
});

t("every journal entry has a .sql file, and every .sql file is in the journal", () => {
  const onDisk = readdirSync(DIR).filter((f) => f.endsWith(".sql")).map((f) => f.replace(/\.sql$/, "")).sort();
  const inJournal = journal.entries.map((e) => e.tag).sort();
  assert.deepEqual(onDisk, inJournal, "a migration exists on disk that nothing will run, or vice versa");
});

if (fails) {
  console.error(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nmigrations: journal is in order");
