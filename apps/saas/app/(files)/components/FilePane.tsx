"use client";

import {
  ArrowLeft,
  File as FileIcon,
  FileArchive,
  FileCode,
  FileCog,
  FileImage,
  FileText,
  FolderClosed,
  FolderOpen,
  Link2Off,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { RelativeTime } from "@controlclaw/console-ui/kit/RelativeTime";
import { fileType, formatBytes, type FileType, type Preview } from "../lib/files";

/**
 * The parts the preview and the editor share: the icon for a kind of file, the header over the
 * open file, and the back button that returns to the folder on a phone.
 */

const TYPE_ICON: Record<FileType, { icon: typeof FileIcon; tone: string }> = {
  markdown: { icon: FileText, tone: "text-brand" },
  config: { icon: FileCog, tone: "text-kind-meeting" },
  code: { icon: FileCode, tone: "text-kind-web" },
  image: { icon: FileImage, tone: "text-kind-call" },
  archive: { icon: FileArchive, tone: "text-kind-email" },
  text: { icon: FileText, tone: "text-ink-2" },
  other: { icon: FileIcon, tone: "text-ink-2" },
};

/** A folder (open or shut), a link out of the workspace, or a file coloured by what it is. */
export function FileTypeIcon({
  name,
  dir,
  open,
  blocked,
  className,
}: {
  name: string;
  dir?: boolean;
  open?: boolean;
  blocked?: boolean;
  className?: string;
}) {
  const cls = cn("h-[15px] w-[15px] shrink-0", className);
  if (blocked) return <Link2Off className={cn(cls, "text-ask-fg")} aria-hidden />;
  if (dir) {
    const Icon = open ? FolderOpen : FolderClosed;
    return <Icon className={cn(cls, "text-ask")} aria-hidden />;
  }
  const { icon: Icon, tone } = TYPE_ICON[fileType(name)];
  return <Icon className={cn(cls, tone)} aria-hidden />;
}

/** Back to the folder: only on a phone, where the tree and the file are two views. */
export function BackButton({ onBack, className }: { onBack?: () => void; className?: string }) {
  if (!onBack) return null;
  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      onClick={onBack}
      aria-label="Back to the folder"
      className={cn("-ml-1 lg:hidden", className)}
      data-testid="files-back"
    >
      <ArrowLeft className="h-4 w-4" />
    </Button>
  );
}

/** The bar over the open file: back, icon, name and a line under it, then the file's own buttons. */
export function PaneHeader({
  name,
  meta,
  onBack,
  after,
  children,
  nameTestId,
}: {
  name: string;
  meta?: React.ReactNode;
  onBack?: () => void;
  /** Next to the name (the unsaved dot). */
  after?: React.ReactNode;
  children?: React.ReactNode;
  nameTestId?: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-line px-4 py-3">
      <BackButton onBack={onBack} />
      <FileTypeIcon name={name} className="h-[18px] w-[18px]" />
      <div className="min-w-0 flex-1 basis-[10rem]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[13.5px] font-semibold text-ink" data-testid={nameTestId}>
            {name}
          </span>
          {after}
        </div>
        {meta ? <div className="truncate text-[12.5px] text-ink-2">{meta}</div> : null}
      </div>
      {children ? <div className="flex flex-wrap items-center gap-1.5">{children}</div> : null}
    </div>
  );
}

/** "422 B · changed 2h ago · text/markdown", with the exact date on hover. */
export function FileMeta({ preview }: { preview: Preview }) {
  return (
    <span data-testid="file-preview-meta">
      {formatBytes(preview.size)}
      {preview.mtime ? (
        <>
          {" · "}
          changed <RelativeTime date={preview.mtime} />
        </>
      ) : null}
      {" · "}
      <span className="font-mono">{preview.mime}</span>
    </span>
  );
}

