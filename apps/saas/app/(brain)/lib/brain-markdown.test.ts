import test from "node:test";
import assert from "node:assert/strict";
import { formatCost, kindLabel, linkWikilinks, localDay, plainWikilinks, slugFromHash, slugify, splitFrontmatter } from "./brain-markdown";

test("splits the frontmatter off", () => {
  assert.deepEqual(splitFrontmatter("---\ntype: person\ntitle: A\n---\n# A\n"), { frontmatter: "type: person\ntitle: A", body: "# A\n" });
  assert.deepEqual(splitFrontmatter("# No head\n"), { frontmatter: "", body: "# No head\n" });
});

test("links wikilinks, not inside code", () => {
  assert.equal(
    linkWikilinks("Met [[people/alice-smith]] at [[companies/acme|Acme]]."),
    "Met [people/alice-smith](#slug=people%2Falice-smith) at [Acme](#slug=companies%2Facme).",
  );
  assert.equal(linkWikilinks("`[[x]]` and\n```\n[[y]]\n```"), "`[[x]]` and\n```\n[[y]]\n```");
  assert.equal(linkWikilinks("[[Meetings/2026-11-18 Acme renewal]]"), "[Meetings/2026-11-18 Acme renewal](#slug=meetings%2F2026-11-18-acme-renewal)");
});

test("wikilinks as plain text", () => {
  assert.equal(plainWikilinks("CFO at [[Companies/Acme|Acme]], met [[people/bob]]."), "CFO at Acme, met people/bob.");
  assert.equal(plainWikilinks("Works at [[companies/acme|Ac"), "Works at ");
});

test("slugs as GBrain makes them", () => {
  assert.equal(slugify("Meetings/2026-11-18 Acme renewal"), "meetings/2026-11-18-acme-renewal");
  assert.equal(slugify(" People / Zoë O'Brien "), "people/zoë-o-brien");
  assert.equal(slugify("people/alice#Role"), "people/alice");
  assert.equal(slugify("notes/a--b.md"), "notes/a--b");
});

test("reads the slug from the address", () => {
  assert.equal(slugFromHash("#slug=people%2Falice"), "people/alice");
  assert.equal(slugFromHash("#other"), null);
  assert.equal(slugFromHash("#slug=%E0%A4%A"), null);
});

test("names kinds, days and costs", () => {
  assert.equal(kindLabel("person"), "People");
  assert.equal(kindLabel("calendar-event"), "Calendar events");
  assert.equal(kindLabel("custom_kind"), "Custom kind");
  assert.equal(localDay("not a date"), null);
  assert.equal(localDay(new Date(2026, 10, 19, 23, 30).toISOString()), "2026-11-19");
  assert.equal(formatCost(0.0123), "$0.012");
  assert.equal(formatCost(0.0004), "under $0.001");
  assert.equal(formatCost(0.25), "$0.25");
  assert.equal(formatCost(null), null);
});

test("frontmatter as page details", async () => {
  const { frontmatterProps } = await import("./brain-markdown");
  assert.deepEqual(
    frontmatterProps('type: person\ntitle: Lucia\nrole: CFO\ncompany: "[[companies/acme|Acme Corp]]"\ntags: [vip, "renewal"]\nnested:\n  a: 1\nemail_address: lucia@acme.example\nempty:'),
    [
      { label: "Role", value: "CFO" },
      { label: "Company", value: "[[companies/acme|Acme Corp]]" },
      { label: "Tags", value: "vip, renewal" },
      { label: "Email address", value: "lucia@acme.example" },
    ],
  );
  assert.deepEqual(frontmatterProps("notes: |-\n  long\nrole: CFO # interim\nlink: &a x"), [{ label: "Role", value: "CFO" }]);
  assert.deepEqual(frontmatterProps(""), []);
  assert.equal(frontmatterProps("a: 1\nb: 2\nc: 3", 2).length, 2);
});

test("outgoing links, each once, not in code", async () => {
  const { outgoingLinks } = await import("./brain-markdown");
  assert.deepEqual(outgoingLinks("See [[companies/acme|Acme]] and [[Meetings/2026-11-18 Acme renewal]], again [[companies/acme]]. `[[not/this]]`"), [
    { slug: "companies/acme", label: "Acme" },
    { slug: "meetings/2026-11-18-acme-renewal", label: "Meetings/2026-11-18 Acme renewal" },
  ]);
});

test("changes per week, oldest first", async () => {
  const { perWeek } = await import("./brain-markdown");
  const now = Date.parse("2026-11-23T12:00:00Z");
  const d = (days: number) => new Date(now - days * 86_400_000).toISOString();
  assert.deepEqual(perWeek([d(0.5), d(1), d(8), d(13), d(200), "nope", d(-1)], 3, now), [0, 2, 2]);
});

test("timeline dates as days", async () => {
  const { timelineDate } = await import("./brain-markdown");
  assert.equal(timelineDate("2026-11-23T00:00:00.000Z"), timelineDate("2026-11-23"));
  assert.match(timelineDate("2026-11-23"), /23/);
  assert.equal(timelineDate("last spring"), "last spring");
  assert.equal(timelineDate("2026-11-23T10:30:00Z"), "2026-11-23T10:30:00Z");
});

test("GBrain's own frontmatter is not a page detail", async () => {
  const { frontmatterProps } = await import("./brain-markdown");
  assert.deepEqual(frontmatterProps("role: CFO\ntrust_tier: agent_written\ningested_at: '2026-11-23T14:17:04.707Z'\nsource_kind: mcp:put_page\ningested_via: mcp:put_page"), [{ label: "Role", value: "CFO" }]);
});
