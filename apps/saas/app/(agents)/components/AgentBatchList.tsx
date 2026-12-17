import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Badge, Card } from "@/app/(dashboard)/components/console-ui";
import type { BatchListItem } from "../lib/agent-batch";

/**
 * The organization's latest batches, under the agents on the Agents page: how a finished batch is
 * found again, and where its failed rows are retried. Drawn for owners and admins only. Nothing is
 * drawn when there has never been a batch.
 */
export function AgentBatchList({ batches }: { batches: BatchListItem[] }) {
  if (!batches.length) return null;
  return (
    <section className="mt-8" data-testid="agent-batch-list">
      <h2 className="mb-2.5 text-[13.5px] font-semibold text-ink">Agents created together</h2>
      <Card>
        <ul className="divide-y divide-line">
          {batches.map((b) => {
            const total = b.counts.created + b.counts.failed + b.counts.skipped + b.counts.waiting;
            return (
              <li key={b.id}>
                <Link href={`/dashboard/agents/batches/${b.id}`} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-3 hover:bg-bg/40" data-testid={`agent-batch-${b.id}`}>
                  <span className="min-w-0 flex-1 basis-[12rem]">
                    <span className="block truncate text-[13.5px] font-medium text-ink">
                      {total} row{total === 1 ? "" : "s"} · {b.template}
                    </span>
                    <span className="block text-[12.5px] text-ink-2">
                      {new Date(b.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} · {b.counts.created} created
                      {b.counts.skipped ? ` · ${b.counts.skipped} not created` : ""}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-1.5">
                    {b.counts.failed ? <Badge tone="block">{b.counts.failed} failed</Badge> : null}
                    {b.status === "running" ? <Badge tone="brand">Creating, {b.counts.waiting} to go</Badge> : b.cancelled ? <Badge>Cancelled</Badge> : b.stopped ? <Badge tone="ask">Stopped</Badge> : <Badge tone="allow">Finished</Badge>}
                    <ChevronRight className="h-4 w-4 shrink-0 text-ink-2" />
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      </Card>
    </section>
  );
}
