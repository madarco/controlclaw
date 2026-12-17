"use client";

import { cn } from "@/lib/utils";
import { CopyButton } from "@/components/ui/copy-button";

/**
 * The service account's address (`client_email`) as a monospace chip with a Copy button. It is the
 * one thing people have to type into Drive's Share dialog, so wherever the page shows it, it can be
 * copied.
 */
export function ServiceAccountAddress({ email, className, "data-testid": testId }: { email: string; className?: string; "data-testid"?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-2", className)} data-testid={testId}>
      <code className="min-w-0 break-all rounded-md border border-line bg-bg px-2 py-1 font-mono text-[12.5px] text-ink" data-testid={testId ? `${testId}-email` : undefined}>
        {email}
      </code>
      <CopyButton value={email} toastMessage="Address copied" className="shrink-0" data-testid={testId ? `${testId}-copy` : undefined} />
    </div>
  );
}
