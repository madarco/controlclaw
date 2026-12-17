"use client";

import { useRef, useState } from "react";
import { Check, Loader2, Plus, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { cn } from "@/lib/utils";
import { SkillMarkdown } from "@/app/(skills)/components/SkillMarkdown";
import { shortHash, sizeText } from "@/app/(skills)/lib/org-skills.schema";
import { NOTES_ALWAYS_CHARS, NOTES_FILE_KB, NOTES_FILES, NOTES_TOTAL_MB, NOTES_UPLOAD_MB, notesDescriptionSchema, notesNameSchema, notesTitleSchema, type NotesCheck, type NotesFileData, type NotesSaved, type NotesUploaded, type SaveNotesInput } from "../lib/org-notes.schema";

/**
 * Writing a set of shared notes (docs/features/shared-notes.md): a name, a title, and Markdown
 * files, typed here or taken from an upload. One file can be marked as always loaded. Nothing is
 * decided here: Check, Upload and Save send the files to the server, which answers with the set as
 * it read it or with every problem.
 */

export type NotesEditorActions = {
  check: (input: { files: NotesFileData[]; always: string | null }) => Promise<NotesCheck>;
  upload: (input: { name: string; data: string }) => Promise<NotesUploaded>;
  save: (input: SaveNotesInput) => Promise<NotesSaved>;
};

const FILE_PATH = /^[A-Za-z0-9_][A-Za-z0-9._ -]*(\/[A-Za-z0-9_][A-Za-z0-9._ -]*)*\.md$/;
const order = (files: NotesFileData[]) => [...files].sort((a, b) => a.path.localeCompare(b.path));
const failed = (e: unknown) => (e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");
const problemOf = (schema: { safeParse: (v: string) => { error?: { issues: Array<{ message: string }> } } }, value: string) => schema.safeParse(value).error?.issues[0]?.message ?? null;

/** A file the person picked, as base64. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Couldn’t read the file. Try again."));
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.readAsDataURL(file);
  });
}

export function NotesEditor({
  initial,
  editing,
  actions,
  onSaved,
  onCancel,
}: {
  initial: { name: string; title: string; description: string; files: NotesFileData[]; always: string | null };
  /** The set a new version is being written for. Left out: a new set. */
  editing?: { id: string; version: number } | null;
  actions?: NotesEditorActions;
  onSaved?: (id: string) => void;
  onCancel?: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [title, setTitle] = useState(initial.title);
  const [description, setDescription] = useState(initial.description);
  const [files, setFiles] = useState(() => order(initial.files));
  const [always, setAlways] = useState<string | null>(initial.always);
  const [path, setPath] = useState(() => order(initial.files)[0]?.path ?? "");
  const [newPath, setNewPath] = useState("");
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState(false);
  const [origin, setOrigin] = useState<"editor" | "upload">("editor");
  const [busy, setBusy] = useState<"check" | "save" | "upload" | null>(null);
  const [result, setResult] = useState<NotesCheck | null>(null);
  const [dropped, setDropped] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const file = files.find((f) => f.path === path) ?? files[0];
  const edit = (next: NotesFileData[], nextAlways: string | null = always) => {
    setFiles(order(next));
    setAlways(nextAlways && next.some((f) => f.path === nextAlways) ? nextAlways : null);
    // What the server said was about the files as they were.
    setResult(null);
    setError(null);
  };
  const nameProblem = name ? problemOf(notesNameSchema, name) : null;
  const titleProblem = title ? problemOf(notesTitleSchema, title) : null;
  const descriptionProblem = description ? problemOf(notesDescriptionSchema, description) : null;
  const wanted = newPath.trim();
  const addProblem = !wanted
    ? null
    : !FILE_PATH.test(wanted) || wanted.split("/").some((part) => part === "." || part === "..")
      ? "A path like prices.md or people/sales.md: letters, digits, dots, dashes and underscores, ending in .md."
      : files.some((f) => f.path.toLowerCase() === wanted.toLowerCase())
        ? "A file with that name already exists."
        : files.length >= NOTES_FILES
          ? `A set has at most ${NOTES_FILES} files.`
          : null;
  const add = () => {
    if (!wanted || addProblem) return;
    edit([...files, { path: wanted, content: "" }]);
    setPath(wanted);
    setNewPath("");
  };
  const alwaysLength = file && file.path === always ? [...file.content].length : 0;
  const ready = !!name && !!title && !nameProblem && !titleProblem && !descriptionProblem && files.length > 0;

  const send = async (what: "check" | "save") => {
    if (!actions) return;
    setBusy(what);
    setError(null);
    try {
      if (what === "check") return setResult(await actions.check({ files, always }));
      const saved = await actions.save({ ...(editing ? { id: editing.id } : {}), name: name.trim(), title: title.trim(), ...(description.trim() ? { description: description.trim() } : {}), files, always, origin, ...(note.trim() ? { note: note.trim() } : {}) });
      if (saved.ok) onSaved?.(saved.id);
      else setResult(saved);
    } catch (e) {
      setError(failed(e));
    } finally {
      setBusy(null);
    }
  };

  const upload = async (picked: File | undefined) => {
    if (!picked || !actions) return;
    setError(null);
    if (picked.size > NOTES_UPLOAD_MB * 1024 * 1024) return setError(`The upload is larger than ${NOTES_UPLOAD_MB} MB.`);
    setBusy("upload");
    try {
      const answer = await actions.upload({ name: picked.name.slice(0, 200), data: await readBase64(picked) });
      if (!answer.ok) {
        setResult(answer);
        setDropped([]);
        return;
      }
      setFiles(order(answer.files));
      setAlways(null);
      setPath(order(answer.files)[0]?.path ?? "");
      setOrigin("upload");
      setDropped(answer.dropped);
      setResult(answer.check);
    } catch (e) {
      setError(failed(e));
    } finally {
      setBusy(null);
      if (picker.current) picker.current.value = "";
    }
  };

  return (
    <>
      <PageHead
        title={editing ? `Edit ${initial.title}` : "New notes"}
        sub={
          editing
            ? `Saving creates version ${editing.version + 1}. Version ${editing.version} stays, and agents that have it keep it.`
            : "Markdown files your agents can search: products and prices, who is who, house rules."
        }
      />

      <Card className="p-5" data-testid="notes-editor">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="min-w-0">
            <label className="block text-[13px] font-medium text-ink" htmlFor="notes-title">
              Title
            </label>
            <Input id="notes-title" className="mt-1.5" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={60} placeholder="Company handbook" autoComplete="off" data-testid="notes-title-input" />
            {titleProblem ? <p className="mt-1 text-[12.5px] text-block-fg">{titleProblem}</p> : null}
          </div>
          <div className="min-w-0">
            <label className="block text-[13px] font-medium text-ink" htmlFor="notes-name">
              Name on an agent
            </label>
            <Input id="notes-name" className="mt-1.5 font-mono" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} placeholder="company-handbook" autoComplete="off" disabled={!!editing} data-testid="notes-name-input" />
            <p className="mt-1 text-[12.5px] text-ink-2">{editing ? "A set’s name doesn’t change: it is its folder on every agent that has it." : "Its folder on an agent. Lowercase letters, digits and dashes."}</p>
            {nameProblem ? <p className="mt-1 text-[12.5px] text-block-fg">{nameProblem}</p> : null}
          </div>
        </div>
        <div className="mt-4">
          <label className="block text-[13px] font-medium text-ink" htmlFor="notes-description">
            What it is for <span className="font-normal text-ink-2">(optional)</span>
          </label>
          <Input id="notes-description" className="mt-1.5" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} placeholder="What we sell, what it costs, and who to ask" autoComplete="off" data-testid="notes-description-input" />
          {descriptionProblem ? <p className="mt-1 text-[12.5px] text-block-fg">{descriptionProblem}</p> : null}
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 text-[13px] text-ink-2">
            {files.length} {files.length === 1 ? "file" : "files"}, {sizeText(files.reduce((sum, f) => sum + new Blob([f.content]).size, 0))}
          </p>
          <div className="shrink-0">
            <input ref={picker} type="file" accept=".md,.markdown,.zip,application/zip,text/markdown" className="hidden" onChange={(e) => void upload(e.target.files?.[0])} data-testid="notes-upload-input" />
            <Button variant="outline" className="gap-1.5" onClick={() => picker.current?.click()} disabled={!!busy || !actions} data-testid="notes-upload">
              {busy === "upload" ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
              Upload a Markdown file or a zip
            </Button>
          </div>
        </div>
        {dropped.length ? (
          <p className="mt-2 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]" data-testid="notes-upload-dropped">
            Left out of the upload, as not part of the notes: <span className="font-mono text-[12px]">{dropped.join(", ")}</span>
          </p>
        ) : null}

        <div className="mt-3 grid gap-3 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
          <div className="min-w-0">
            <ul className="flex gap-1.5 overflow-x-auto md:block md:max-h-[26rem] md:space-y-1 md:overflow-y-auto" data-testid="notes-editor-files">
              {files.map((f) => (
                <li key={f.path} className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setPath(f.path)}
                    aria-current={f.path === file?.path}
                    className={cn(
                      "min-w-0 flex-1 rounded-lg border px-2.5 py-1.5 text-left font-mono text-[12px] whitespace-nowrap md:whitespace-normal md:[overflow-wrap:anywhere]",
                      f.path === file?.path ? "border-brand bg-brand-soft text-ink" : "border-transparent text-ink-2 hover:bg-bg-2",
                    )}
                  >
                    {f.path}
                    {f.path === always ? <span className="ml-1.5 font-sans text-[11px] text-ink-2">always loaded</span> : null}
                  </button>
                  {files.length > 1 ? (
                    <button
                      type="button"
                      aria-label={`Remove ${f.path}`}
                      className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-2 hover:bg-bg-2 hover:text-ink"
                      onClick={() => {
                        const next = files.filter((x) => x.path !== f.path);
                        edit(next);
                        if (path === f.path) setPath(order(next)[0]?.path ?? "");
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
            <div className="mt-3 border-t border-line pt-3">
              <div className="text-[12.5px] font-medium text-ink">Add a file</div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Input className="h-8 min-w-0 flex-1 basis-[9rem] font-mono text-[12.5px]" value={newPath} onChange={(e) => setNewPath(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())} placeholder="prices.md" aria-label="File path" data-testid="notes-add-path" />
                <Button size="sm" variant="outline" className="h-8 gap-1" onClick={add} disabled={!wanted || !!addProblem} data-testid="notes-add">
                  <Plus size={13} />
                  Add
                </Button>
              </div>
              {addProblem ? <p className="mt-1 text-[12.5px] text-block-fg">{addProblem}</p> : null}
            </div>
          </div>

          {file ? (
            <div className="min-w-0">
              <div className="mb-2 flex justify-end">
                <button type="button" className="text-[12.5px] text-brand-ink underline" onClick={() => setPreview(!preview)} data-testid="notes-editor-preview-toggle">
                  {preview ? "Back to editing" : "See it as it will be read"}
                </button>
              </div>
              {preview ? (
                <div className="h-[24rem] overflow-auto rounded-[10px] border border-line p-4" data-testid="notes-editor-preview">
                  <SkillMarkdown text={file.content} frontMatter={false} />
                </div>
              ) : (
                <textarea
                  key={file.path}
                  value={file.content}
                  onChange={(e) => edit(files.map((f) => (f.path === file.path ? { ...f, content: e.target.value } : f)))}
                  spellCheck={false}
                  aria-label={file.path}
                  className="block h-[24rem] w-full resize-y rounded-[10px] border border-line bg-bg-2 p-3 font-mono text-[12.5px] leading-[1.55] text-ink outline-none focus-visible:border-brand"
                  data-testid="notes-editor-text"
                />
              )}
              <label className="mt-2 flex items-start gap-2 text-[12.5px] text-ink-2">
                <input type="checkbox" className="mt-[3px]" checked={file.path === always} onChange={(e) => edit(files, e.target.checked ? file.path : null)} data-testid="notes-editor-always" />
                <span>
                  Always load this file. Not used yet: agents find this file with their memory search like the others. When it is used, the file will be in every conversation of an agent that has the set,
                  so keep it to the few lines that must never be missed. One file per set, at most {NOTES_ALWAYS_CHARS} characters.
                  {file.path === always ? (
                    <span className={cn("ml-1", alwaysLength > NOTES_ALWAYS_CHARS ? "font-semibold text-block-fg" : "text-ink")} data-testid="notes-always-count">
                      {alwaysLength} of {NOTES_ALWAYS_CHARS}.
                    </span>
                  ) : null}
                </span>
              </label>
            </div>
          ) : null}
        </div>

        {editing ? (
          <div className="mt-5">
            <label className="block text-[13px] font-medium text-ink" htmlFor="notes-note">
              What changed (optional)
            </label>
            <Input id="notes-note" className="mt-1.5 max-w-[34rem]" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="New prices for 2027" autoComplete="off" data-testid="notes-note-input" />
          </div>
        ) : null}

        <div className="mt-5 rounded-[10px] border border-line bg-bg-2 p-3.5 text-[13px] text-ink-2" data-testid="notes-storage-note">
          <p className="max-w-[78ch]">
            <span className="font-semibold text-ink">Where this is kept, and who can repeat it.</span> A saved set is stored in ControlClaw’s database, where ControlClaw can read it, and ControlClaw
            sends its files to the agents it is put on. Every one of those agents can repeat what is in it to whoever talks to that agent. So put nothing in it that should stay inside
            the organization. Leave out passwords, tokens and keys: ControlClaw refuses a file that looks like it holds one.
          </p>
          <p className="mt-2 max-w-[78ch]">
            Markdown files only. At most {NOTES_FILES} files, {NOTES_FILE_KB} KB each, {NOTES_TOTAL_MB} MB in all; an upload is at most {NOTES_UPLOAD_MB} MB.
          </p>
        </div>

        {result ? (
          result.ok ? (
            <p className="mt-4 flex items-start gap-2 text-[13px] text-allow-fg" data-testid="notes-check-ok">
              <Check size={15} className="mt-[2px] shrink-0" />
              <span>
                These are valid notes: {result.set.files.length} {result.set.files.length === 1 ? "file" : "files"}, {sizeText(result.set.bytes)}
                {result.set.always ? `, ${result.set.always} always loaded` : ""}. Hash{" "}
                <code className="font-mono text-[12px]" title={result.set.hash}>
                  {shortHash(result.set.hash)}
                </code>
                . Nothing is saved yet.
              </span>
            </p>
          ) : (
            <div className="mt-4" data-testid="notes-problems">
              <p className="text-[13px] font-semibold text-block-fg">{result.problems.length === 1 ? "One thing has to change. Nothing was saved." : `${result.problems.length} things have to change. Nothing was saved.`}</p>
              <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] text-ink [overflow-wrap:anywhere]">
                {result.problems.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            </div>
          )
        ) : null}
        {error ? (
          <p className="mt-4 text-[13px] text-block-fg" data-testid="notes-editor-error">
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button onClick={() => void send("save")} disabled={!!busy || !actions || !ready} data-testid="notes-save">
            {busy === "save" ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : null}
            {editing ? `Save version ${editing.version + 1}` : "Save notes"}
          </Button>
          <Button variant="outline" onClick={() => void send("check")} disabled={!!busy || !actions} data-testid="notes-check">
            {busy === "check" ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : null}
            Check
          </Button>
          {onCancel ? (
            <Button variant="ghost" onClick={onCancel} disabled={!!busy}>
              Cancel
            </Button>
          ) : null}
        </div>
      </Card>
    </>
  );
}
