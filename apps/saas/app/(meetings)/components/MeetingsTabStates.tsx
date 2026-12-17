"use client";
import { RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * What the agent's Meetings tab shows before its settings arrive. Kept out of the lazily loaded
 * `MeetingsTab` chunk so it can be the `next/dynamic` placeholder too. About as tall as the panel,
 * so the page does not jump when the data lands.
 */
export function MeetingsSkeleton() {
  return (
    <div className="grid gap-5" data-testid="meetings-loading" aria-busy="true" aria-label="Loading meeting settings">
      <div className="rounded-xl border border-line bg-card p-5 sm:p-7">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="mt-2 h-4 w-full max-w-xl" />
        <Skeleton className="mt-6 h-4 w-56" />
        <div className="mt-6 grid gap-5 sm:grid-cols-2">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="grid gap-2">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-10 w-full" />
            </div>
          ))}
        </div>
        <Skeleton className="mt-6 h-28 w-full" />
        <Skeleton className="mt-6 h-16 w-full" />
        <Skeleton className="mt-6 h-9 w-32" />
      </div>
      <div className="rounded-xl border border-line bg-card p-5 sm:p-7">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="mt-3 h-4 w-full max-w-2xl" />
        <Skeleton className="mt-2 h-4 w-2/3" />
      </div>
    </div>
  );
}

/** The meeting settings could not be read: say so and offer to try again. */
export function MeetingsLoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-block-border bg-block-soft px-4 py-3 text-sm text-block-fg"
      role="alert"
      data-testid="meetings-load-error"
    >
      <span>Couldn’t load the meeting settings.</span>
      <Button variant="outline" size="sm" onClick={onRetry} data-testid="meetings-load-retry">
        <RotateCw className="h-3.5 w-3.5" />
        Try again
      </Button>
    </div>
  );
}
