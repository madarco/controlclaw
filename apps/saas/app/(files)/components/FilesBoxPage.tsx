"use client";

import { BoxPageBody, BoxPageHead } from "@/app/(agents)/components/box-kit/box-kit";
import type { FileSource } from "../lib/files";
import { DownloadWorkspace } from "./DownloadWorkspace";
import { FilesExplorer } from "./FilesExplorer";
import { TemplateReview, type TemplateReviewData } from "./TemplateReview";

/**
 * The Files page the agent serves itself (`/__cc/files`), inside the shell's main panel: the title
 * with Download workspace, the template review when a template was previewed, and the explorer.
 * `box/main.tsx` renders it on the agent; `/demo/files` renders it inside `BoxShellDemo`.
 */
export function FilesBoxPage({
  source,
  filesBase,
  canWrite,
  agentName,
  onPair,
  loadReview,
}: {
  source: FileSource;
  /** Where the agent's `/files` routes are: Download workspace asks it for the zip. */
  filesBase: string;
  canWrite: boolean;
  agentName: string;
  onPair?: () => void;
  loadReview: () => Promise<TemplateReviewData>;
}) {
  return (
    <BoxPageBody wide>
      <BoxPageHead
        title="Files"
        sub={
          canWrite
            ? "The agent’s home folder: what it wrote, what you gave it, and its OpenClaw settings. Drop files on the panel to upload them."
            : "The agent’s home folder: what it wrote, what you gave it, and its OpenClaw settings."
        }
      >
        <DownloadWorkspace base={filesBase} onPair={onPair} />
      </BoxPageHead>
      {/* After a template preview in the console: the files it keeps, each next to the template's text. */}
      <TemplateReview load={loadReview} source={source} canWrite={canWrite} />
      <FilesExplorer source={source} canWrite={canWrite} agentName={agentName} onPair={onPair} />
    </BoxPageBody>
  );
}
