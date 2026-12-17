"use client";

import { useMemo, useState } from "react";
import { Check, Download, Loader2 } from "lucide-react";
import type { DirectorySkillFile } from "@controlclaw/templates/skill-directory";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { cn } from "@/lib/utils";
import { diffLines } from "@/app/(templates)/lib/template-proposal.schema";
import { IMPORTED_WORDS, shortHash, sizeText, sourceUrl, sourceWords, type SkillFileData, type SkillSaved } from "../lib/org-skills.schema";
import { lookupImportInputSchema, parseImportReference, type ImportPreview, type LookupImportInput } from "../lib/skill-import.schema";
import { SkillFiles } from "./SkillFiles";

/**
 * Importing a skill from ClawHub or GitHub (docs/features/skills.md, "Importing"). Two steps: Look
 * it up shows everything that would be saved, and Save stores exactly that. Nothing is decided
 * here: the server fetches, checks and keeps the files; this page shows them.
 */

export type ImportActions = { lookup: (input: LookupImportInput) => Promise<ImportPreview>; save: (input: { previewId: string; hash: string }) => Promise<SkillSaved> };
type Shown = Extract<ImportPreview, { ok: true }>;
type Source = "clawhub" | "github";

const day = (iso: string | null) => (iso ? new Date(iso).toISOString().slice(0, 10) : null);
const label = "block text-[12.5px] font-medium text-ink";
const field = "mt-1 h-9 font-mono text-[13px]";

/** The files as the viewer lists them: the instructions, then what can be run, then the rest. */
function summaryOf(preview: Shown): DirectorySkillFile[] {
  const runnable = new Set(preview.runnable);
  const rank = (path: string) => (path === "SKILL.md" ? 0 : runnable.has(path) ? 1 : 2);
  return preview.files
    .map((f): DirectorySkillFile => ({ path: f.path, bytes: preview.sizes[f.path] ?? 0, binary: f.encoding === "base64", is: f.path === "SKILL.md" ? "instructions" : runnable.has(f.path) ? "runnable" : "file" }))
    .sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
}

const LINE = { same: "text-ink-2", del: "bg-block-soft text-block-fg", add: "bg-allow-soft text-allow-fg" } as const;
const MARK = { same: " ", del: "-", add: "+" } as const;

