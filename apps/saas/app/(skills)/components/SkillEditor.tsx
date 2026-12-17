"use client";

import { useRef, useState } from "react";
import { Check, Loader2, Plus, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { cn } from "@/lib/utils";
import { saveSkillInputSchema, SKILL_FILE_KB, SKILL_FILES, SKILL_TOTAL_MB, SKILL_UPLOAD_MB, shortHash, sizeText, splitFrontMatter, type SaveSkillInput, type SkillCheck, type SkillFileData, type SkillSaved, type SkillUploaded } from "../lib/org-skills.schema";
import { SkillMarkdown } from "./SkillMarkdown";
import { SkillSetup } from "./SkillSetup";

/**
 * Writing one of the organization's skills (docs/features/skills.md): a `SKILL.md` and the files
 * beside it, typed here or taken from an upload. Nothing is decided here: Check, Upload and Save
 * send the files to the server, which answers with the skill as it read it or with every problem.
 */

export type SkillEditorActions = {
  check: (files: SkillFileData[]) => Promise<SkillCheck>;
  upload: (input: { name: string; data: string }) => Promise<SkillUploaded>;
  save: (input: SaveSkillInput) => Promise<SkillSaved>;
};

const FILE_PATH = /^[A-Za-z0-9_][A-Za-z0-9._ -]*(\/[A-Za-z0-9_][A-Za-z0-9._ -]*)*$/;
const order = (files: SkillFileData[]) => [...files].sort((a, b) => (a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path.localeCompare(b.path)));
const bytesOf = (file: SkillFileData) => (file.encoding === "base64" ? Math.floor((file.content.length * 3) / 4) : new Blob([file.content]).size);
const failed = (e: unknown) => (e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");

/** A file the person picked, as base64, without ever being read as text. */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Couldn’t read the file. Try again."));
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.readAsDataURL(file);
  });
}

