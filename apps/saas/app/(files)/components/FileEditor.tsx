"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { Check, Loader2, RotateCcw, Save, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { isMarkdown, type Preview } from "../lib/files";
import { FileMeta, PaneHeader } from "./FilePane";

/**
 * The preview pane in edit mode: one text file, Save, Cancel, and the unsaved dot between them.
 *
 * Markdown opens in the WYSIWYG editor with a Source toggle; everything else opens in CodeMirror.
 * Both are loaded on demand — a page of people reading files should not download ProseMirror —
 * and both are uncontrolled, so the text lives here and is pushed into them only on mount.
 *
 * Saving is optimistic: the box is told the date the file had when it was read, and answers 409
 * if the agent has written to it since. That is the dialog at the bottom, and its Overwrite sends
 * the same text again with no date.
 */

const MarkdownEditor = dynamic(() => import("./MarkdownEditor").then((m) => m.MarkdownEditor), {
  ssr: false,
  loading: () => <EditorLoading />,
});
const CodeEditor = dynamic(() => import("./CodeEditor").then((m) => m.CodeEditor), {
  ssr: false,
  loading: () => <EditorLoading />,
});

function EditorLoading() {
  return (
    <div className="flex items-center gap-2 py-6 text-[13px] text-ink-2">
      <Loader2 className="h-3.5 w-3.5 animate-spin" />
      Opening the editor…
    </div>
  );
}

/** What the explorer's write came back as. `failed` has already been reported to the person. */
export type SaveOutcome = "saved" | "conflict" | "failed";

export interface FileEditorProps {
  preview: Preview & { kind: "text" };
  /** `expectMtime` null is an explicit overwrite — the conflict dialog's second button. */
  onSave: (content: string, expectMtime: string | null) => Promise<SaveOutcome>;
  /** Throw this editor's text away and read the file off the box again. */
  onReload: () => void;
  onCancel: () => void;
  onDirtyChange: (dirty: boolean) => void;
  /**
   * Markdown in CodeMirror only, without the WYSIWYG editor: it re-serialises the text it loads,
   * which turns a page's YAML frontmatter into a rule and a heading and escapes `[[links]]` (the
   * brain's pages).
   */
  sourceOnly?: boolean;
  /**
   * `pane`: the Files page's right-hand pane, with the same header as the preview (icon, name, size
   * and date) and a back button on a phone. `inline` (the default): a plain row of buttons, for a
   * page that draws its own header (the brain's pages).
   */
  layout?: "inline" | "pane";
  /** `pane` only: back to the folder on a phone. */
  onBack?: () => void;
}

