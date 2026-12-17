"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { AGENT_AUTHORED_KINDS, type PermissionRequestListItem } from "../lib/requests.schema";
import { metaFor } from "./PermissionCard";

/**
 * One permission request in the Overview's rail (the design's `rl-ask`): who asks for what, two
 * rows of detail, and Approve / Deny. A request whose approval needs more than a yes, an agent's
 * ask to change settings, create an agent or install a skill, shows Review instead and opens the
 * Permission requests page, where the full card says what approving does.
 */
export function CompactPermissionCard({
  request,
  onResolve,
  canResolve = true,
}: {
  request: PermissionRequestListItem;
  onResolve: (id: string, decision: "approved" | "denied") => Promise<void> | void;
  canResolve?: boolean;
}) {
  const { Icon, label } = metaFor(request.kind);
  const [pending, setPending] = useState<"approved" | "denied" | null>(null);
  const agent = request.vmName ?? "An agent";
  // A command or a plugin's text is the agent's own words: shown as code, after the kind's name.
  const agentText = AGENT_AUTHORED_KINDS.has(request.kind);
  const needsFullCard = request.kind === "settings_change";
  const decide = async (d: "approved" | "denied") => {
    if (pending) return;
    setPending(d);
    try {
      await onResolve(request.id, d);
    } finally {
      setPending(null);
    }
  };
  return (
    <div className="rounded-[12px] border border-ask-border bg-surface p-3" data-testid="compact-permission-card" data-kind={request.kind}>
      <div className="flex items-start gap-2.5">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-ask-soft text-ask-fg">
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] leading-[1.3] font-semibold break-words text-ink">
            {agent}: {agentText ? label : request.title}
          </div>
          <div className="mt-0.5 text-[12px] text-ink-2">
            Asked <RelativeTime date={request.createdAt} />
            {request.rule ? (
              <>
                {" · rule: "}
                <span className="font-mono text-[11px]">{request.rule}</span>
              </>
            ) : null}
          </div>
        </div>
      </div>
      {agentText ? (
        <pre className="mt-2.5 max-h-16 overflow-hidden rounded-[9px] border border-line bg-bg-2 px-2.5 py-1.5 font-mono text-[11.5px] break-all whitespace-pre-wrap text-ink">
          {request.title}
        </pre>
      ) : request.detail.length > 0 ? (
        <dl className="mt-2.5 rounded-[9px] border border-line bg-bg-2 px-2.5 py-0.5 text-[12px]">
          {request.detail.slice(0, 2).map(([k, v], i) => (
            <div key={i} className="flex justify-between gap-2.5 border-line py-1.5 [&:not(:first-child)]:border-t">
              <dt className="shrink-0 text-ink-2">{k}</dt>
              <dd className="min-w-0 truncate text-right font-mono text-[11.5px] text-ink" title={v}>
                {v}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="mt-2.5">
        {!canResolve ? (
          <p className="text-[12px] text-ink-2">Waiting on an owner or admin</p>
        ) : needsFullCard ? (
          <Button asChild size="sm" variant="outline-surface" className="h-8 w-full">
            <Link href="/dashboard/requests">Review</Link>
          </Button>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 bg-allow text-white hover:bg-allow/90 hover:text-white"
              disabled={pending !== null}
              onClick={() => void decide("approved")}
              data-testid="compact-request-approve"
            >
              <Check className="h-3.5 w-3.5" />
              Approve
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline-surface"
              className="h-8 gap-1.5"
              disabled={pending !== null}
              onClick={() => void decide("denied")}
              data-testid="compact-request-deny"
            >
              <X className="h-3.5 w-3.5" />
              Deny
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
