/**
 * Small text helpers for the brain's pages (`components/box`), pure so they are unit tested.
 */

/** A page's YAML frontmatter and the body after it. No frontmatter: an empty head. */
export function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!m) return { frontmatter: "", body: content };
  return { frontmatter: m[1], body: content.slice(m[0].length) };
}

/** `[[target]]` and `[[target|label]]`. One pattern for the preview's links and the plain views. */
const WIKILINK = /\[\[([^\]|\n]{1,300})(?:\|([^\]\n]{1,300}))?\]\]/g;

/**
 * Our best guess at the slug GBrain gives a page name: an `#anchor` and a `.md` dropped, each part
 * lowercased, anything but letters, digits, `.`, `_` and `-` a dash
 * (`Meetings/2026-11-18 Acme renewal` → `meetings/2026-11-18-acme-renewal`). When the guess is
 * wrong, the brain looks the name up the way GBrain's fuzzy match does.
 */
export function slugify(name: string): string {
  return name
    .replace(/#.*$/, "")
    .replace(/\.md$/i, "")
    .split("/")
    .map((part) =>
      part
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}._-]+/gu, "-")
        .replace(/^-+|-+$/g, ""),
    )
    .filter(Boolean)
    .join("/");
}

/**
 * GBrain's `[[slug]]` and `[[slug|label]]` links as Markdown links to the page inside these pages
 * (`#slug=`), for the preview only. Inside code they are left alone.
 */
export function linkWikilinks(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(WIKILINK, (_m, target: string, label?: string) => {
            const slug = slugify(target);
            const text = (label ?? target).trim().replace(/[[\]]/g, "");
            return `[${text}](#slug=${encodeURIComponent(slug)})`;
          }),
    )
    .join("");
}

/**
 * `[[slug|label]]` as its label and `[[slug]]` as the slug, for one line of plain text. A link cut
 * off at the end (a search hit is cut) goes.
 */
export function plainWikilinks(text: string): string {
  return text.replace(WIKILINK, (_m, target: string, label?: string) => (label ?? target).trim()).replace(/\[\[[^\]]*$/, "");
}

/** The slug a `#slug=` address names, or null. */
export function slugFromHash(hash: string): string | null {
  const m = /^#slug=(.+)$/.exec(hash);
  if (!m) return null;
  try {
    const slug = decodeURIComponent(m[1]).trim();
    return slug ? slug : null;
  } catch {
    return null;
  }
}

/** GBrain's kind names, for people (`brain-kinds.ts`, the one list the console shares). */
export { kindLabel } from "./brain-kinds";

/** The local calendar day of an ISO time, as `YYYY-MM-DD`, for grouping. */
export function localDay(iso: string): string | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** What an answer cost, for a person: "$0.012", "under $0.001". */
export function formatCost(usd: number | null | undefined): string | null {
  if (usd == null || !Number.isFinite(usd) || usd < 0) return null;
  if (usd === 0) return "$0";
  if (usd < 0.001) return "under $0.001";
  return `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`;
}

/** Frontmatter keys a page's header already shows, or that are not for people. */
const HIDDEN_PROPS = new Set([
  "title",
  "type",
  "slug",
  "revision",
  "id",
  "source",
  "source_id",
  "visibility",
  // What GBrain stamps on every save (v0.60.723.0), for itself.
  "trust_tier",
  "ingested_at",
  "ingested_via",
  "source_kind",
]);

/**
 * A page's details from its frontmatter, for the header (`Role: CFO`): top-level `key: value`
 * lines and one-line lists (`[a, b]`), in order, at most `max`. Nested blocks and multi-line values
 * are left to the Markdown, which is still there on Edit.
 */
export function frontmatterProps(frontmatter: string, max = 8): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = [];
  for (const line of frontmatter.split(/\r?\n/)) {
    const m = /^([A-Za-z][\w-]{0,40}):[ \t]*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1]!;
    let value = m[2]!.trim();
    // A block (`|`, `>-`), an anchor or a tag is not a one-line value.
    if (HIDDEN_PROPS.has(key.toLowerCase()) || !value || /^[|>&!]/.test(value) || value === "null" || value === "~") continue;
    // A comment after an unquoted value is not part of it.
    if (!/^["'[]/.test(value)) value = value.replace(/\s+#.*$/, "").trim();
    const list = /^\[(.*)\]$/.exec(value);
    if (list) {
      value = list[1]!
        .split(",")
        .map((v) => v.trim().replace(/^(["'])(.*)\1$/, "$2"))
        .filter(Boolean)
        .join(", ");
    } else {
      value = value.replace(/^(["'])(.*)\1$/, "$2");
    }
    if (!value) continue;
    const words = key.replace(/[-_]+/g, " ");
    out.push({ label: words.charAt(0).toUpperCase() + words.slice(1), value });
    if (out.length >= max) break;
  }
  return out;
}

/** The pages a page links to (`[[target]]`, `[[target|label]]`), each once, in order; not inside code. */
export function outgoingLinks(markdown: string): { slug: string; label: string }[] {
  const seen = new Map<string, string>();
  markdown.split(/(```[\s\S]*?```|`[^`\n]*`)/).forEach((part, i) => {
    if (i % 2 === 1) return;
    for (const m of part.matchAll(WIKILINK)) {
      const slug = slugify(m[1]!);
      if (slug && !seen.has(slug)) seen.set(slug, (m[2] ?? m[1]!).trim().replace(/[[\]]/g, ""));
    }
  });
  return [...seen].map(([slug, label]) => ({ slug, label }));
}

/** How many of `times` fall in each of the last `weeks` weeks (7-day spans ending now), oldest first. */
export function perWeek(times: readonly string[], weeks: number, now = Date.now()): number[] {
  const out = new Array<number>(weeks).fill(0);
  const span = 7 * 86_400_000;
  for (const iso of times) {
    const t = Date.parse(iso);
    if (Number.isNaN(t) || t > now) continue;
    const back = Math.floor((now - t) / span);
    if (back < weeks) out[weeks - 1 - back]! += 1;
  }
  return out;
}

/**
 * A timeline date as people read it: GBrain sends a day as `2026-11-23` or as midnight UTC
 * (`2026-11-23T00:00:00.000Z`), both shown as that calendar day ("23 Nov 2026"). Anything else
 * is shown as it came.
 */
export function timelineDate(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.0+)?Z)?$/.exec(date.trim());
  if (!m) return date;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
