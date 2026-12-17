"use client";

import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Selectable card used for the agent template and channel pickers. Tailwind port of the design's
 * `.choice` / `.choice-grid` (theme/dash/dashboard.css:508-520), using the console tokens so it sits
 * correctly inside a shadcn Dialog (the onboarding equivalent is scoped under `.ob-root` CSS).
 */

export function ChoiceGrid({ cols = 2, children }: { cols?: 2 | 3; children: React.ReactNode }) {
  // Two columns need about 200px each for a name and a line under it: on a phone the cards stack.
  return <div className={cn("grid gap-[10px]", cols === 3 ? "grid-cols-3" : "grid-cols-1 min-[460px]:grid-cols-2")}>{children}</div>;
}

export function ChoiceCard({
  icon: Icon,
  name,
  sub,
  selected,
  onClick,
  layout = "row",
  disabled,
}: {
  icon: LucideIcon;
  name: string;
  sub?: string;
  selected: boolean;
  onClick: () => void;
  layout?: "row" | "column";
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex rounded-[11px] border bg-surface p-[13px] text-left transition-[border-color,box-shadow]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
        "disabled:cursor-not-allowed disabled:opacity-60",
        layout === "column" ? "flex-col items-start gap-2" : "items-start gap-[11px]",
        selected ? "border-brand shadow-[0_0_0_3px_var(--brand-soft)]" : "border-line hover:border-line-2",
      )}
    >
      <span
        className={cn(
          "grid h-8 w-8 shrink-0 place-items-center rounded-[9px] transition-colors",
          selected ? "bg-brand-soft text-brand-soft-fg" : "bg-bg-2 text-ink-2",
        )}
      >
        <Icon size={layout === "column" ? 15 : 16} />
      </span>
      <span className="min-w-0">
        <span className="block text-[13px] font-semibold text-ink">{name}</span>
        {sub ? <span className="mt-px block text-[11.5px] text-ink-2">{sub}</span> : null}
      </span>
    </button>
  );
}