export function SkillEditor({
  initial,
  editing,
  copyOf,
  fromAgent,
  actions,
  onSaved,
  onCancel,
}: {
  /**
   * The files are a draft an agent sent of a skill it wrote (skill-capture.server.ts). Said above the
   * editor and on each of those files: they are the agent's, and nobody at ControlClaw checked them.
   */
  fromAgent?: { agent: string; leftOut: string[]; check?: SkillCheck | null } | null;
  initial: SkillFileData[];
  /** The skill a new version is being written for. Left out: a new skill. */
  editing?: { id: string; name: string; title: string; version: number } | null;
  /** The ControlClaw skill these files were copied from. */
  copyOf?: string | null;
  actions?: SkillEditorActions;
  onSaved?: (id: string) => void;
  onCancel?: () => void;
}) {
  const [files, setFiles] = useState(() => order(initial));
  const [path, setPath] = useState("SKILL.md");
  const [newPath, setNewPath] = useState("");
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState(false);
  const [origin, setOrigin] = useState<"editor" | "upload" | "copy">(copyOf ? "copy" : "editor");
  const [busy, setBusy] = useState<"check" | "save" | "upload" | null>(null);
  const [result, setResult] = useState<SkillCheck | null>(fromAgent?.check ?? null);
  // The files as the agent sent them: a file the person adds here is their own and is not marked.
  const [agentPaths] = useState(() => new Set(fromAgent ? initial.map((f) => f.path) : []));
  const [dropped, setDropped] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const file = files.find((f) => f.path === path) ?? files[0];
  const named = new Map(splitFrontMatter(files.find((f) => f.path === "SKILL.md")?.content ?? "").front).get("name") ?? "";
  const edit = (next: SkillFileData[]) => {
    setFiles(order(next));
    // What the server said was about the files as they were.
    setResult(null);
    setError(null);
  };
  const noteProblem = note.trim() ? (saveSkillInputSchema.shape.note.safeParse(note).error?.issues[0]?.message ?? null) : null;
  const wanted = newPath.trim();
  const addProblem = !wanted
    ? null
    : !FILE_PATH.test(wanted) || wanted.split("/").some((part) => part === "." || part === "..")
      ? "Use a path like scripts/run.sh or reference/prices.md. Only letters, digits, dots, dashes and underscores, and no name starting with a dot or dash."
      : files.some((f) => f.path.toLowerCase() === wanted.toLowerCase())
        ? "A file with that name already exists."
        : files.length >= SKILL_FILES
          ? `A skill has at most ${SKILL_FILES} files.`
          : null;
  const add = () => {
    if (!wanted || addProblem) return;
    const script = /\.(sh|py|js|ts|rb|pl)$/.test(wanted);
    edit([...files, { path: wanted, executable: false, encoding: "utf8", content: script && wanted.endsWith(".sh") ? "#!/bin/bash\nset -euo pipefail\n" : "" }]);
    setPath(wanted);
    setNewPath("");
  };

  const send = async (what: "check" | "save") => {
    if (!actions) return;
    setBusy(what);
    setError(null);
    try {
      if (what === "check") return setResult(await actions.check(files));
      const saved = await actions.save({ ...(editing ? { id: editing.id } : {}), files, origin, ...(note.trim() ? { note: note.trim() } : {}), ...(copyOf ? { copiedFrom: copyOf } : {}) });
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
    if (picked.size > SKILL_UPLOAD_MB * 1024 * 1024) return setError(`The upload is larger than ${SKILL_UPLOAD_MB} MB.`);
    setBusy("upload");
    try {
      const answer = await actions.upload({ name: picked.name.slice(0, 200), data: await readBase64(picked) });
      if (!answer.ok) {
        setResult(answer);
        setDropped([]);
        return;
      }
      setFiles(order(answer.files));
      setPath("SKILL.md");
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
        title={editing ? `Edit ${editing.title}` : "New skill"}
        sub={
          editing
            ? `Saving makes version ${editing.version + 1}. Version ${editing.version} is kept, and agents that have it keep it.`
            : copyOf
              ? `A copy of ControlClaw’s ${copyOf}. Give it its own name in SKILL.md, then change what you want.`
              : "Instructions an agent reads when a task matches, with the scripts and reference files it needs."
        }
      />

      {fromAgent ? (
        <div className="mb-4 rounded-[10px] border border-ask-line bg-ask-soft px-4 py-3 text-[13px] text-ink" data-testid="skill-editor-from-agent">
          <p className="font-semibold [overflow-wrap:anywhere]">From the agent {fromAgent.agent}, not checked by ControlClaw</p>
          <p className="mt-1 max-w-[78ch] text-ink-2">
            The agent wrote these files and sent them because you asked. They are a draft: nothing is added to your organization’s skills until you press Save. Read every file first, especially the ones that can be run: a skill tells every agent
            that gets it what to do. Files that looked like they contained a secret were left out, and none of their content was kept.
          </p>
          {fromAgent.leftOut.length ? (
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]" data-testid="skill-editor-left-out">
              {fromAgent.leftOut.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <Card className="p-5" data-testid="skill-editor">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 text-[13px] text-ink-2">
            Name on an agent:{" "}
            <code className="font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]" data-testid="skill-editor-name">
              {named || "not set"}
            </code>
            <span className="block text-[12.5px]">{editing ? "A skill’s name can’t change: it is the skill’s folder name on every agent that has it." : "Taken from the name: line at the top of SKILL.md. Lowercase letters, digits and dashes."}</span>
          </p>
          <div className="shrink-0">
            <input ref={picker} type="file" accept=".md,.markdown,.zip,application/zip,text/markdown" className="hidden" onChange={(e) => void upload(e.target.files?.[0])} data-testid="skill-upload-input" />
            <Button variant="outline" className="gap-1.5" onClick={() => picker.current?.click()} disabled={!!busy || !actions} data-testid="skill-upload">
              {busy === "upload" ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
              Upload a SKILL.md or a zip
            </Button>
          </div>
        </div>
        {dropped.length ? (
          <p className="mt-2 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]" data-testid="skill-upload-dropped">
            Left out of the upload, as not part of the skill: <span className="font-mono text-[12px]">{dropped.join(", ")}</span>
          </p>
        ) : null}

        <div className="mt-5 grid gap-3 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
          <div className="min-w-0">
            <ul className="flex gap-1.5 overflow-x-auto md:block md:space-y-1 md:overflow-visible" data-testid="skill-editor-files">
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
                    {agentPaths.has(f.path) ? (
                      <span className="mt-0.5 block font-sans text-[11px] font-normal text-ask-fg" data-testid="skill-editor-file-from-agent">
                        From the agent, not checked by ControlClaw
                      </span>
                    ) : null}
                  </button>
                  {f.path === "SKILL.md" ? null : (
                    <button
                      type="button"
                      aria-label={`Remove ${f.path}`}
                      className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-2 hover:bg-bg-2 hover:text-ink"
                      onClick={() => {
                        edit(files.filter((x) => x.path !== f.path));
                        if (path === f.path) setPath("SKILL.md");
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <div className="mt-3 border-t border-line pt-3">
              <div className="text-[12.5px] font-medium text-ink">Add a file</div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Input
                  className="h-8 min-w-0 flex-1 basis-[9rem] font-mono text-[12.5px]"
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
                  placeholder="scripts/run.sh"
                  aria-label="File path"
                  data-testid="skill-add-path"
                />
                <Button size="sm" variant="outline" className="h-8 gap-1" onClick={add} disabled={!wanted || !!addProblem} data-testid="skill-add">
                  <Plus size={13} />
                  Add
                </Button>
              </div>
              {addProblem ? <p className="mt-1 text-[12.5px] text-block-fg">{addProblem}</p> : null}
              <p className="mt-1.5 text-[12.5px] text-ink-2">
                Optional: <code className="font-mono text-[12px]">controlclaw.yaml</code> lists the ControlClaw settings the skill sets and what a person still has to do.
              </p>
            </div>
          </div>

          {file ? (
            <div className="min-w-0">
              {file.encoding === "base64" ? (
                <p className="rounded-[10px] border border-line bg-bg-2 p-3 text-[13px] text-ink-2" data-testid="skill-editor-binary">
                  <span className="font-mono text-[12px] text-ink">{file.path}</span> isn’t text ({sizeText(bytesOf(file))}), so you can’t edit it here. It’s kept unchanged. To change it, upload the skill again.
                </p>
              ) : (
                <>
                  {file.path === "SKILL.md" ? (
                    <div className="mb-2 flex justify-end">
                      <button type="button" className="text-[12.5px] text-brand-ink underline" onClick={() => setPreview(!preview)} data-testid="skill-editor-preview-toggle">
                        {preview ? "Back to editing" : "Preview as the agent reads it"}
                      </button>
                    </div>
                  ) : null}
                  {file.path === "SKILL.md" && preview ? (
                    <div className="h-[26rem] overflow-auto rounded-[10px] border border-line p-4" data-testid="skill-editor-preview">
                      <SkillMarkdown text={file.content} />
                    </div>
                  ) : (
                    <textarea
                      key={file.path}
                      value={file.content}
                      onChange={(e) => edit(files.map((f) => (f.path === file.path ? { ...f, content: e.target.value } : f)))}
                      spellCheck={false}
                      aria-label={file.path}
                      className="block h-[26rem] w-full resize-y rounded-[10px] border border-line bg-bg-2 p-3 font-mono text-[12.5px] leading-[1.55] text-ink outline-none focus-visible:border-brand"
                      data-testid="skill-editor-text"
                    />
                  )}
                  {file.path !== "SKILL.md" && file.path !== "controlclaw.yaml" ? (
                    <label className="mt-2 flex items-center gap-2 text-[12.5px] text-ink-2">
                      <input type="checkbox" checked={file.executable} onChange={(e) => edit(files.map((f) => (f.path === file.path ? { ...f, executable: e.target.checked } : f)))} data-testid="skill-editor-executable" />
                      The agent can run this file by its own first line (<code className="font-mono text-[12px]">#!/bin/bash</code>)
                    </label>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
        </div>

        {editing ? (
          <div className="mt-5">
            <label className="block text-[13px] font-medium text-ink" htmlFor="skill-note">
              What changed (optional)
            </label>
            <Input id="skill-note" className="mt-1.5 max-w-[34rem]" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder="Asks before paying" autoComplete="off" data-testid="skill-note-input" />
            {noteProblem ? <p className="mt-1 text-[12.5px] text-block-fg">{noteProblem}</p> : null}
          </div>
        ) : null}

        <div className="mt-5 rounded-[10px] border border-line bg-bg-2 p-3.5 text-[13px] text-ink-2" data-testid="skill-storage-note">
          <p className="max-w-[78ch]">
            <span className="font-semibold text-ink">Where this is kept.</span> A saved skill is stored in ControlClaw’s database, where ControlClaw can read it. ControlClaw sends its files to the
            agents it is installed on. It isn’t kept on your firewall. So put no password, token or key in it. Name the secret the skill needs, and add it under Secrets, where it stays on your
            firewall. ControlClaw refuses a file that looks like it contains a secret.
          </p>
          <p className="mt-2 max-w-[78ch]">
            An agent follows a skill’s instructions, and can run its files as the agent’s own user. At most {SKILL_FILES} files, {SKILL_FILE_KB} KB each, {SKILL_TOTAL_MB} MB in all; an upload is at
            most {SKILL_UPLOAD_MB} MB.
          </p>
        </div>

        {result ? (
          result.ok ? (
            <div className="mt-4" data-testid="skill-check-ok">
              <p className="flex items-start gap-2 text-[13px] text-allow-fg">
                <Check size={15} className="mt-[2px] shrink-0" />
                <span>
                  This is a valid skill named <span className="font-mono text-[12.5px]">{result.skill.name}</span>: {result.skill.files.length} {result.skill.files.length === 1 ? "file" : "files"},{" "}
                  {sizeText(result.skill.bytes)}
                  {result.skill.files.some((f) => f.is === "runnable") ? `, ${result.skill.files.filter((f) => f.is === "runnable").length} that can be run` : ""}. Hash{" "}
                  <code className="font-mono text-[12px]" title={result.skill.hash}>
                    {shortHash(result.skill.hash)}
                  </code>
                  . Nothing is saved yet.
                </span>
              </p>
              {result.skill.setup ? (
                <div className="mt-3 rounded-[10px] border border-line p-3.5">
                  <SkillSetup setup={result.skill.setup} />
                </div>
              ) : null}
            </div>
          ) : (
            <div className="mt-4" data-testid="skill-problems">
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
          <p className="mt-4 text-[13px] text-block-fg" data-testid="skill-editor-error">
            {error}
          </p>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button onClick={() => void send("save")} disabled={!!busy || !actions || !!noteProblem} data-testid="skill-save">
            {busy === "save" ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : null}
            {editing ? `Save version ${editing.version + 1}` : "Save skill"}
          </Button>
          <Button variant="outline" onClick={() => void send("check")} disabled={!!busy || !actions} data-testid="skill-check">
            {busy === "check" ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : null}
            Check skill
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
