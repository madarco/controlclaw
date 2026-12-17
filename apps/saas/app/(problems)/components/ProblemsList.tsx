"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { StatusLine } from "@/app/(dashboard)/components/console-ui";
import type { ProblemView } from "../lib/problems.schema";

/** How many show before "Show all". */
export const PROBLEMS_SHOWN = 5;

/**
 * The overview's problems (docs/features/problems.md): one line each, worst first, with the agent's
 * name and where to fix it. Nothing at all when there is none. Fix links are pages, which keep
 * their own rules, so every member sees them.
 */
export function ProblemsList({ problems, shown = PROBLEMS_SHOWN }: { problems: readonly ProblemView[]; shown?: number }) {
  const [all, setAll] = useState(false);
  if (problems.length === 0) return null;
  const visible = all ? problems : problems.slice(0, shown);
  const hidden = problems.length - visible.length;
  return (
    <div className="flex flex-col gap-3" data-testid="overview-problems">
      {visible.map((p) => (
        <StatusLine
          key={p.id}
          tone={p.severity === "err" ? "err" : "warn"}
          data-testid={`problem-${p.kind}`}
          right={
            p.fix ? (
              <Button asChild variant="outline" size="sm">
                <Link href={p.fix.href}>{p.fix.label}</Link>
              </Button>
            ) : null
          }
        >
          {p.agentName ? (
            <>
              <b>{p.agentName}</b>: {p.text}
            </>
          ) : (
            p.text
          )}
        </StatusLine>
      ))}
      {hidden > 0 || all ? (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setAll(!all)} data-testid="problems-show-all">
            {all ? "Show fewer" : `Show all (${problems.length})`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
