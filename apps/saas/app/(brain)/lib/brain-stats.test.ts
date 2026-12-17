import test from "node:test";
import assert from "node:assert/strict";
import { allowedTypeCounts, BRAIN_PAGE_TYPES, categoryLabel, changesLine, filterFeed, foldCategories, median, opGroup, OTHER_OPS, SAVE_OPS, SEARCH_OPS, typeChanges, type BrainFeedItem } from "./brain-stats";

test("operations: searches, saves, and the rest", () => {
  assert.equal(opGroup("search"), "search");
  assert.equal(opGroup("query"), "search");
  assert.equal(opGroup("put_page"), "save");
  assert.equal(opGroup("add_timeline_entry"), "save");
  assert.equal(opGroup("get_page"), "other");
  assert.equal(opGroup("something_new"), "other");
  const all = [...SEARCH_OPS, ...SAVE_OPS, ...OTHER_OPS];
  assert.equal(new Set(all).size, all.length, "an operation is in two lists");
});

test("category names: GBrain's types under friendly names, unknown ones capitalised", () => {
  assert.equal(categoryLabel("person"), "People");
  assert.equal(categoryLabel("calendar-event"), "Calendar events");
  assert.equal(categoryLabel("support_ticket"), "Support ticket");
  assert.equal(categoryLabel("x"), "X");
});

test("tiles: biggest first, types under 1% and `other` folded into Other, last", () => {
  const { total, items } = foldCategories({ person: 500, company: 300, meeting: 190, note: 5, quirk: 4, other: 1 });
  assert.equal(total, 1000);
  assert.deepEqual(
    items.map((i) => [i.key, i.count, i.pct]),
    [
      ["person", 500, 50],
      ["company", 300, 30],
      ["meeting", 190, 19],
      ["other", 10, 1],
    ],
  );
  assert.deepEqual(foldCategories({}), { total: 0, items: [] });
});

test("changes between two readings, biggest first; a type that went away counts down", () => {
  const c = typeChanges({ person: 10, meeting: 4, note: 2 }, { person: 12, meeting: 8, project: 1 });
  assert.deepEqual(
    c.map((x) => [x.key, x.delta]),
    [
      ["meeting", 4],
      ["note", -2],
      ["person", 2],
      ["project", 1],
    ],
  );
  assert.equal(changesLine(c, 3), "+4 Meetings, −2 Notes, +2 People and 1 more");
  assert.deepEqual(typeChanges({ a: 1 }, { a: 1 }), []);
});

test("median", () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([1, 2, 3, 10]), 2.5);
});

test("a category filter keeps only its change lines, cut to it; saves are not tied to a type", () => {
  const feed: BrainFeedItem[] = [
    { kind: "saves", id: "s", at: "2026-10-23T10:00:00Z", agentVmId: "a", agentName: "a", count: 3 },
    {
      kind: "changes",
      id: "c",
      at: "2026-10-23T09:00:00Z",
      changes: [
        { key: "meeting", label: "Meetings", delta: 4 },
        { key: "person", label: "People", delta: 2 },
        { key: "tiny", label: "Tiny", delta: 1 },
      ],
    },
  ];
  const items = foldCategories({ meeting: 100, person: 100, tiny: 1 }).items;
  assert.equal(filterFeed(feed, null, items).length, 2);
  const meetings = filterFeed(feed, "meeting", items);
  assert.equal(meetings.length, 1);
  assert.deepEqual(meetings[0]!.kind === "changes" && meetings[0]!.changes.map((c) => c.key), ["meeting"]);
  // `tiny` is under 1%, so it is on the Other tile.
  const other = filterFeed(feed, "other", items);
  assert.deepEqual(other[0]!.kind === "changes" && other[0]!.changes.map((c) => c.key), ["tiny"]);
  assert.equal(filterFeed(feed, "company", items).length, 0);
});

test("only GBrain's base types are kept by name; any other type is Other", () => {
  assert.deepEqual(allowedTypeCounts({ person: 2, "acme-merger-secret": 3, other: 1, meeting: 0 }), { person: 2, other: 4 });
  assert.ok(BRAIN_PAGE_TYPES.every((t) => categoryLabel(t) !== t), "every allowed type has a friendly name");
});
