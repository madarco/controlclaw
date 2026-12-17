"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowUpRight, Check, Circle } from "lucide-react";
import { cn } from "@/lib/utils";
import type { TemplateTodoItem } from "../lib/template-run.schema";

/**
 * What a person still does after a template is applied (docs/features/agent-templates.md). Each
 * item links to the console page where it is done. The console ticks off what it can tell by
 * itself; an owner or admin marks the rest.
 */

/** "3 things left to set up", counting only what is required. */
export function todoHeading(items: TemplateTodoItem[]): string {
  const left = items.filter((item) => item.required && !item.done).length;
  if (!left) return items.some((item) => !item.done) ? "Set up. Optional steps remain" : "Everything is set up";
  return left === 1 ? "1 thing left to set up" : `${left} things left to set up`;
}

/** A console link, or a plain one where the page has to load in full. */
function TodoLink({ fullPage, children, ...rest }: { fullPage: boolean; href: string; className: string; "data-testid": string; children: React.ReactNode }) {
  return fullPage ? <a {...rest}>{children}</a> : <Link {...rest}>{children}</Link>;
}

export function TemplateTodoList({
  items,
  canMark = false,
  onMark,
  fullPageLinks = false,
  className,
}: {
  items: TemplateTodoItem[];
  canMark?: boolean;
  onMark?: (todoId: string, done: boolean) => Promise<void>;
  /** The links load the page in full. For a list shown outside the console (onboarding), which is another layout. */
  fullPageLinks?: boolean;
  className?: string;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const mark = async (item: TemplateTodoItem) => {
    if (!onMark) return;
    setBusy(item.id);
    try {
      await onMark(item.id, !item.done);
    } catch {
      /* the list stays as it was */
    } finally {
      setBusy(null);
    }
  };
  return (
    <ul className={cn("mt-2.5 space-y-2.5", className)} data-testid="template-todo-list">
      {items.map((item) => (
        <li key={item.id} className="flex items-start gap-2.5" data-testid={`template-todo-${item.id}`} data-done={item.done}>
          <span
            className={cn("mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full", item.done ? "bg-allow-soft text-allow-fg" : "bg-bg-2 text-ink-2")}
            aria-hidden
          >
            {item.done ? <Check size={12} strokeWidth={3} /> : <Circle size={9} />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              {/* Every item says where it is done, also once it is done: someone may want to change it. */}
              {item.href ? (
                <TodoLink
                  fullPage={fullPageLinks}
                  href={item.href}
                  className={cn(
                    "inline-flex items-baseline gap-1 text-[13px] font-medium underline underline-offset-[3px] [overflow-wrap:anywhere]",
                    item.done ? "text-ink-2 decoration-line hover:decoration-ink-2" : "text-ink decoration-ink-2 hover:decoration-ink",
                  )}
                  data-testid={`template-todo-link-${item.id}`}
                >
                  <span className="min-w-0">{item.label}</span>
                  <ArrowUpRight size={12} className="shrink-0 translate-y-[1px]" aria-hidden />
                </TodoLink>
              ) : (
                <span className={cn("text-[13px] font-medium [overflow-wrap:anywhere]", item.done ? "text-ink-2" : "text-ink")}>{item.label}</span>
              )}
              {!item.required ? <span className="whitespace-nowrap text-[12px] text-ink-2">Optional</span> : null}
            </div>
            {item.why && !item.done ? <p className="mt-0.5 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">{item.why}</p> : null}
            {item.manual && canMark ? (
              <button
                type="button"
                onClick={() => void mark(item)}
                disabled={busy === item.id || !onMark}
                className="mt-1 text-[12.5px] font-medium text-brand-soft-fg underline-offset-[3px] hover:underline disabled:opacity-60"
                data-testid={`template-todo-mark-${item.id}`}
              >
                {item.done ? "Mark as not done" : "Mark as done"}
              </button>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}
