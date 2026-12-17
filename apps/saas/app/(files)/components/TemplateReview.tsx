"use client";

import { useEffect, useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { FilesRequestError, TEXT_EDIT_MAX_BYTES, type FileSource } from "../lib/files";
import { FileTypeIcon } from "./FilePane";

/**
 * Reviewing the files a template keeps, on the agent's own Files page (docs/features/agent-templates.md).
 *
 * Applying a template to an agent that already runs never overwrites the agent's instruction files
 * (SOUL.md, AGENTS.md). After a preview in the console, this panel shows each such file the agent
 * has next to the template's text for it, so a person can keep theirs, take the template's, or
 * merge the two by hand. The agent's text is read and saved by the browser straight from and to the
 * agent, like every file here; the template's text comes from the agent too. Nothing passes through
 * ControlClaw.
 */

export type TemplateReviewFile = { step: string; title: string; path: string; text: string; exists: boolean };
export type TemplateReviewData = { template: string | null; files: TemplateReviewFile[] };

/** `GET <files base>/template-review`, with the browser's own cookie. An agent without the route has nothing to review. */
export function templateReviewLoader(base: string): () => Promise<TemplateReviewData> {
  return async () => {
    const res = await fetch(`${base}/template-review`, { credentials: "include" });
    if (!res.ok) return { template: null, files: [] };
    const data = (await res.json()) as Partial<TemplateReviewData>;
    return { template: typeof data.template === "string" ? data.template : null, files: Array.isArray(data.files) ? data.files : [] };
  };
}

type Loaded = { state: "loading" } | { state: "ready"; original: string; mtime: string } | { state: "unreadable"; why: string };

const nameOf = (path: string) => path.split("/").pop() ?? path;
const bytes = (text: string) => new Blob([text]).size;

function ReviewEditor({ file, source, canWrite, onSaved, onDirty }: { file: TemplateReviewFile; source: FileSource; canWrite: boolean; onSaved: () => void; /** Whether the box holds text that is not saved. */ onDirty: (dirty: boolean) => void }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  // The file changed on the agent after it was loaded here: nothing is saved over it. What was
  // typed stays in the box, and the agent's text as it is now is shown next to it.
  const [conflict, setConflict] = useState<{ text: string | null; mtime: string | null } | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const load = async () => {
    setLoaded({ state: "loading" });
    setConflict(null);
    try {
      const preview = await source.preview(file.path);
      if (preview.kind !== "text" || preview.truncated || preview.size > TEXT_EDIT_MAX_BYTES) return setLoaded({ state: "unreadable", why: "This file is too large to edit here, or isn’t text. Open it in the list below." });
      setText(preview.content);
      setLoaded({ state: "ready", original: preview.content, mtime: preview.mtime });
    } catch (error) {
      setLoaded({ state: "unreadable", why: error instanceof Error && error.message ? error.message : "Couldn’t read the agent’s file. Try again." });
    }
  };
  useEffect(() => {
    void load();
    // One load per file; `load` closes over the file and the source, which do not change under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path]);

  // Told to the panel, which keeps this editor while another file is open and warns before the page is left.
  const dirty = loaded.state === "ready" && text !== loaded.original;
  useEffect(() => {
    onDirty(dirty);
    // `onDirty` is an inline function of the panel; only the answer matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty]);

  if (loaded.state === "loading") return <p className="flex items-center gap-2 px-4 py-4 text-[13px] text-ink-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading the agent’s file…</p>;
  if (loaded.state === "unreadable") return <p className="px-4 py-4 text-[13px] text-ink-2" data-testid="template-review-unreadable">{loaded.why}</p>;

  const changed = text !== loaded.original;
  const tooLarge = bytes(text) > TEXT_EDIT_MAX_BYTES;
  /** Reads the agent's text as it is now, to show next to what was typed. */
  const readNow = async () => {
    try {
      const now = await source.preview(file.path);
      setConflict(now.kind === "text" && !now.truncated ? { text: now.content, mtime: now.mtime } : { text: null, mtime: now.mtime });
    } catch {
      setConflict({ text: null, mtime: null });
    }
  };
  /** `over`: the time of the agent's text the person was just shown, when they chose to write over it. */
  const save = async (over?: string) => {
    setSaving(true);
    try {
      const written = await source.write(file.path, text, { expectMtime: over ?? loaded.mtime });
      setLoaded({ state: "ready", original: text, mtime: written.mtime });
      setConflict(null);
      setSavedAt(new Date().toISOString());
      toast.success(`Saved ${nameOf(file.path)}`);
      onSaved();
    } catch (error) {
      // Also when it changed once more while the person was deciding: shown again, never written over unseen.
      if (error instanceof FilesRequestError && error.code === "changed") await readNow();
      else toast.error(error instanceof Error && error.message ? error.message : "Couldn’t save the file. Try again.");
    } finally {
      setSaving(false);
    }
  };
  const takeTheirs = () => {
    if (conflict?.text == null || !conflict.mtime) return void load();
    setText(conflict.text);
    setLoaded({ state: "ready", original: conflict.text, mtime: conflict.mtime });
    setConflict(null);
  };

  return (
    <div className="border-t border-line px-4 py-4" data-testid="template-review-editor">
      <div className="grid gap-4 md:grid-cols-2">
        <div className="min-w-0">
          <div className="mb-1.5 text-[12.5px] font-semibold text-ink">This agent’s text</div>
          <textarea
            value={text}
            onChange={(e) => (setText(e.target.value), setSavedAt(null))}
            readOnly={!canWrite}
            spellCheck={false}
            aria-label={`This agent’s ${nameOf(file.path)}`}
            className="block h-[22rem] w-full resize-y rounded-[10px] border border-line bg-surface p-3 font-mono text-[12.5px] leading-[1.55] text-ink outline-none focus-visible:border-brand"
            data-testid="template-review-text"
          />
        </div>
        <div className="min-w-0">
          <div className="mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-[12.5px] font-semibold text-ink">The template’s text, as kept on this agent</span>
            {canWrite ? (
              <span className="flex flex-wrap gap-1.5">
                <Button size="sm" variant="outline" className="h-7 px-2 text-[12px]" onClick={() => (setText(file.text), setSavedAt(null))} data-testid="template-review-use">
                  Use the template’s text
                </Button>
                <Button size="sm" variant="outline" className="h-7 px-2 text-[12px]" onClick={() => (setText((t) => `${t.replace(/\n*$/, "")}\n\n${file.text}`), setSavedAt(null))} data-testid="template-review-append">
                  Add the template’s text below
                </Button>
              </span>
            ) : null}
          </div>
          <pre className="h-[22rem] overflow-auto rounded-[10px] border border-line bg-bg-2 p-3 font-mono text-[12.5px] leading-[1.55] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]" data-testid="template-review-template-text">
            {file.text}
          </pre>
        </div>
      </div>

      {conflict ? (
        <div className="mt-3 rounded-[10px] border border-ask bg-ask-soft p-3 text-[13px] text-ink" data-testid="template-review-conflict">
          <p>This file was changed on the agent after you opened it here, so nothing was saved. Your text is still in the box above. This is the agent’s text now:</p>
          {conflict.text !== null ? (
            <pre className="mt-2 max-h-56 overflow-auto rounded-lg border border-line bg-surface p-3 font-mono text-[12.5px] leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="template-review-theirs">
              {conflict.text}
            </pre>
          ) : (
            <p className="mt-2 text-ink-2">Couldn’t read it. Open the file in the list below to see it.</p>
          )}
          <div className="mt-2.5 flex flex-wrap gap-2">
            {conflict.mtime ? (
              <Button size="sm" variant="outline" onClick={() => void save(conflict.mtime!)} disabled={saving || tooLarge} data-testid="template-review-overwrite">
                Overwrite it with my text
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={takeTheirs} disabled={saving} data-testid="template-review-take-theirs">
              Use the agent’s new text (drops what I typed)
            </Button>
          </div>
        </div>
      ) : null}
      {tooLarge ? <p className="mt-3 text-[12.5px] text-block-fg">This is over 1 MB, the most you can save here.</p> : null}

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        {canWrite ? (
          <>
            <Button size="sm" onClick={() => void save()} disabled={saving || !changed || tooLarge || !!conflict} data-testid="template-review-save">
              {saving ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
              Save to the agent
            </Button>
            <Button size="sm" variant="ghost" onClick={() => (setText(loaded.original), setSavedAt(null))} disabled={saving || !changed}>
              Undo my changes
            </Button>
          </>
        ) : null}
        <span className="min-w-0 flex-1 text-[12.5px] text-ink-2" data-testid="template-review-state">
          {!canWrite
            ? "Your pass for this agent can read its files but not change them."
            : savedAt && !changed
              ? "Saved. You can go back to the console tab."
              : changed
                ? "Not saved yet."
                : "Unchanged: the file stays as it is."}
        </span>
      </div>
    </div>
  );
}

export function TemplateReview({ load, source, canWrite, className }: { load: () => Promise<TemplateReviewData>; source: FileSource; canWrite: boolean; className?: string }) {
  const [data, setData] = useState<TemplateReviewData | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // Every file that was opened keeps its editor, hidden while another is shown: what was typed in
  // one is still there after looking at the other.
  const [opened, setOpened] = useState<string[]>([]);
  const [unsaved, setUnsaved] = useState<string[]>([]);
  const [saved, setSaved] = useState<string[]>([]);
  // Leaving or reloading the page with text that was not saved asks first, as the file editor below does.
  const anyUnsaved = unsaved.length > 0;
  useEffect(() => {
    if (!anyUnsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [anyUnsaved]);
  useEffect(() => {
    let cancelled = false;
    load().then(
      (got) => !cancelled && setData(got),
      () => !cancelled && setData({ template: null, files: [] }),
    );
    return () => {
      cancelled = true;
    };
    // Asked once when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Only files the agent has: one it does not have is written by the template when it is applied.
  const files = (data?.files ?? []).filter((f) => f.exists);
  if (!files.length) return null;

  return (
    <section className={cn("mb-5 overflow-hidden rounded-xl border border-line bg-surface", className)} data-testid="template-review">
      <div className="px-4 pt-4 pb-3">
        <h2 className="text-[15px] font-semibold text-ink">Files the template keeps as they are</h2>
        <p className="mt-1 max-w-[78ch] text-[13px] text-ink-2">
          A template was previewed for this agent in the console. Applying it doesn’t touch {files.length === 1 ? "this file" : "these files"}, because the agent already has {files.length === 1 ? "it" : "them"}.
          Compare each with the template’s text and keep yours, take the template’s, or mix the two. This browser saves your text directly to the agent. The
          template’s text shown here is the copy this agent keeps.
        </p>
      </div>
      <ul className="border-t border-line">
        {files.map((file) => (
          <li key={file.step} className="border-b border-line last:border-b-0" data-testid="template-review-file">
            <button
              type="button"
              aria-expanded={open === file.step}
              onClick={() => {
                setOpen(open === file.step ? null : file.step);
                setOpened((o) => (o.includes(file.step) ? o : [...o, file.step]));
              }}
              className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left outline-none hover:bg-bg-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
              data-testid="template-review-open"
            >
              <FileTypeIcon name={file.path} className="h-4 w-4" />
              <span className="min-w-0 flex-1 basis-[12rem]">
                <span className="block text-[13.5px] font-medium text-ink [overflow-wrap:anywhere]">{nameOf(file.path)}</span>
                <span className="block text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">{file.title}</span>
              </span>
              {unsaved.includes(file.step) ? (
                <span className="text-[12.5px] font-medium text-ask-fg" data-testid="template-review-unsaved">
                  Not saved
                </span>
              ) : saved.includes(file.step) ? (
                <span className="flex items-center gap-1 text-[12.5px] font-medium text-allow-fg">
                  <Check className="h-3.5 w-3.5" /> Saved
                </span>
              ) : null}
              <span className="text-[12.5px] font-medium text-brand-ink">{open === file.step ? "Close" : canWrite ? "Compare and edit" : "Compare"}</span>
            </button>
            {opened.includes(file.step) ? (
              <div hidden={open !== file.step}>
                <ReviewEditor
                  file={file}
                  source={source}
                  canWrite={canWrite}
                  onSaved={() => setSaved((s) => (s.includes(file.step) ? s : [...s, file.step]))}
                  onDirty={(dirty) => setUnsaved((u) => (dirty ? (u.includes(file.step) ? u : [...u, file.step]) : u.filter((step) => step !== file.step)))}
                />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
