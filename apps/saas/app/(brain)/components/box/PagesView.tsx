"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Link2, Loader2, Pencil, Search } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { FileEditor, type SaveOutcome } from "@/app/(files)/components/FileEditor";
import type { Preview } from "@/app/(files)/lib/files";
import { kindColour, kindLabel, kindOfSlug, kindOne } from "../../lib/brain-kinds";
import { frontmatterProps, localDay, outgoingLinks, perWeek, plainWikilinks, slugFromHash, splitFrontmatter } from "../../lib/brain-markdown";
import { ViewHead } from "./ViewHead";
import { Timeline } from "./Timeline";
import { BrainError, type BrainApi, type PageDoc, type PageRow, type Related } from "./brain-api";
import { BrainMarkdown as Markdown } from "./BrainMarkdown";
import { ago, KindAvatar, KindTag, kindStyle, pageHref, PageLinkRow } from "./kind-bits";

/**
 * Pages: every page in the brain by kind, newest first, or found by name and text; one page read
 * with its details, the pages around it and how often it changed, and edited and saved through
 * GBrain's own write (its links and index follow). The page open is in the address (`#slug=`), so
 * Lately and Ask link straight to it.
 */
export function PagesView({ api }: { api: BrainApi }) {
  const [kinds, setKinds] = useState<{ kind: string; count: number }[] | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [kind, setKind] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<PageRow[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [listing, setListing] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [slug, setSlug] = useState<string | null>(() => (typeof location === "undefined" ? null : slugFromHash(location.hash)));
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api
      .kinds()
      .then((k) => {
        setKinds(k.kinds);
        setTotal(k.total);
      })
      .catch(() => setKinds([]));
  }, [api]);

  useEffect(() => {
    const onHash = () => setSlug(slugFromHash(location.hash));
    // "/" goes to the search, as the design's hint says, unless someone is typing.
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || t?.closest("input, textarea, [contenteditable=true], .cm-editor")) return;
      e.preventDefault();
      search.current?.focus();
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  // Only the latest list may land: a slow search must not overwrite the kind picked after it.
  const latest = useRef(0);
  const load = useCallback(
    async (offset: number) => {
      const mine = ++latest.current;
      setListing(true);
      setListError(null);
      try {
        const r = await api.pages({ type: kind, q: query, offset });
        if (mine !== latest.current) return;
        setRows((old) => (offset === 0 ? r.pages : [...old, ...r.pages]));
        setNext(r.next);
      } catch (e) {
        if (mine === latest.current) setListError(e instanceof Error ? e.message : "The pages could not be read.");
      } finally {
        if (mine === latest.current) setListing(false);
      }
    },
    [api, kind, query],
  );
  useEffect(() => {
    void load(0);
  }, [load]);

  const open = (s: string | null) => {
    if (s) location.hash = `slug=${encodeURIComponent(s)}`;
    else history.replaceState(null, "", `${location.pathname}${location.search}`);
    setSlug(s);
  };

  return (
    <>
      <ViewHead view="pages">
        <form
          role="search"
          className="w-full sm:w-[min(380px,100%)]"
          onSubmit={(e) => {
            e.preventDefault();
            setQuery(q.trim());
          }}
        >
          <label className="flex h-[42px] items-center gap-2.5 rounded-[11px] border border-line bg-surface pr-2.5 pl-3 text-ink-2 shadow-xs focus-within:border-brand focus-within:ring-[3px] focus-within:ring-brand/15">
            <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="sr-only">Search pages</span>
            <input
              ref={search}
              type="search"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                if (!e.target.value) setQuery("");
              }}
              placeholder="Search names and text"
              className="min-w-0 flex-1 bg-transparent text-[14px] text-ink outline-none placeholder:text-ink-2"
              data-testid="brain-pages-search"
            />
            <kbd className="hidden rounded-[5px] border border-line px-1.5 text-[11px] text-ink-2 sm:inline" aria-hidden="true">
              /
            </kbd>
          </label>
        </form>
      </ViewHead>

      <KindBar kinds={kinds} total={total} kind={kind} setKind={setKind} newest={!query && !kind ? (rows[0]?.updatedAt ?? null) : null} />

      <div className={cn("mt-3.5 grid items-start gap-3.5", slug ? "lg:grid-cols-[minmax(0,300px)_minmax(0,1fr)]" : "lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]")}>
        <section className={cn("min-w-0", slug ? "hidden lg:block" : "")} aria-label="Pages in the brain">
          <Card className="overflow-hidden">
            <PageList rows={rows} grouped={!query} selected={slug} onOpen={open} />
            {!listing && rows.length === 0 && !listError ? (
              <p className="px-4 py-8 text-center text-[13.5px] text-ink-2">{query ? "No page matches that. Try fewer words, or another kind." : kind ? `No ${kindLabel(kind).toLowerCase()} yet.` : "No pages yet. Pages your agents save show up here."}</p>
            ) : null}
            {listError ? (
              <p className="px-4 py-8 text-center text-[13.5px] text-block" role="alert">
                {listError}
              </p>
            ) : null}
            {listing ? (
              <div className="flex justify-center px-3 py-4">
                <Loader2 className="h-4 w-4 animate-spin text-ink-2" aria-label="Loading" />
              </div>
            ) : null}
            {next !== null && !listing ? (
              <div className="border-t border-line p-2.5">
                <Button variant="ghost" size="sm" className="w-full" onClick={() => void load(next)}>
                  Show more
                </Button>
              </div>
            ) : null}
          </Card>
        </section>
        <section className={cn("min-w-0", slug ? "" : "hidden lg:block")} aria-label="The page">
          {slug ? <PageDetail key={slug} api={api} slug={slug} onBack={() => open(null)} onSaved={() => void load(0)} /> : <PickPage />}
        </section>
      </div>
    </>
  );
}

