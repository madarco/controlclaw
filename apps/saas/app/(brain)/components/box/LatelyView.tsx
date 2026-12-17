"use client";

import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { FileText, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, Segmented } from "@/app/(dashboard)/components/console-ui";
import { Sparkline } from "@/app/(dashboard)/components/charts";
import { kindColour, kindLabel, kindOfSlug } from "../../lib/brain-kinds";
import { localDay, plainWikilinks } from "../../lib/brain-markdown";
import { Timeline } from "./Timeline";
import { ViewHead } from "./ViewHead";
import type { BrainApi, Fact, Lately, PageRow, Person } from "./brain-api";
import { ago, KindAvatar, kindStyle, pageHref, PageLinkRow, personHref } from "./kind-bits";

const RANGES = [7, 14, 30, 60] as const;
type Range = (typeof RANGES)[number];
// The chart's library is large: only Lately loads it, after the numbers are on screen.
const Activity = lazy(() => import("./LatelyChart"));

/** The chart's kinds: the busiest few by name, every other one in Other. */
const CHART_KINDS = 6;

const dayOf = (d: Date) => localDay(d.toISOString())!;

function dayTitle(day: string): { title: string; date: string } {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y!, m! - 1, d!);
  const today = dayOf(new Date());
  const yesterday = dayOf(new Date(Date.now() - 86_400_000));
  const short = date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  if (day === today) return { title: "Today", date: short };
  if (day === yesterday) return { title: "Yesterday", date: short };
  return { title: date.toLocaleDateString(undefined, { weekday: "long" }), date: date.toLocaleDateString(undefined, { day: "numeric", month: "long" }) };
}

/** The last `n` local days, oldest first. */
function lastDays(n: number): string[] {
  const out: string[] = [];
  const d = new Date();
  for (let i = n - 1; i >= 0; i--) out.push(dayOf(new Date(d.getFullYear(), d.getMonth(), d.getDate() - i, 12)));
  return out;
}

/** A slug's last part as a name, for an entity whose page is not in the list: `people/ana-bell` → "Ana bell". */
function nameOfSlug(slug: string): string {
  const last = slug.split("/").pop() ?? slug;
  const words = last.replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug;
}

function readHash(): { tab: "days" | "person"; person: string | null } {
  if (typeof location === "undefined") return { tab: "days", person: null };
  const m = /^#person=(.+)$/.exec(location.hash);
  if (m) {
    try {
      return { tab: "person", person: decodeURIComponent(m[1]!) };
    } catch {
      return { tab: "person", person: null };
    }
  }
  return { tab: location.hash === "#people" ? "person" : "days", person: null };
}

/**
 * Lately: what the brain learned, day by day (the pages that changed, the facts it saved, as numbers,
 * a chart and a list), and one person at a time (their page's summary, timeline, facts, and the pages
 * that mention them). `#people` and `#person=<slug>` open the People tab.
 */
