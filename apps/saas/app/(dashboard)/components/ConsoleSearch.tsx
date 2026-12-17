"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Command as CommandPrimitive } from "cmdk";
import { Search } from "lucide-react";
import {
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";
import { orpc } from "@/lib/orpc.client";
import type { SearchOutput } from "../lib/search.schema";

const MIN_QUERY_LENGTH = 2;
const DEBOUNCE_MS = 250;

export function ConsoleSearch() {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  // Bumped on every fetch transition (and on cleanup) so stale responses
  // can never call setResults after a newer query has taken over.
  const reqIdRef = useRef(0);

  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [results, setResults] = useState<SearchOutput | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setQ(qInput.trim()), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [qInput]);

  useEffect(() => {
    const myReq = ++reqIdRef.current;
    if (q.length < MIN_QUERY_LENGTH) {
      setResults(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    void orpc.search
      .search({ q })
      .then((res) => {
        if (reqIdRef.current === myReq) {
          setResults(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (reqIdRef.current === myReq) {
          console.error("global search failed", err);
          setResults({ groups: [], totalCount: 0 });
          setLoading(false);
        }
      });
    return () => {
      // Invalidate the in-flight request so its setState can't fire after
      // the effect re-runs or the component unmounts.
      ++reqIdRef.current;
    };
  }, [q]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "k") return;
      const el = inputRef.current;
      // Skip when the search isn't rendered (responsive `hidden lg:block`)
      // so we don't steal the browser shortcut on narrow viewports.
      // `offsetWidth` covers `display:none` and stays correct under
      // `position:fixed` headers (unlike `offsetParent`).
      if (!el || el.offsetWidth === 0) return;
      e.preventDefault();
      el.focus();
      el.select();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const hasResults = !!results && results.groups.length > 0;
  const dropdownOpen = open && q.length >= MIN_QUERY_LENGTH;

  function navigate(href: string) {
    setOpen(false);
    setQInput("");
    setQ("");
    setResults(null);
    inputRef.current?.blur();
    router.push(href);
  }

  return (
    <CommandPrimitive
      shouldFilter={false}
      loop
      label="Search agents, activity, rules"
      // Narrower until `xl`: at 1024px the header also holds Updates, and 280px pushed
      // the bell and the user menu off the right edge.
      className="hidden lg:block w-[220px] xl:w-[280px]"
    >
      <Popover open={dropdownOpen} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div className="relative">
            <Search className="pointer-events-none absolute left-[11px] top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-ink-2/70" />
            <CommandPrimitive.Input
              ref={inputRef}
              value={qInput}
              onValueChange={(v) => {
                setQInput(v);
                if (!open) setOpen(true);
              }}
              onFocus={() => {
                if (q.length >= MIN_QUERY_LENGTH) setOpen(true);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setOpen(false);
                  inputRef.current?.blur();
                }
              }}
              placeholder="Search agents, activity, rules…"
              aria-label="Search the console"
              className="h-[34px] w-full rounded-[9px] border border-line bg-surface pl-[34px] pr-12 text-[13.5px] text-ink outline-none placeholder:text-ink-2/70 focus:border-brand focus:ring-2 focus:ring-brand/15"
            />
            <kbd className="pointer-events-none absolute right-[10px] top-1/2 -translate-y-1/2 hidden h-[18px] select-none items-center rounded border border-line bg-bg-2 px-1.5 font-mono text-[10px] font-medium text-ink-2/80 sm:inline-flex">
              ⌘K
            </kbd>
          </div>
        </PopoverAnchor>
        <PopoverContent
          align="end"
          sideOffset={6}
          className="w-[360px] p-0"
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <CommandList aria-busy={loading}>
            {loading && !hasResults ? (
              <div className="px-3 py-4 text-center text-[12.5px] text-ink-2">Searching…</div>
            ) : !hasResults ? (
              <CommandEmpty>No results for “{q}”.</CommandEmpty>
            ) : (
              results.groups.map((group) => (
                <CommandGroup key={group.category} heading={group.label}>
                  {group.items.map((item) => (
                    <CommandItem
                      key={`${item.category}:${item.id}`}
                      value={`${item.category}:${item.id}`}
                      onSelect={() => navigate(item.href)}
                      className="flex flex-col items-start gap-0.5"
                    >
                      <span className="truncate text-[13px] font-medium text-ink">
                        {item.title}
                      </span>
                      {item.subtitle ? (
                        <span className="truncate text-[11.5px] text-ink-2">{item.subtitle}</span>
                      ) : null}
                    </CommandItem>
                  ))}
                </CommandGroup>
              ))
            )}
          </CommandList>
        </PopoverContent>
      </Popover>
    </CommandPrimitive>
  );
}
