"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { orpc } from "@/lib/orpc.client";

interface OpenInOrgCardProps {
  organizationId: string;
  organizationName: string;
  /** The organization the reader is in now; null when it is unknown. */
  activeName: string | null;
  /** A console path, already checked to be relative. */
  to: string;
  /** Injected in the demo page; defaults to the real oRPC call. */
  switchTo?: (organizationId: string) => Promise<unknown>;
  /** Called instead of opening the page: the demo uses it. */
  onOpened?: (to: string) => void;
}

/**
 * Asks before an email link switches organizations (`/org/<id>?to=…`): the link is for one
 * organization and the reader is in another. Switching reloads the page, like the sidebar's switcher.
 */
export function OpenInOrgCard({ organizationId, organizationName, activeName, to, switchTo, onOpened }: OpenInOrgCardProps) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const open = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await (switchTo ?? ((id: string) => orpc.organizations.setActive({ organizationId: id })))(organizationId);
      if (onOpened) {
        onOpened(to);
        setBusy(false);
        return;
      }
      window.location.href = to;
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };

  return (
    <div data-testid="open-in-org" className="min-w-0">
      <h1 className="text-lg font-semibold text-foreground break-words">This link is for {organizationName}</h1>
      <p className="mt-2 text-sm text-muted-foreground break-words">
        {activeName ? `You are in ${activeName} now. ` : ""}Switch to {organizationName} to open it.
      </p>
      {failed ? <p className="mt-3 text-sm text-destructive">Couldn’t switch organizations. Try again.</p> : null}
      <div className="mt-6 flex min-w-0 flex-wrap items-center gap-3">
        <Button onClick={open} disabled={busy} className="h-auto min-h-9 max-w-full whitespace-normal py-2 text-left">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Switch to {organizationName}
        </Button>
        <Button variant="ghost" asChild className="h-auto min-h-9 max-w-full whitespace-normal py-2 text-left">
          <Link href="/dashboard">{activeName ? `Stay in ${activeName}` : "Cancel"}</Link>
        </Button>
      </div>
    </div>
  );
}
