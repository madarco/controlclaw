"use client";

import { useState, type ComponentProps } from "react";
import { Loader2, Monitor } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";

/**
 * Screen: the agent's live browser, in a tab of its own on the box's address.
 *
 * It used to be framed inside the console. A box under `ccl.bot` is another *site* from the console,
 * and a framed page on another site gets no cookies in Safari, so the view never connected there
 * (docs/plans/browser-enrollment.md §9). In a tab of its own the box's cookie is first-party in every
 * browser. The link is minted inside the click: it lives 60 seconds and works once.
 */
export function OpenScreenButton({
  vmId,
  disabled,
  children,
  ...button
}: { vmId: string } & Omit<ComponentProps<typeof Button>, "onClick">) {
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    await openInNewTab(() => orpc.vm.openAgentBrowser({ id: vmId }), "Couldn’t open the agent’s screen");
    setBusy(false);
  };
  return (
    <Button {...button} disabled={disabled || busy} onClick={() => void open()}>
      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Monitor className="h-3.5 w-3.5" />}
      {children ?? "Screen"}
    </Button>
  );
}
