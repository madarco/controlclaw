"use client";

import { useMemo, useState } from "react";
import { ExternalLink, FolderOpen, Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { boxFilesBase, httpFileSource } from "../lib/files";
import { DownloadWorkspace } from "./DownloadWorkspace";
import { FilesExplorer } from "./FilesExplorer";

/**
 * The console's half of the file explorer: it knows which box to talk to and what this person may
 * do, and hands both to the explorer. The control plane's only contribution is the hostname — the
 * requests go from the browser to the box, so no file byte passes through ControlClaw.
 *
 * Two ways, by the box's domain. A box under `vm.controlclaw.com` is the same site as the console,
 * so the explorer runs here. A box under `ccl.bot` is not, and the browser will not send its cookie
 * from this page, so the explorer is the box's own page (`/__cc/files`) and this is the button that
 * opens it in a new tab (docs/plans/browser-enrollment.md §9).
 */
export function AgentFilesPanel({
  vmId,
  hostname,
  origin,
  agentName,
  canWrite,
  reachable,
  sameSite = true,
}: {
  vmId: string;
  hostname: string;
  /** Where the browser reaches the box's pages (`agentPagesOrigin`). */
  origin: string;
  agentName: string;
  canWrite: boolean;
  /** False when the box is off, booting or broken: there is nothing to list. */
  reachable: boolean;
  /**
   * False for a box on another site than the console (`ccl.bot`, `sharesConsoleSite`): the explorer
   * opens on the box itself instead.
   */
  sameSite?: boolean;
}) {
  const source = useMemo(() => httpFileSource(boxFilesBase(origin)), [origin]);

  const [opening, setOpening] = useState(false);

  // A one-shot link that the box swaps for a 12-hour session, landing on the box's own file
  // explorer (`next: "files"`). Not the chat's Open: that lands on OpenClaw's dashboard, which is
  // not where someone who pressed a button on the Files page expects to be. It has to open inside
  // the click, or a popup blocker eats it.
  const openFiles = () => openInNewTab(() => orpc.vm.openAgentFiles({ id: vmId }), "Couldn’t open the agent’s files");
  const pair = () => void openFiles();

  const openOnBox = async () => {
    setOpening(true);
    await openFiles();
    setOpening(false);
  };

  if (!sameSite && reachable) {
    return (
      <div className="rounded-xl border border-line bg-surface p-6 md:p-8" data-testid="files-on-box">
        <p className="max-w-[70ch] text-[13.5px] text-ink-2">
          {agentName}’s files open in a new tab on{" "}
          <span className="break-words font-mono text-[12.5px] text-ink">{hostname}</span>. Your browser reads them straight
          from the agent, so nothing you open passes through ControlClaw.
        </p>
        <Button variant="brand" className="mt-4" onClick={() => void openOnBox()} disabled={opening} data-testid="files-open-on-box">
          {opening ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderOpen className="h-3.5 w-3.5" />}
          Open files
          <ExternalLink className="h-3.5 w-3.5" />
        </Button>
      </div>
    );
  }

  if (!reachable) {
    return (
      <div className="rounded-xl border border-line bg-surface p-8 text-center" data-testid="files-unreachable">
        <p className="text-[13.5px] text-ink-2">
          {agentName}’s box isn’t running, so there are no files to browse.
        </p>
      </div>
    );
  }

  // A box on the console's own site: the explorer is drawn here, and Download workspace is a link
  // to the box, like every single-file download in it.
  return (
    <>
      <div className="mb-3 flex justify-end">
        <DownloadWorkspace base={boxFilesBase(origin)} onPair={pair} />
      </div>
      <FilesExplorer source={source} canWrite={canWrite} agentName={agentName} onPair={pair} />
    </>
  );
}