export function FileEditor({
  preview,
  onSave,
  onReload,
  onCancel,
  onDirtyChange,
  sourceOnly = false,
  layout = "inline",
  onBack,
}: FileEditorProps) {
  const markdown = isMarkdown(preview.name) && !sourceOnly;
  const [content, setContent] = useState(preview.content);
  const [mode, setMode] = useState<"rich" | "source">(markdown ? "rich" : "source");
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);

  /**
   * What counts as "unchanged". Normally the file's own bytes — but the WYSIWYG editor parses
   * and re-serialises the markdown, which is not the identity, so opening a file there can
   * already differ from what is on disk. It reports that serialisation once, and it becomes the
   * baseline; otherwise the unsaved dot would be lit before anyone had typed anything.
   */
  const [baseline, setBaseline] = useState(preview.content);
  const baselineSet = useRef(false);
  const noteBaseline = (serialised: string) => {
    if (baselineSet.current) return;
    baselineSet.current = true;
    setBaseline(serialised);
  };
  const dirty = content !== baseline;

  const report = useRef(onDirtyChange);
  report.current = onDirtyChange;
  useEffect(() => {
    report.current(dirty);
  }, [dirty]);
  // The explorer's leave-guard must not keep asking about an editor that has gone.
  useEffect(() => () => report.current(false), []);

  const save = async (expectMtime: string | null) => {
    if (saving) return;
    setSaving(true);
    try {
      const outcome = await onSave(content, expectMtime);
      setConflict(outcome === "conflict");
    } finally {
      setSaving(false);
    }
  };

  // ⌘/Ctrl+S from inside either editor. On the container rather than in CodeMirror's keymap, so
  // the WYSIWYG editor — which knows nothing about this app — gets it too.
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "s" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    void save(preview.mtime || null);
  };

  const dirtyDot = dirty ? (
    <span className="h-[7px] w-[7px] shrink-0 rounded-full bg-brand" title="Unsaved changes" data-testid="file-editor-dirty">
      <span className="sr-only">Unsaved changes</span>
    </span>
  ) : null;

  const controls = (
    <>
      {markdown ? (
        <div className="inline-flex rounded-lg border border-line bg-bg-2 p-0.5" role="group" aria-label="Editor" data-testid="file-editor-mode">
          {(["rich", "source"] as const).map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => setMode(option)}
              className={cn(
                "rounded-md px-2.5 py-1 text-[12px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-brand",
                mode === option ? "bg-surface text-ink shadow-sm" : "text-ink-2 hover:text-ink",
              )}
              data-testid={`file-editor-mode-${option}`}
              aria-pressed={mode === option}
            >
              {option === "rich" ? "Rich" : "Source"}
            </button>
          ))}
        </div>
      ) : null}

      <Button size="sm" variant={layout === "pane" ? "ghost" : "outline"} onClick={onCancel} disabled={saving} data-testid="file-editor-cancel">
        <X className="h-3.5 w-3.5" />
        Cancel
      </Button>
      <Button
        size="sm"
        variant="brand"
        onClick={() => void save(preview.mtime || null)}
        disabled={saving || !dirty}
        data-testid="file-editor-save"
      >
        {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
        Save
      </Button>
    </>
  );

  const editor =
    markdown && mode === "rich" ? (
      <MarkdownEditor value={content} onChange={setContent} onReady={noteBaseline} />
    ) : (
      <CodeEditor value={content} fileName={preview.name} onChange={setContent} />
    );

  const hint = (
    <p className="mt-2 text-[12.5px] text-ink-2" data-testid="file-editor-hint">
      {markdown && mode === "rich"
        ? "Press ⌘S or Ctrl+S to save as plain Markdown. Saving from this view can change list markers and blank lines."
        : sourceOnly
          ? "Press ⌘S or Ctrl+S to save."
          : "Press ⌘S or Ctrl+S to save the file on the box, not on ControlClaw."}
    </p>
  );

  return (
    <div
      data-testid="file-editor"
      data-dirty={dirty ? "1" : "0"}
      onKeyDown={onKeyDown}
      className={layout === "pane" ? "flex min-w-0 flex-1 flex-col" : undefined}
    >
      {layout === "pane" ? (
        <>
          <PaneHeader name={preview.name} meta={<FileMeta preview={preview} />} onBack={onBack} after={dirtyDot} nameTestId="file-editor-name">
            {controls}
          </PaneHeader>
          <div className="min-w-0 px-3 py-3 sm:px-4">
            <div className="overflow-hidden rounded-[10px] border border-brand-border bg-surface px-3 py-2 sm:px-5 sm:py-3">{editor}</div>
            {hint}
          </div>
        </>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="mr-auto flex min-w-0 items-center gap-2">
              <span className="truncate font-mono text-[13.5px] font-semibold text-ink" data-testid="file-editor-name">
                {preview.name}
              </span>
              {dirtyDot}
            </div>
            {controls}
          </div>
          <div className="overflow-hidden rounded-[12px] border border-line bg-bg-2 p-3">{editor}</div>
          {hint}
        </>
      )}

      <AlertDialog open={conflict} onOpenChange={(o) => !o && !saving && setConflict(false)}>
        <AlertDialogContent data-testid="file-editor-conflict">
          <AlertDialogHeader>
            <AlertDialogTitle>The agent changed this file while you were editing it</AlertDialogTitle>
            <AlertDialogDescription>
              Reload to see what the agent wrote and lose your changes, or overwrite to keep yours and
              replace the agent’s.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setConflict(false);
                onReload();
              }}
              disabled={saving}
              data-testid="file-editor-conflict-reload"
            >
              <RotateCcw className="h-4 w-4" />
              Reload
            </Button>
            <Button
              variant="destructive"
              onClick={() => void save(null)}
              disabled={saving}
              data-testid="file-editor-conflict-overwrite"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              Overwrite
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