/** The brain's size, its kinds as one bar, and a chip per kind that filters the list. */
function KindBar({
  kinds,
  total,
  kind,
  setKind,
  newest,
}: {
  kinds: { kind: string; count: number }[] | null;
  total: number | null;
  kind: string | null;
  setKind: (k: string | null) => void;
  newest: string | null;
}) {
  const sum = kinds?.reduce((s, k) => s + k.count, 0) ?? 0;
  return (
    <Card className="px-4 pt-4 pb-3.5" data-testid="brain-pages-kinds">
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="min-w-0">
          {total !== null ? (
            <div className="text-[28px] leading-none font-semibold tracking-[-0.03em] text-ink tabular-nums">
              {total.toLocaleString("en-US")}
              <span className="ml-1.5 text-[13px] font-medium tracking-normal text-ink-2">{total === 1 ? "page" : "pages"}</span>
            </div>
          ) : (
            <div className="text-[15px] font-semibold text-ink">All pages</div>
          )}
          {newest ? <p className="mt-1.5 text-[12.5px] text-ink-2">Last change {ago(newest)}</p> : null}
        </div>
        <span className="flex-1" />
        {kind ? (
          <button type="button" className="text-[12.5px] font-semibold text-brand hover:underline" onClick={() => setKind(null)}>
            Show all
          </button>
        ) : null}
      </div>
      {kinds === null ? <Loader2 className="h-4 w-4 animate-spin text-ink-2" aria-label="Counting pages" /> : null}
      {kinds && sum > 0 ? (
        <div className="flex h-3 gap-[3px] overflow-hidden rounded-full" role="img" aria-label={`Pages by kind: ${kinds.map((k) => `${kindLabel(k.kind)} ${k.count}`).join(", ")}`}>
          {kinds.map((k) => (
            <span
              key={k.kind}
              className={cn("block min-w-1 transition-opacity", kind && kind !== k.kind && "opacity-20")}
              style={{ flex: k.count, background: kindColour(k.kind) }}
            />
          ))}
        </div>
      ) : null}
      {kinds && kinds.length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {kinds.map((k) => {
            const on = kind === k.kind;
            return (
              <button
                key={k.kind}
                type="button"
                aria-pressed={on}
                onClick={() => setKind(on ? null : k.kind)}
                style={kindStyle(k.kind)}
                className={cn(
                  "inline-flex h-[30px] items-center gap-1.5 rounded-full border px-2.5 text-[12.5px] whitespace-nowrap transition-[opacity,border-color]",
                  on ? "border-[var(--c)] bg-[color-mix(in_oklch,var(--c)_16%,var(--surface))] font-semibold text-ink" : "border-line bg-surface text-ink-2 hover:border-[var(--c)]",
                  kind && !on && "opacity-60",
                )}
                data-testid={`brain-kind-${k.kind}`}
              >
                <i aria-hidden="true" className="h-2 w-2 rounded-[3px] bg-[var(--c)]" />
                {kindLabel(k.kind)}
                <b className="font-semibold text-ink tabular-nums">{k.count.toLocaleString("en-US")}</b>
              </button>
            );
          })}
        </div>
      ) : null}
    </Card>
  );
}

