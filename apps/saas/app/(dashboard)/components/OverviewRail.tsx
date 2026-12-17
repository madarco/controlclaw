"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import { CompactPermissionCard } from "@/app/(requests)/components/CompactPermissionCard";
import type { PermissionRequestListItem } from "@/app/(requests)/lib/requests.schema";
import { ActivityFeed, type ActivityFeedItem } from "./ActivityFeed";

/**
 * The Overview's right rail (the design's `lv-rail`): the newest permission request with Approve
 * and Deny, then the last few things that happened. The request card follows the live stream the
 * Permission requests page uses, so a request answered elsewhere leaves here too.
 */
export function OverviewRail({
  initialRequests,
  initialCount,
  activity,
  canResolve,
  live = true,
}: {
  /** The newest pending requests, newest first; the first is shown. */
  initialRequests: PermissionRequestListItem[];
  /** All pending requests, for the count. */
  initialCount: number;
  activity: ActivityFeedItem[];
  canResolve: boolean;
  /** Demo pages: no stream, and Approve and Deny only take the card away. */
  live?: boolean;
}) {
  const [requests, setRequests] = useState(initialRequests);
  const [count, setCount] = useState(initialCount);

  const refresh = useCallback(async () => {
    try {
      const fresh = await orpc.requests.pendingSummary();
      setRequests(fresh.items);
      setCount(fresh.count);
    } catch (error) {
      console.error("Failed to refresh permission requests", error);
    }
  }, []);

  useEffect(() => {
    if (!live || typeof EventSource === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const es = new EventSource("/api/stream");
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as { type?: string };
        if ((msg.type === "created" || msg.type === "resolved") && !timer) {
          timer = setTimeout(() => {
            timer = null;
            void refresh();
          }, 150);
        }
      } catch {
        // Not ours.
      }
    };
    return () => {
      es.close();
      if (timer) clearTimeout(timer);
    };
  }, [live, refresh]);

  const resolve = async (id: string, decision: "approved" | "denied") => {
    const removed = requests.find((r) => r.id === id);
    setRequests((prev) => prev.filter((r) => r.id !== id));
    setCount((c) => Math.max(0, c - 1));
    if (!live) return;
    try {
      await orpc.requests.resolvePermissionRequest({
        id,
        decision,
        ...(decision === "approved" ? { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {}),
      });
      toast.success(decision === "approved" ? "Approved. The agent continues." : "Denied. The action was cancelled.");
    } catch (error) {
      console.error("resolvePermissionRequest failed", error);
      // A reason to wait (another batch is running) is said as it is; anything else stays generic.
      const conflict = error instanceof Error && (error as { code?: string }).code === "CONFLICT" && error.message;
      toast.error(conflict || "Couldn’t update the request. Try again.");
      if (removed) {
        setRequests((prev) => (prev.some((p) => p.id === id) ? prev : [removed, ...prev]));
        setCount((c) => c + 1);
      }
    }
    // The next one in line, and the count as the server has it.
    void refresh();
  };

  const first = requests[0];
  return (
    <aside className="flex flex-col gap-3.5 lg:sticky lg:top-4" data-testid="overview-rail">
      <section className="flex min-h-[140px] flex-col rounded-[14px] border border-line bg-surface p-3.5" data-testid="overview-waiting" data-tour="waiting">
        <RailHead title="Waiting for you" href="/dashboard/requests">
          {count > 0 ? (
            <span className="grid h-5 min-w-5 place-items-center rounded-full bg-ask px-1.5 text-[11.5px] font-semibold text-white" data-testid="overview-waiting-count">
              {count}
            </span>
          ) : null}
        </RailHead>
        {first ? (
          <CompactPermissionCard key={first.id} request={first} onResolve={resolve} canResolve={canResolve} />
        ) : (
          <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-allow-fg">
            <CheckCircle2 className="h-[18px] w-[18px]" />
            All caught up
          </div>
        )}
      </section>
      <section className="rounded-[14px] border border-line bg-surface p-3.5" data-tour="activity">
        <RailHead title="Recent activity" href="/dashboard/activity" />
        <ActivityFeed items={activity} compact emptyMessage="No activity yet. Start an agent to see what it does." />
      </section>
    </aside>
  );
}

function RailHead({ title, href, children }: { title: string; href: string; children?: React.ReactNode }) {
  return (
    <div className="mb-2.5 flex items-center gap-2 text-[14px] font-semibold text-ink">
      <h2>{title}</h2>
      {children}
      <span className="flex-1" />
      <Link href={href} className="text-[12.5px] font-medium text-brand hover:underline">
        View all
      </Link>
    </div>
  );
}