/** One file of the organization's version next to the imported one, line by line. */
function FileDiff({ path, before, after, binary }: { path: string; before: string | null; after: string | null; binary: boolean }) {
  const lines = useMemo(() => (binary || after === null ? [] : diffLines(before, after)), [before, after, binary]);
  const added = lines.filter((l) => l.kind === "add").length;
  const removed = lines.filter((l) => l.kind === "del").length;
  const what = after === null ? "removed: your version has it, the import doesn’t" : before === null ? "new file" : binary ? "changed (not text, not shown)" : `changed · ${added} added, ${removed} removed`;
  return (
    <details className="min-w-0 rounded-[10px] border border-line bg-surface" data-testid="skill-import-diff-file" data-change={after === null ? "removed" : before === null ? "added" : "changed"}>
      <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-3 gap-y-1 px-3.5 py-2.5">
        <span className="min-w-0 font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">{path}</span>
        <span className="text-[12px] text-ink-2">{what}</span>
      </summary>
      {lines.length ? (
        <div className="max-h-[28rem] overflow-auto border-t border-line py-2 font-mono text-[12px] leading-[1.6]">
          <div className="w-max min-w-full">
            {lines.map((line, i) => (
              <div key={i} className={cn("px-3.5 whitespace-pre", LINE[line.kind])}>
                <span className="mr-2 inline-block w-[1ch] select-none">{MARK[line.kind]}</span>
                {line.text}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </details>
  );
}

/** What saving would change in the skill the organization already has under this name. */
function ImportDiff({ existing, files, binaryChanged }: { existing: NonNullable<Shown["existing"]>; files: SkillFileData[]; /** Files that are not text and differ: their bytes are not on this page to compare. */ binaryChanged: string[] }) {
  const before = new Map(existing.files.map((f) => [f.path, f]));
  const after = new Map(files.map((f) => [f.path, f]));
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changed = paths.filter((path) => {
    const a = before.get(path);
    const b = after.get(path);
    return !a || !b || a.content !== b.content || a.encoding !== b.encoding || a.executable !== b.executable || binaryChanged.includes(path);
  });
  return (
    <div className="mt-5" data-testid="skill-import-diff">
      <h3 className="text-[13px] font-semibold text-ink">Compared with your version {existing.version}</h3>
      <p className="mt-0.5 max-w-[78ch] text-[13px] text-ink-2">
        Your organization already has a skill of this name. Saving adds a version to it. Version {existing.version} is kept, and agents that have it keep it until you update them.{" "}
        {changed.length ? `${changed.length} of ${paths.length} ${paths.length === 1 ? "file differs" : "files differ"}.` : "Every file is the same."}
      </p>
      <div className="mt-3 space-y-2">
        {changed.map((path) => {
          const a = before.get(path);
          const b = after.get(path);
          return <FileDiff key={path} path={path} before={a ? a.content : null} after={b ? b.content : null} binary={a?.encoding === "base64" || b?.encoding === "base64"} />;
        })}
      </div>
    </div>
  );
}

export function SkillImportPreview({ preview }: { preview: Shown }) {
  const source = preview.source;
  const summary = useMemo(() => summaryOf(preview), [preview]);
  const bytes = summary.reduce((sum, f) => sum + f.bytes, 0);
  return (
    <div data-testid="skill-import-preview">
      <h2 className="text-[15px] font-semibold text-ink [overflow-wrap:anywhere]">{preview.check.ok ? preview.check.skill.title : "What was fetched"}</h2>
      <dl className="mt-3 grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-[max-content_minmax(0,1fr)]" data-testid="skill-import-source">
        <dt className="text-ink-2">From</dt>
        <dd className="text-ink [overflow-wrap:anywhere]">
          {sourceWords(source)}{" "}
          <a href={sourceUrl(source)} target="_blank" rel="noreferrer noopener" className="underline underline-offset-[3px]">
            Open it there
          </a>
        </dd>
        <dt className="text-ink-2">{source.kind === "clawhub" ? "Version" : "Commit"}</dt>
        <dd className="font-mono text-[12.5px] text-ink [overflow-wrap:anywhere]">
          {source.kind === "clawhub" ? source.version : source.commit}
          <span className="font-sans text-[13px] text-ink-2">
            {source.kind === "clawhub" ? (day(source.publishedAt) ? `, published ${day(source.publishedAt)}` : "") : `${day(source.commitDate) ? `, ${day(source.commitDate)}` : ""}${source.ref !== source.commit ? `, where ${source.ref === "HEAD" ? "the default branch" : source.ref} was when you looked it up` : ""}`}
          </span>
        </dd>
        <dt className="text-ink-2">Licence</dt>
        <dd className="text-ink [overflow-wrap:anywhere]">{source.licence ?? "The source states none"}</dd>
        <dt className="text-ink-2">Size</dt>
        <dd className="text-ink">
          {summary.length} {summary.length === 1 ? "file" : "files"}, {sizeText(bytes)}
          {preview.hash ? (
            <>
              {" · hash "}
              <code className="font-mono text-[12px]" title={preview.hash}>
                {shortHash(preview.hash)}
              </code>
            </>
          ) : null}
        </dd>
      </dl>
      <p className="mt-3 max-w-[78ch] rounded-[10px] border border-line bg-surface-2 p-3 text-[13px] text-ink" data-testid="skill-import-not-yours">
        <span className="font-semibold">{IMPORTED_WORDS}.</span> You are copying someone else’s work into your organization. Read every file below, and check that its licence allows your use. ControlClaw fetched this once.
        It doesn’t update from the source afterwards. To get a newer version, import again.
      </p>

      {preview.clawhub ? (
        <div className="mt-4" data-testid="skill-import-clawhub">
          <h3 className="text-[13px] font-semibold text-ink">What ClawHub says about this release</h3>
          <p className="mt-0.5 text-[13px] text-ink [overflow-wrap:anywhere]">
            Scan: <span className="font-medium">{preview.clawhub.status ?? "no result"}</span>
            {day(preview.clawhub.checkedAt) ? `, checked ${day(preview.clawhub.checkedAt)}` : ""}
            {preview.clawhub.scanners.length ? ` · ${preview.clawhub.scanners.map((s) => `${s.name}: ${s.verdict}`).join(", ")}` : ""}
          </p>
          <p className="mt-0.5 max-w-[78ch] text-[12.5px] text-ink-2">This is ClawHub’s own check, not ControlClaw’s. A clean result isn’t a reason to skip reading the files.</p>
          <ul className="mt-2 space-y-1 font-mono text-[12px] text-ink" data-testid="skill-import-hashes">
            {preview.clawhub.files.map((f) => (
              <li key={f.path} className="flex flex-wrap items-baseline gap-x-2 [overflow-wrap:anywhere]">
                <Check size={12} className="shrink-0 translate-y-[2px] text-allow-fg" />
                <span>{f.path}</span>
                <span className="text-ink-2" title={f.sha256}>
                  sha256 {f.sha256.slice(0, 16)}…
                </span>
                <span className="font-sans text-[12px] text-ink-2">the download matches</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {preview.warnings.length ? (
        <ul className="mt-4 space-y-1.5 rounded-[10px] border border-ask bg-ask-soft p-3 text-[13px] text-ink" data-testid="skill-import-warnings">
          {preview.warnings.map((w, i) => (
            <li key={i} className="[overflow-wrap:anywhere]">
              {w}
            </li>
          ))}
        </ul>
      ) : null}

      {preview.runnable.length ? (
        <div className="mt-4 max-w-[78ch] rounded-[10px] border border-ask bg-ask-soft p-3 text-[13px] text-ink" data-testid="skill-import-runnable">
          <span className="font-semibold">
            {preview.runnable.length === 1 ? "One file can be run" : `${preview.runnable.length} files can be run`} by an agent that has this skill.
          </span>{" "}
          They are listed first below. Read each one: <span className="font-mono text-[12px] [overflow-wrap:anywhere]">{preview.runnable.join(", ")}</span>
        </div>
      ) : (
        <p className="mt-4 text-[13px] text-ink-2" data-testid="skill-import-runnable">
          No file of this skill can be run: it is instructions and reference files.
        </p>
      )}

      {preview.leftOut.length ? (
        <div className="mt-4" data-testid="skill-import-left-out">
          <h3 className="text-[13px] font-semibold text-ink">Left out</h3>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[13px] text-ink-2 [overflow-wrap:anywhere]">
            {preview.leftOut.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <h3 className="mt-5 text-[13px] font-semibold text-ink">Every file, as it would be saved</h3>
      <SkillFiles files={preview.files} summary={summary} className="mt-2" />

      {preview.existing && preview.existing.hash !== preview.hash ? <ImportDiff existing={preview.existing} files={preview.files} binaryChanged={preview.binaryChanged} /> : null}

      {!preview.check.ok ? (
        <div className="mt-5" data-testid="skill-import-problems">
          <p className="text-[13px] font-semibold text-block-fg">{preview.check.problems.length === 1 ? "This skill can’t be saved as it is:" : `This skill can’t be saved as it is. ${preview.check.problems.length} problems:`}</p>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] text-ink [overflow-wrap:anywhere]">
            {preview.check.problems.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
          <p className="mt-2 max-w-[78ch] text-[13px] text-ink-2">An import saves the files exactly as they were fetched. To change them, download the skill, edit it, and use Upload on a new skill.</p>
        </div>
      ) : null}
    </div>
  );
}

export function SkillImport({ actions, initial, onSaved, onCancel }: { actions?: ImportActions; /** Demo pages: a preview to start with. */ initial?: ImportPreview | null; onSaved?: (id: string) => void; onCancel?: () => void }) {
  const [source, setSource] = useState<Source>(initial?.ok && initial.source.kind === "github" ? "github" : "clawhub");
  const [paste, setPaste] = useState("");
  const [hub, setHub] = useState({ owner: "", slug: "", version: "" });
  const [git, setGit] = useState({ owner: "", repo: "", ref: "", path: "" });
  const [busy, setBusy] = useState<"lookup" | "save" | null>(null);
  const [result, setResult] = useState<ImportPreview | null>(initial ?? null);
  const [saveProblems, setSaveProblems] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const input: LookupImportInput = source === "clawhub" ? { source, owner: hub.owner.trim(), slug: hub.slug.trim(), ...(hub.version.trim() ? { version: hub.version.trim() } : {}) } : { source, owner: git.owner.trim(), repo: git.repo.trim(), ...(git.ref.trim() ? { ref: git.ref.trim() } : {}), path: git.path.trim().replace(/^\/+|\/+$/g, "") };
  const valid = lookupImportInputSchema.safeParse(input).success;
  const typed = source === "clawhub" ? hub.owner || hub.slug : git.owner || git.repo;

  const pasted = (text: string) => {
    setPaste(text);
    const read = parseImportReference(text);
    if (!read) return;
    setSource(read.source);
    if (read.source === "clawhub") setHub({ owner: read.owner, slug: read.slug, version: read.version ?? "" });
    else setGit({ owner: read.owner, repo: read.repo, ref: read.ref ?? "", path: read.path ?? "" });
  };
  const run = async (what: "lookup" | "save") => {
    if (!actions) return;
    setBusy(what);
    setError(null);
    setSaveProblems([]);
    try {
      if (what === "lookup") return setResult(await actions.lookup(input));
      if (!result?.ok || !result.id || !result.hash) return;
      const saved = await actions.save({ previewId: result.id, hash: result.hash });
      if (saved.ok) onSaved?.(saved.id);
      else setSaveProblems(saved.problems);
    } catch (e) {
      setError(e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");
    } finally {
      setBusy(null);
    }
  };
  const preview = result?.ok ? result : null;

  return (
    <>
      <PageHead title="Import a skill" sub="Copies one exact version of a skill from ClawHub, or one commit of a public GitHub repository, into your organization’s skills. You can read every file before anything is saved." />
      <Card className="p-5" data-testid="skill-import">
        <div className="max-w-[46rem]">
          <label className={label} htmlFor="skill-import-paste">
            Paste the skill’s link or reference
          </label>
          <Input id="skill-import-paste" className={field} value={paste} onChange={(e) => pasted(e.target.value)} placeholder="steipete/github  or  https://github.com/owner/repo/tree/main/skills/name" autoComplete="off" spellCheck={false} data-testid="skill-import-paste" />
          <p className="mt-1 text-[12.5px] text-ink-2">ControlClaw only splits the address into the fields below. It fetches from clawhub.ai and github.com and nowhere else.</p>

          <div role="tablist" className="mt-4 flex gap-1.5" data-testid="skill-import-source-tabs">
            {(["clawhub", "github"] as const).map((kind) => (
              <button key={kind} type="button" role="tab" aria-selected={source === kind} onClick={() => setSource(kind)} className={cn("rounded-[8px] border px-3 py-1.5 text-[13px]", source === kind ? "border-ink bg-ink text-surface" : "border-line text-ink-2 hover:text-ink")} data-testid={`skill-import-source-${kind}`}>
                {kind === "clawhub" ? "ClawHub" : "GitHub"}
              </button>
            ))}
          </div>

          {source === "clawhub" ? (
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <label className={label}>
                Publisher
                <Input className={field} value={hub.owner} onChange={(e) => setHub({ ...hub, owner: e.target.value })} placeholder="steipete" autoComplete="off" spellCheck={false} data-testid="skill-import-owner" />
              </label>
              <label className={label}>
                Skill
                <Input className={field} value={hub.slug} onChange={(e) => setHub({ ...hub, slug: e.target.value })} placeholder="github" autoComplete="off" spellCheck={false} data-testid="skill-import-slug" />
              </label>
              <label className={label}>
                Version <span className="font-normal text-ink-2">(leave empty for the latest)</span>
                <Input className={field} value={hub.version} onChange={(e) => setHub({ ...hub, version: e.target.value })} placeholder="1.0.0" autoComplete="off" spellCheck={false} data-testid="skill-import-version" />
              </label>
            </div>
          ) : (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className={label}>
                Owner
                <Input className={field} value={git.owner} onChange={(e) => setGit({ ...git, owner: e.target.value })} placeholder="owner" autoComplete="off" spellCheck={false} data-testid="skill-import-owner" />
              </label>
              <label className={label}>
                Repository <span className="font-normal text-ink-2">(public)</span>
                <Input className={field} value={git.repo} onChange={(e) => setGit({ ...git, repo: e.target.value })} placeholder="repo" autoComplete="off" spellCheck={false} data-testid="skill-import-repo" />
              </label>
              <label className={label}>
                Branch, tag or commit <span className="font-normal text-ink-2">(leave empty for the default branch)</span>
                <Input className={field} value={git.ref} onChange={(e) => setGit({ ...git, ref: e.target.value })} placeholder="main" autoComplete="off" spellCheck={false} data-testid="skill-import-ref" />
              </label>
              <label className={label}>
                Skill folder <span className="font-normal text-ink-2">(leave empty for the top folder)</span>
                <Input className={field} value={git.path} onChange={(e) => setGit({ ...git, path: e.target.value })} placeholder="skills/name" autoComplete="off" spellCheck={false} data-testid="skill-import-path" />
              </label>
            </div>
          )}
          {typed && !valid ? (
            <p className="mt-2 text-[12.5px] text-block-fg" data-testid="skill-import-invalid">
              {source === "clawhub" ? "Give the publisher and the skill as ClawHub names them: letters, digits, dots, dashes and underscores." : "Give the owner and the repository as GitHub names them, and a folder without . or .. in it."}
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button variant={preview?.id ? "outline" : "brand"} onClick={() => void run("lookup")} disabled={!valid || busy !== null || !actions} data-testid="skill-import-lookup">
              {busy === "lookup" ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
              {preview ? "Look it up again" : "Look it up"}
            </Button>
            {onCancel ? (
              <Button variant="ghost" onClick={onCancel} disabled={busy !== null}>
                Cancel
              </Button>
            ) : null}
            <span className="text-[12.5px] text-ink-2">Looking it up saves nothing.</span>
          </div>
        </div>

        {result && !result.ok ? (
          <div className="mt-5 border-t border-line pt-5" data-testid="skill-import-failed">
            <p className="text-[13px] font-semibold text-block-fg">Nothing was imported.</p>
            <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] text-ink [overflow-wrap:anywhere]">
              {result.problems.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {preview ? (
          <div className="mt-5 border-t border-line pt-5">
            <SkillImportPreview preview={preview} />
            <div className="mt-5 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-4">
              <Button variant="brand" onClick={() => void run("save")} disabled={!preview.id || busy !== null || !actions} data-testid="skill-import-save">
                {busy === "save" ? <Loader2 size={14} className="animate-spin" /> : null}
                {preview.existing ? `Save as version ${preview.existing.version + 1}` : "Save to your skills"}
              </Button>
              <span className="max-w-[60ch] text-[12.5px] text-ink-2" data-testid="skill-import-save-note">
                {preview.id
                  ? `Saves exactly the files shown here, without fetching again. Nothing is installed on an agent: that is a separate step on the skill’s page.${preview.expiresAt ? ` This preview is kept until ${new Date(preview.expiresAt).toISOString().slice(11, 16)} UTC.` : ""}`
                  : preview.check.ok
                    ? "There is nothing to save."
                    : "It can’t be saved until the problems above are fixed at the source."}
              </span>
            </div>
            {saveProblems.length ? (
              <ul className="mt-3 list-disc space-y-1 pl-5 text-[13px] text-block-fg [overflow-wrap:anywhere]" data-testid="skill-import-save-problems">
                {saveProblems.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <p className="mt-4 text-[13px] text-block-fg" data-testid="skill-import-error">
            {error}
          </p>
        ) : null}
      </Card>
    </>
  );
}