const GROUPS: [string, (ageMs: number) => boolean][] = [
  ["Today", (a) => a < 0],
  ["This week", (a) => a >= 0 && a < 7 * 86_400_000],
  ["Earlier", (a) => a >= 7 * 86_400_000],
];

/** Browsing: by Today, This week, Earlier. Search: in GBrain's order, names first. */
function PageList({ rows, grouped, selected, onOpen }: { rows: PageRow[]; grouped: boolean; selected: string | null; onOpen: (s: string) => void }) {
  const groups = useMemo(() => {
    if (!grouped) return [{ label: "Matches", rows }];
    const today = localDay(new Date().toISOString());
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    // Age past the start of today; a page changed today is "negative", one with no time is Earlier.
    const age = (r: PageRow) => {
      if (!r.updatedAt) return Infinity;
      if (localDay(r.updatedAt) === today) return -1;
      return startOfToday.getTime() - Date.parse(r.updatedAt);
    };
    return GROUPS.map(([label, f]) => ({ label, rows: rows.filter((r) => f(age(r))) })).filter((g) => g.rows.length);
  }, [rows, grouped]);
  return (
    <div data-testid="brain-pages-list">
      {groups.map((g) =>
        g.rows.length ? (
          <div key={g.label}>
            <h2 className="flex items-center gap-1.5 border-b border-line bg-bg px-3.5 pt-2.5 pb-1.5 text-[11.5px] font-semibold tracking-[0.05em] text-ink-2 uppercase">
              {g.label}
              <span className="font-medium">{g.rows.length}</span>
            </h2>
            <ul>
              {g.rows.map((r) => (
                <li key={r.slug}>
                  <a
                    href={`#slug=${encodeURIComponent(r.slug)}`}
                    aria-current={selected === r.slug ? "page" : undefined}
                    onClick={(e) => {
                      e.preventDefault();
                      onOpen(r.slug);
                    }}
                    className={cn(
                      "relative grid grid-cols-[32px_minmax(0,1fr)_auto] items-center gap-2.5 border-b border-line px-3.5 py-2.5 text-ink hover:bg-bg focus-visible:bg-bg",
                      selected === r.slug && "bg-brand-soft before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r-[3px] before:bg-brand hover:bg-brand-soft",
                    )}
                  >
                    <KindAvatar kind={r.type} title={r.title || r.slug} />
                    <span className="min-w-0">
                      <span className="block truncate text-[13.5px] font-semibold">{r.title || r.slug}</span>
                      {r.snippet ? (
                        <span className="mt-0.5 block truncate text-[12.5px] text-ink-2">{plainWikilinks(r.snippet.replace(/^#{1,6}\s+/gm, "")).replace(/\s+/g, " ")}</span>
                      ) : (
                        <span className="mt-0.5 block truncate font-mono text-[11.5px] text-ink-2">{r.slug}</span>
                      )}
                    </span>
                    <span className="flex flex-col items-end gap-0.5 text-[11.5px] whitespace-nowrap text-ink-2">
                      <span>{ago(r.updatedAt)}</span>
                      <span className="text-[11px]">{kindOne(r.type)}</span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ) : null,
      )}
    </div>
  );
}

function PickPage() {
  return (
    <Card className="flex min-h-[420px] flex-col items-center justify-center bg-[radial-gradient(60%_60%_at_50%_40%,var(--brand-soft),var(--surface))] p-8 text-center">
      <div className="mb-4 flex" aria-hidden="true">
        {["person", "company", "meeting", "note", "project"].map((k, i) => (
          <span key={k} className="-ml-2 drop-shadow-sm" style={{ transform: `rotate(${(i - 2) * 6}deg) translateY(${Math.abs(i - 2) * 4}px)` }}>
            <KindAvatar kind={k} title="Ana Bell" size={40} className="bg-surface" />
          </span>
        ))}
      </div>
      <p className="text-[15px] font-semibold text-ink">Open a page to read it</p>
      <p className="mt-1 max-w-[40ch] text-[13px] text-pretty text-ink-2">Pages link to each other. Follow a link to see what the brain knows around it, and correct anything that&rsquo;s wrong.</p>
    </Card>
  );
}

const BODY =
  "max-w-[76ch] text-[14.5px] leading-[1.65] text-ink [&_blockquote]:border-l-2 [&_blockquote]:border-line [&_blockquote]:pl-3 [&_blockquote]:text-ink-2 [&_code]:rounded [&_code]:bg-bg [&_code]:px-1 [&_code]:font-mono [&_code]:text-[12.5px] [&_h1]:mt-5 [&_h1]:mb-2 [&_h1]:text-[17px] [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-[15px] [&_h2]:font-semibold [&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:font-semibold [&_hr]:my-4 [&_hr]:border-line [&_li]:my-1 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2.5 [&_p]:text-pretty [&_pre]:my-3 [&_pre]:overflow-auto [&_pre]:rounded-[8px] [&_pre]:bg-bg [&_pre]:p-3 [&_table]:my-3 [&_table]:block [&_table]:overflow-x-auto [&_table]:text-[13px] [&_td]:border [&_td]:border-line [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-line [&_th]:px-2 [&_th]:py-1 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_li]:marker:text-brand";

/** The page's body without a first `# Title` that repeats the title above it. */
function bodyOf(content: string, title: string): string {
  const { body } = splitFrontmatter(content);
  const m = /^\s*#\s+(.+?)\s*\r?\n/.exec(body);
  return m && m[1]!.trim().toLowerCase() === title.trim().toLowerCase() ? body.slice(m[0].length) : body;
}

function PageDetail({ api, slug, onBack, onSaved }: { api: BrainApi; slug: string; onBack: () => void; onSaved: () => void }) {
  const [doc, setDoc] = useState<PageDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [related, setRelated] = useState<Related | null | "none">(null);
  const dirty = useRef(false);
  // The same, as state: the side panel's links are held while an edit is not saved.
  const [unsaved, setUnsaved] = useState(false);

  const read = useCallback(async () => {
    setError(null);
    try {
      const d = await api.page(slug);
      setDoc(d);
      // The side panel after the page: a brain from before it has no `/related`, and then the panel
      // shows what the page itself says.
      api
        .related(d.slug)
        .then(setRelated)
        .catch(() => setRelated("none"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The page could not be read.");
    }
  }, [api, slug]);
  useEffect(() => {
    void read();
  }, [read]);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  // The Files page's editor, with the revision GBrain gave as the file's "date".
  const preview = useMemo<(Preview & { kind: "text" }) | null>(() => {
    if (!doc) return null;
    return {
      kind: "text",
      path: doc.slug,
      name: `${doc.slug}.md`,
      mime: "text/markdown",
      size: new TextEncoder().encode(doc.content).length,
      // The editor only hands this back on Save, so it carries GBrain's revision, and null can only
      // be its conflict dialog's Overwrite.
      mtime: doc.revision ?? "",
      content: doc.content,
      truncated: false,
    };
  }, [doc]);

  // `expect` is the revision the page was read at; null is the conflict dialog's Overwrite (or a page
  // GBrain gave no revision). To the page that was read: a link's guessed slug may have found it by
  // GBrain's fuzzy match, under another name.
  const save = async (content: string, expect: string | null): Promise<SaveOutcome> => {
    if (!doc) return "failed";
    try {
      await api.save(doc.slug, content, expect || null);
      toast.success("Saved. Links and search follow in a moment.");
      dirty.current = false;
      setUnsaved(false);
      setEditing(false);
      await read();
      onSaved();
      return "saved";
    } catch (e) {
      if (e instanceof BrainError && e.code === "conflict") return "conflict";
      toast.error(e instanceof Error ? e.message : "The page was not saved.");
      return "failed";
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(`${location.origin}${pageHref(doc?.slug ?? slug)}`);
      toast.success("Link copied. It opens for anyone signed in to the brain's pages.");
    } catch {
      toast.error("The link could not be copied.");
    }
  };

  const back = (
    <Button variant="ghost" size="sm" className="mb-2 lg:hidden" onClick={onBack}>
      <ArrowLeft className="h-3.5 w-3.5" /> All pages
    </Button>
  );
  if (error)
    return (
      <>
        {back}
        <Card className="px-6 py-10 text-center text-[13.5px] text-block">
          <p role="alert">{error}</p>
        </Card>
      </>
    );
  if (!doc || !preview) {
    return (
      <>
        {back}
        <Card className="flex justify-center py-10">
          <Loader2 className="h-4 w-4 animate-spin text-ink-2" aria-label="Loading the page" />
        </Card>
      </>
    );
  }
  const title = doc.title || doc.slug;
  const { frontmatter } = splitFrontmatter(doc.content);
  const props = frontmatterProps(frontmatter);
  const body = bodyOf(doc.content, title);
  const links = outgoingLinks(body).filter((l) => l.slug !== doc.slug);
  const rel = related === "none" ? null : related;

  return (
    <div data-testid="brain-page" data-slug={doc.slug}>
      {back}
      <div className="grid min-w-0 items-start gap-3.5 xl:grid-cols-[minmax(0,1fr)_240px]">
        <Card className="min-w-0 overflow-hidden">
          <div style={kindStyle(doc.type)} className="border-b border-line bg-[linear-gradient(180deg,color-mix(in_oklch,var(--c)_9%,var(--surface)),var(--surface))] px-4 pt-4 pb-3.5 sm:px-5">
            <div className="flex flex-wrap items-center gap-3.5">
              <KindAvatar kind={doc.type} title={title} size={48} />
              <div className="min-w-0 flex-1 basis-[220px]">
                <h2 className="text-[21px] leading-tight font-semibold tracking-[-0.02em] text-balance break-words text-ink">{title}</h2>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12.5px] text-ink-2">
                  <KindTag kind={doc.type} />
                  {doc.updatedAt ? <span title={new Date(doc.updatedAt).toLocaleString()}>Updated {ago(doc.updatedAt)}</span> : null}
                  <code className="max-w-full truncate rounded-[5px] bg-bg px-1.5 py-px font-mono text-[11.5px] text-ink-2">{doc.slug}</code>
                </div>
              </div>
              {!editing ? (
                <div className="flex gap-1.5">
                  <Button variant="outline" size="sm" onClick={() => void copyLink()}>
                    <Link2 className="h-3.5 w-3.5" /> Copy link
                  </Button>
                  {!doc.tooLarge ? (
                    <Button size="sm" onClick={() => setEditing(true)} data-testid="file-preview-edit">
                      <Pencil className="h-3.5 w-3.5" /> Edit
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
            {props.length > 0 && !editing ? (
              <dl className="mt-3.5 grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2" data-testid="brain-page-props">
                {props.map((p, i) => (
                  <div key={`${i}-${p.label}`} className="min-w-0 rounded-[9px] border border-line bg-surface px-2.5 py-2">
                    <dt className="mb-0.5 text-[11px] text-ink-2">{p.label}</dt>
                    <dd className="truncate text-[13px] font-medium text-ink">
                      <Markdown inline>{p.value}</Markdown>
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>
          {editing ? (
            <div className="p-4 sm:p-5">
              <FileEditor
                preview={preview}
                sourceOnly
                onSave={save}
                onReload={() => {
                  dirty.current = false;
                  setUnsaved(false);
                  setEditing(false);
                  void read();
                }}
                onCancel={() => {
                  dirty.current = false;
                  setUnsaved(false);
                  setEditing(false);
                }}
                onDirtyChange={(d) => {
                  dirty.current = d;
                  setUnsaved(d);
                }}
              />
              <p className="mt-2 text-[12px] text-ink-2">
                Write <code className="font-mono">[[people/name]]</code> to link a page. If an agent saves this page while you edit, you are asked which version to keep.
              </p>
            </div>
          ) : (
            <article className={cn("px-4 pt-3 pb-6 sm:px-6", BODY)} data-testid="brain-page-body">
              {body.trim() ? <Markdown>{body}</Markdown> : <p className="text-ink-2">This page has no text yet.</p>}
              {doc.tooLarge ? <p className="text-[12.5px] text-ink-2">This page is larger than 2 MB, so it cannot be edited here. Ask an agent, or use GBrain&rsquo;s admin page.</p> : null}
            </article>
          )}
        </Card>
        <Rail related={rel} loading={related === null} links={links} locked={editing && unsaved} />
      </div>
    </div>
  );
}

function RailCard({ title, hint, children, testId }: { title: string; hint?: React.ReactNode; children: React.ReactNode; testId?: string }) {
  return (
    <Card className="min-w-0 overflow-hidden" data-testid={testId}>
      <div className="flex items-center gap-2 border-b border-line px-3.5 py-2.5 text-[13.5px]">
        <h3 className="font-semibold text-ink">{title}</h3>
        {hint !== undefined ? <span className="text-[12px] text-ink-2">{hint}</span> : null}
      </div>
      {children}
    </Card>
  );
}

/** The side panel: dated entries, who links here, where it links, how often it changed. */
function Rail({ related, loading, links, locked }: { related: Related | null; loading: boolean; links: { slug: string; label: string }[]; locked: boolean }) {
  const weeks = useMemo(() => (related ? perWeek(related.changes, 14) : null), [related]);
  const changed = weeks?.reduce((s, n) => s + n, 0) ?? 0;
  return (
    <aside className="flex min-w-0 flex-col gap-3" aria-label="Around this page">
      {locked ? (
        <p className="rounded-[10px] bg-bg px-3 py-2 text-[12px] text-ink-2" role="status" data-testid="brain-page-links-held">
          Save or cancel your edit to follow these links.
        </p>
      ) : null}
      {loading ? (
        <Card className="flex justify-center py-6">
          <Loader2 className="h-4 w-4 animate-spin text-ink-2" aria-label="Reading the pages around it" />
        </Card>
      ) : null}
      {related && related.timeline.length > 0 ? (
        <RailCard title="Timeline" hint={related.timeline.length} testId="brain-page-timeline">
          <Timeline entries={related.timeline} className="px-3.5 pt-2 pb-3" />
        </RailCard>
      ) : null}
      {related ? (
        <RailCard title="Linked from" hint={related.backlinksTotal ?? related.backlinks.length} testId="brain-page-backlinks">
          {related.backlinks.length === 0 ? (
            <p className="px-3.5 py-2.5 text-[12.5px] text-ink-2">No other page links here yet.</p>
          ) : (
            <ul className="divide-y divide-line">
              {related.backlinks.map((b) => (
                <li key={b.slug}>
                  <PageLinkRow slug={b.slug} title={b.title} kind={b.type} disabled={locked} />
                </li>
              ))}
            </ul>
          )}
        </RailCard>
      ) : null}
      {links.length > 0 ? (
        <RailCard title="Links to" hint={links.length} testId="brain-page-links">
          <ul className="divide-y divide-line">
            {links.slice(0, 30).map((l) => (
              <li key={l.slug}>
                <PageLinkRow slug={l.slug} title={l.label} kind={kindOfSlug(l.slug)} disabled={locked} />
              </li>
            ))}
          </ul>
        </RailCard>
      ) : null}
      {weeks ? (
        <RailCard title="Changes" hint="last 14 weeks" testId="brain-page-changes">
          <div className="px-3.5 pt-2.5 pb-3">
            <div
              className="flex h-7 items-end gap-1"
              role="img"
              aria-label={`${related?.changesMore && changed >= 100 ? "At least " : ""}${changed} ${changed === 1 ? "change" : "changes"} in the last 14 weeks`}
            >
              {weeks.map((n, i) => {
                const max = Math.max(1, ...weeks);
                return <span key={i} className={cn("flex-1 rounded-[3px] bg-brand", !n && "opacity-30")} style={{ height: 4 + (n / max) * 22 }} />;
              })}
            </div>
            <div className="mt-1.5 flex justify-between text-[11px] text-ink-2">
              <span>14 weeks ago</span>
              <span>This week</span>
            </div>
            <p className="mt-1.5 text-[12px] text-ink-2">{changed === 0 ? "No saved changes in these weeks." : `${changed} ${changed === 1 ? "change" : "changes"} saved.`}</p>
          </div>
        </RailCard>
      ) : null}
    </aside>
  );
}