export function LatelyView({ api }: { api: BrainApi }) {
  const [where, setWhere] = useState(readHash);
  const [days, setDays] = useState<Range>(14);
  useEffect(() => {
    const on = () => setWhere(readHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const go = (tab: "days" | "person", person: string | null = null) => {
    const hash = person ? `#person=${encodeURIComponent(person)}` : tab === "person" ? "#people" : "";
    // The query stays (the demo keeps its view and state there).
    history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
    setWhere({ tab, person });
  };
  return (
    <>
      <ViewHead view="lately">
        {where.tab === "days" ? (
          <Segmented<string>
            size="sm"
            value={String(days)}
            onChange={(v) => setDays(Number(v) as Range)}
            options={RANGES.map((n) => ({ value: String(n), label: `${n} days`, "data-testid": `brain-lately-range-${n}` }))}
            className="[&_button]:min-h-8"
          />
        ) : null}
      </ViewHead>
      <div className="mb-4 flex gap-1 border-b border-line" role="tablist" aria-label="Lately">
        {(
          [
            ["days", "By day"],
            ["person", "People"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={where.tab === id}
            onClick={() => go(id)}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-[13.5px]",
              where.tab === id ? "border-brand font-semibold text-ink" : "border-transparent text-ink-2 hover:text-ink",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      {where.tab === "days" ? <Days api={api} days={days} setDays={setDays} /> : <People api={api} selected={where.person} onSelect={(s) => go("person", s)} />}
    </>
  );
}

type Day = { day: string; pages: PageRow[]; facts: Fact[] };

function Days({ api, days, setDays }: { api: BrainApi; days: Range; setDays: (d: Range) => void }) {
  const [data, setData] = useState<Lately | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Only the latest range may land: a slow 7 days must not show under 60.
    let current = true;
    setData(null);
    setError(null);
    api
      .lately(days)
      .then((d) => current && setData(d))
      .catch((e) => current && setError(e instanceof Error ? e.message : "Lately could not be read."));
    return () => {
      current = false;
    };
  }, [api, days]);

  const view = useMemo(() => {
    if (!data) return null;
    const keys = lastDays(days);
    const byDay = new Map<string, Day>(keys.map((k) => [k, { day: k, pages: [], facts: [] }]));
    // The server's window is `days` × 24 hours back from now, which reaches into part of one more
    // local day. Only what falls on the days shown is counted, so the totals match the days and bars.
    const pages: PageRow[] = [];
    const facts: Fact[] = [];
    for (const p of data.pages) {
      const d = byDay.get(p.updatedAt ? (localDay(p.updatedAt) ?? "") : "");
      if (d) {
        d.pages.push(p);
        pages.push(p);
      }
    }
    for (const f of data.facts) {
      const d = byDay.get(f.at ? (localDay(f.at) ?? "") : "");
      if (d) {
        d.facts.push(f);
        facts.push(f);
      }
    }
    const list = keys.map((k) => byDay.get(k)!);
    // Kinds by pages changed: the busiest few keep their name in the chart.
    const kindCount = new Map<string, number>();
    for (const p of pages) kindCount.set(p.type || "other", (kindCount.get(p.type || "other") ?? 0) + 1);
    const ranked = [...kindCount.entries()].sort((a, b) => b[1] - a[1]);
    const named = ranked.filter(([k]) => k !== "other").slice(0, CHART_KINDS).map(([k]) => k);
    const chartKinds = ranked.some(([k]) => !named.includes(k)) ? [...named, "other"] : named;
    const chartKey = (k: string | null) => (k && named.includes(k) ? k : "other");
    const chart = list.map((d) => {
      const row: Record<string, number | string> = { day: d.day, facts: d.facts.length };
      for (const k of chartKinds) row[k] = 0;
      for (const p of d.pages) row[chartKey(p.type)] = (row[chartKey(p.type)] as number) + 1;
      return row;
    });
    // Titles we know, for facts' entities and the people touched.
    const titles = new Map<string, { title: string | null; type: string | null }>(pages.map((p) => [p.slug, { title: p.title, type: p.type }]));
    const kindOf = (slug: string) => titles.get(slug)?.type ?? kindOfSlug(slug);
    const nameOf = (slug: string) => titles.get(slug)?.title || nameOfSlug(slug);
    const people = new Set<string>();
    for (const p of pages) if (p.type === "person") people.add(p.slug);
    for (const f of facts) if (f.entity && kindOf(f.entity) === "person") people.add(f.entity);
    const talked = new Map<string, number>();
    for (const f of facts) if (f.entity) talked.set(f.entity, (talked.get(f.entity) ?? 0) + 1);
    const top = [...talked.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
    return { list, pages, facts, chart, chartKinds, ranked, people: [...people], top, kindOf, nameOf };
  }, [data, days]);

  if (error)
    return (
      <p className="py-8 text-center text-[13.5px] text-block" role="alert">
        {error}
      </p>
    );
  if (!data || !view)
    return (
      <div className="flex justify-center py-10">
        <Loader2 className="h-4 w-4 animate-spin text-ink-2" aria-label="Loading" />
      </div>
    );
  const pagesPerDay = view.list.map((d) => d.pages.length);
  const factsPerDay = view.list.map((d) => d.facts.length);
  const nPages = view.pages.length;
  const nFacts = view.facts.length;
  const busy = view.list.filter((d) => d.pages.length || d.facts.length).reverse();
  const mostly = view.ranked.filter(([k]) => k !== "other").slice(0, 2).map(([k]) => kindLabel(k).toLowerCase());

  return (
    <div data-testid="brain-lately-days">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Stat label="Pages changed" value={`${nPages.toLocaleString("en-US")}${data.truncated ? "+" : ""}`}>
          <Sparkline data={pagesPerDay} className="mt-auto h-8" aria-label={`Pages changed per day, last ${days} days`} />
        </Stat>
        <Stat label="Facts saved" value={`${nFacts.toLocaleString("en-US")}${data.factsTruncated ? "+" : ""}`}>
          <Sparkline data={factsPerDay} tone="allow" className="mt-auto h-8" aria-label={`Facts saved per day, last ${days} days`} />
        </Stat>
        <Stat label="By kind" value={view.ranked.length.toLocaleString("en-US")} unit={view.ranked.length === 1 ? "kind" : "kinds"}>
          {nPages ? (
            <>
              <div className="mt-auto flex h-2 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={`Pages changed by kind: ${view.ranked.map(([k, n]) => `${kindLabel(k)} ${n}`).join(", ")}`}>
                {view.ranked.map(([k, n]) => (
                  <span key={k} style={{ flex: n, background: kindColour(k) }} />
                ))}
              </div>
              {mostly.length ? <p className="mt-1.5 truncate text-[11.5px] text-ink-2">mostly {mostly.join(" and ")}</p> : null}
            </>
          ) : null}
        </Stat>
        <Stat label="People touched" value={view.people.length.toLocaleString("en-US")}>
          {view.people.length ? (
            <div className="mt-auto flex items-center">
              {view.people.slice(0, 5).map((s) => (
                <a key={s} href={personHref(s)} className="-mr-1.5 rounded-[9px] ring-2 ring-surface" title={view.nameOf(s)}>
                  <KindAvatar kind="person" title={view.nameOf(s)} size={24} />
                  <span className="sr-only">{view.nameOf(s)}</span>
                </a>
              ))}
              {view.people.length > 5 ? <span className="ml-3.5 text-[12px] text-ink-2">+{view.people.length - 5}</span> : null}
            </div>
          ) : null}
        </Stat>
      </div>

      <div className="mt-3 grid gap-3 xl:grid-cols-[minmax(0,1fr)_320px]">
        <Suspense
          fallback={
            <Card className="grid min-h-[230px] place-items-center">
              <Loader2 className="h-4 w-4 animate-spin text-ink-2" aria-label="Drawing the chart" />
            </Card>
          }
        >
          <Activity chart={view.chart} kinds={view.chartKinds} days={days} />
        </Suspense>
        <Card className="min-w-0 overflow-hidden" data-testid="brain-lately-top">
          <div className="flex items-center gap-2 border-b border-line px-3.5 py-3 text-[13.5px]">
            <h2 className="font-semibold text-ink">Most talked about</h2>
            <span className="text-[12px] text-ink-2">facts saved</span>
          </div>
          {view.top.length === 0 ? (
            <p className="px-3.5 py-4 text-[13px] text-ink-2">No facts saved in these days.</p>
          ) : (
            <ul className="divide-y divide-line">
              {view.top.map(([slug, n]) => {
                const kind = view.kindOf(slug);
                const max = view.top[0]![1];
                return (
                  <li key={slug}>
                    <a
                      href={kind === "person" ? personHref(slug) : pageHref(slug)}
                      style={kindStyle(kind)}
                      className="grid grid-cols-[26px_minmax(0,1fr)_70px_28px] items-center gap-2.5 px-3.5 py-2 text-[13px] hover:bg-bg"
                    >
                      <KindAvatar kind={kind} title={view.nameOf(slug)} size={26} />
                      <span className="truncate font-medium text-ink">{view.nameOf(slug)}</span>
                      <span className="h-1.5 overflow-hidden rounded-full bg-bg" aria-hidden="true">
                        <i className="block h-full rounded-full bg-[var(--c)]" style={{ width: `${(n / max) * 100}%` }} />
                      </span>
                      <b className="text-right font-semibold text-ink tabular-nums">{n}</b>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>

      {busy.length === 0 ? (
        <p className="mt-6 rounded-xl border border-dashed border-line px-6 py-10 text-center text-[13.5px] text-ink-2">Nothing changed in the brain in the last {days} days.</p>
      ) : (
        <ol className="mt-6 ml-1.5 border-l-2 border-dashed border-line pl-5">
          {busy.map((d) => {
            const t = dayTitle(d.day);
            return (
              <li key={d.day} className="relative mb-5">
                <span aria-hidden="true" className="absolute top-[3px] -left-[28px] h-3.5 w-3.5 rounded-full bg-brand shadow-[0_0_0_4px_var(--brand-soft)]" />
                <div className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <h3 className="text-[14px] font-semibold text-ink">{t.title}</h3>
                  <span className="text-[12.5px] text-ink-2">{t.date}</span>
                  <span className="flex-1" />
                  <span className="text-[12px] text-ink-2">
                    {d.pages.length} {d.pages.length === 1 ? "page" : "pages"} · {d.facts.length} {d.facts.length === 1 ? "fact" : "facts"}
                  </span>
                </div>
                <Card className="flex flex-col gap-3 px-3 py-3 sm:px-3.5">
                  {d.pages.length ? (
                    <ul className="flex flex-wrap gap-1.5" aria-label="Pages changed">
                      {d.pages.map((p) => (
                        <li key={p.slug} className="min-w-0 max-w-full">
                          <a
                            href={pageHref(p.slug)}
                            style={kindStyle(p.type)}
                            className="inline-flex h-8 max-w-full items-center gap-2 rounded-[9px] border border-line bg-surface pr-2.5 pl-1 text-[13px] text-ink hover:border-[var(--c)] hover:bg-[color-mix(in_oklch,var(--c)_7%,var(--surface))]"
                          >
                            <KindAvatar kind={p.type} title={p.title || p.slug} size={22} />
                            <span className="min-w-0 truncate font-medium">{p.title || p.slug}</span>
                            <span className="shrink-0 text-[11.5px] text-ink-2">{kindLabel(p.type || "other")}</span>
                          </a>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {d.facts.length ? <FactList facts={d.facts} kindOf={view.kindOf} /> : null}
                </Card>
              </li>
            );
          })}
        </ol>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-3 text-[12.5px] text-ink-2">
        {data.truncated ? <span>Showing the latest 500 changed pages.</span> : null}
        {data.factsTruncated ? <span>Showing the latest 100 facts.</span> : null}
        {days < 60 ? (
          <Button variant="outline" size="sm" onClick={() => setDays(RANGES.find((r) => r > days) ?? 60)}>
            Show {RANGES.find((r) => r > days) ?? 60} days
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function Stat({ label, value, unit, children }: { label: string; value: string; unit?: string; children?: React.ReactNode }) {
  return (
    <Card className="flex min-h-[118px] min-w-0 flex-col px-4 pt-3.5 pb-3">
      <span className="text-[12.5px] font-medium text-ink-2">{label}</span>
      <b className="mt-1 text-[24px] font-semibold tracking-[-0.02em] text-ink tabular-nums">
        {value}
        {unit ? <span className="ml-1 text-[12.5px] font-medium tracking-normal text-ink-2">{unit}</span> : null}
      </b>
      {children}
    </Card>
  );
}

function FactList({ facts, kindOf, entity = true }: { facts: Fact[]; kindOf: (slug: string) => string; entity?: boolean }) {
  return (
    <ul className="flex flex-col gap-1.5" aria-label="Facts saved">
      {facts.map((f, i) => (
        <li key={i} style={kindStyle(f.entity ? kindOf(f.entity) : null)} className="flex flex-col gap-0.5 rounded-[9px] border-l-[3px] border-[var(--c)] bg-bg px-3 py-2">
          <span className="text-[13.5px] leading-snug text-pretty text-ink">{f.fact ? plainWikilinks(f.fact) : null}</span>
          <span className="text-[11.5px] text-ink-2">
            {entity && f.entity ? (
              <>
                <a href={pageHref(f.entity)} className="text-brand-ink underline">
                  {f.entity}
                </a>
                {" · "}
              </>
            ) : null}
            {ago(f.at)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function People({ api, selected, onSelect }: { api: BrainApi; selected: string | null; onSelect: (slug: string) => void }) {
  const [people, setPeople] = useState<PageRow[] | null>(null);
  const [person, setPerson] = useState<Person | null>(null);
  const [error, setError] = useState<string | null>(null);
  const detail = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api
      .pages({ type: "person" })
      .then((r) => setPeople(r.pages))
      .catch(() => setPeople([]));
  }, [api]);

  useEffect(() => {
    // A new pick, or none (People pressed again): what the last one showed goes.
    setPerson(null);
    setError(null);
    if (!selected) return;
    // Only the person picked last may land.
    let current = true;
    api
      .person(selected)
      .then((p) => current && setPerson(p))
      .catch((e) => current && setError(e instanceof Error ? e.message : "This person could not be read."));
    return () => {
      current = false;
    };
  }, [api, selected]);

  // On a phone the card is below the list: bring it into view.
  useEffect(() => {
    if (person && window.matchMedia("(max-width: 1279px)").matches) detail.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [person]);

  return (
    <div className={cn("grid items-start gap-3.5", selected && "xl:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]")}>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2.5" data-testid="brain-lately-people">
        {people === null ? (
          <li className="flex justify-center py-4">
            <Loader2 className="h-4 w-4 animate-spin text-ink-2" aria-label="Loading" />
          </li>
        ) : null}
        {people?.length === 0 ? <li className="col-span-full rounded-xl border border-dashed border-line px-6 py-10 text-center text-[13.5px] text-ink-2">The brain has no people yet.</li> : null}
        {people?.map((p) => (
          <li key={p.slug}>
            <a
              href={personHref(p.slug)}
              aria-current={selected === p.slug ? "true" : undefined}
              onClick={(e) => {
                e.preventDefault();
                onSelect(p.slug);
              }}
              className={cn(
                "flex h-full flex-col gap-3 rounded-[14px] border bg-surface p-3.5 transition-[border-color,transform] hover:-translate-y-px hover:border-brand-border",
                selected === p.slug ? "border-brand shadow-[0_0_0_3px_var(--brand-soft)]" : "border-line",
              )}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <KindAvatar kind="person" title={p.title || p.slug} size={40} />
                <span className="min-w-0">
                  <span className="block truncate text-[14px] font-semibold text-ink">{p.title || p.slug}</span>
                  <span className="block truncate font-mono text-[11.5px] text-ink-2">{p.slug}</span>
                </span>
              </span>
              <span className="text-[12.5px] text-ink-2">{p.updatedAt ? `Changed ${ago(p.updatedAt)}` : ""}</span>
            </a>
          </li>
        ))}
      </ul>
      <div ref={detail} className="min-w-0 scroll-mt-4">
        {selected && error ? (
          <Card className="px-6 py-10 text-center text-[13.5px] text-block">
            <p role="alert">{error}</p>
          </Card>
        ) : null}
        {selected && !person && !error ? (
          <Card className="flex justify-center py-10">
            <Loader2 className="h-4 w-4 animate-spin text-ink-2" aria-label="Loading" />
          </Card>
        ) : null}
        {selected && person ? <PersonCard person={person} /> : null}
      </div>
    </div>
  );
}

function PersonCard({ person }: { person: Person }) {
  const name = person.title || person.slug;
  return (
    <Card className="p-4 sm:p-5 xl:sticky xl:top-4" data-testid="brain-person">
      <div className="flex flex-wrap items-center gap-3.5">
        <KindAvatar kind="person" title={name} size={56} />
        <div className="min-w-0 flex-1 basis-[200px]">
          <h2 className="text-[21px] leading-tight font-semibold tracking-[-0.02em] break-words text-ink">{name}</h2>
          {person.lastTouched ? <p className="mt-0.5 text-[12.5px] text-ink-2">Last touched {ago(person.lastTouched)}</p> : null}
        </div>
        <Button asChild variant="outline" size="sm">
          <a href={pageHref(person.slug)}>
            <FileText className="h-3.5 w-3.5" /> Open page
          </a>
        </Button>
      </div>
      <p className={cn("mt-3.5 mb-4 rounded-[10px] px-3.5 py-3 text-[14px] leading-relaxed text-pretty", person.summary ? "bg-brand-soft text-ink" : "bg-bg text-ink-2")}>
        {person.summary ? plainWikilinks(person.summary) : "No summary yet."}
      </p>
      <div className="grid gap-5 md:grid-cols-2">
        <section>
          <h3 className="mb-2 text-[11.5px] font-semibold tracking-[0.05em] text-ink-2 uppercase">Timeline</h3>
          {person.timeline.length ? <Timeline entries={person.timeline} /> : <p className="text-[13px] text-ink-2">No dated entries yet.</p>}
        </section>
        <section>
          <h3 className="mb-2 text-[11.5px] font-semibold tracking-[0.05em] text-ink-2 uppercase">Facts</h3>
          {person.facts.length ? <FactList facts={person.facts} kindOf={() => "person"} entity={false} /> : <p className="text-[13px] text-ink-2">No facts saved about them yet.</p>}
          <h3 className="mt-4 mb-1 text-[11.5px] font-semibold tracking-[0.05em] text-ink-2 uppercase">Mentioned on</h3>
          {person.referencedBy.length ? (
            <ul className="-mx-3.5">
              {person.referencedBy.map((r) => (
                <li key={r.slug}>
                  <PageLinkRow slug={r.slug} title={r.title} kind={r.type} className="py-1.5" />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-ink-2">No other page mentions them yet.</p>
          )}
        </section>
      </div>
    </Card>
  );
}
