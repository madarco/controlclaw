"use client";

import { NativeSelect } from "@/components/ui/native-select";
import { useState } from "react";
import { Check, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, selectClass } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { cn } from "@/lib/utils";
import { ORG_TEMPLATE_FILE_KB, ORG_TEMPLATE_FILES, ORG_TEMPLATE_TOTAL_KB, orgTemplateNameSchema, shortHash, type BundleVersion, type OrgTemplateCheck, type OrgTemplateFile, type OrgTemplateKind, type OrgTemplateSaved } from "../lib/org-templates.schema";

/**
 * Writing one of the organization's own templates (docs/features/agent-templates.md): a name, the
 * `template.yaml` and the files and scripts its steps use. Nothing is decided here: Check and Save
 * send the files to the server, which answers with the template's steps or with every problem.
 */

export type OrgTemplateEditorActions = {
  check: (files: OrgTemplateFile[], kind: OrgTemplateKind) => Promise<OrgTemplateCheck>;
  save: (input: { name: string; files: OrgTemplateFile[]; kind: OrgTemplateKind; pins?: Record<string, string> }) => Promise<OrgTemplateSaved>;
};

const FOLDERS = ["files", "scripts"] as const;
const FILE_NAME = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const order = (files: OrgTemplateFile[]) => [...files].sort((a, b) => (a.path === "template.yaml" ? -1 : b.path === "template.yaml" ? 1 : a.path.localeCompare(b.path)));

/** One version of a bundle, told from another: its title, who saved it and when, and the start of its hash. */
const versionWords = (version: BundleVersion) => `"${version.label}" (${version.savedBy ? `saved by ${version.savedBy}, ` : "saved "}${new Date(version.savedAt).toISOString().slice(0, 16).replace("T", " ")} UTC, version ${shortHash(version.hash)})`;

export function OrgTemplateEditor({
  initial,
  copyOf,
  repairOf,
  captured,
  kind = "template",
  actions,
  onSaved,
  onCancel,
}: {
  /** These files are a template with a Doctor repair's change in it: the template, the step and the agent it was repaired on. */
  repairOf?: { template: string; step: string; agent: string } | null;
  initial: { name: string; files: OrgTemplateFile[] };
  /** A template, or a bundle: a small one a template names in `uses`. The same files and the same checks. */
  kind?: OrgTemplateKind;
  /** The name of the template these files were copied from. */
  copyOf?: string | null;
  /** These files are a draft an agent sent (Save as template): the agent, and what the capture left out. */
  captured?: { agent: string; leftOut: string[]; agentSays: string[]; fromAgent: string[]; agentPlugins?: Array<{ id: string; package: string }>; agentSteps?: Array<{ step: string; what: string }>; agentSettings?: Array<{ path: string; value: string }>; fromSession?: { files: string[]; steps: Array<{ step: string; kind: string; holds: boolean | null }>; leftOut: string[] }; base: { name: string; scripts: string[] } | null } | null;
  actions?: OrgTemplateEditorActions;
  onSaved?: (id: string) => void;
  onCancel?: () => void;
}) {
  const [name, setName] = useState(initial.name);
  const [files, setFiles] = useState(() => order(initial.files));
  const [path, setPath] = useState("template.yaml");
  const [folder, setFolder] = useState<(typeof FOLDERS)[number]>("files");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState<"check" | "save" | null>(null);
  const [result, setResult] = useState<OrgTemplateCheck | null>(null);
  /** The bundle versions the last good Check showed (name to hash), until a file is edited. */
  const [pins, setPins] = useState<Record<string, string> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const file = files.find((f) => f.path === path) ?? files[0];
  const edit = (next: OrgTemplateFile[]) => {
    setFiles(order(next));
    // What the server said was about the files as they were.
    setResult(null);
    setPins(null);
    setError(null);
  };
  const nameProblem = orgTemplateNameSchema.safeParse(name).error?.issues[0]?.message ?? null;
  const newPath = `${folder}/${newName.trim()}`;
  const addProblem = !newName.trim() ? null : !FILE_NAME.test(newName.trim()) ? "Use letters, digits, dots, dashes and underscores." : files.some((f) => f.path === newPath) ? "A file with that name already exists." : files.length >= ORG_TEMPLATE_FILES ? `A template has at most ${ORG_TEMPLATE_FILES} files.` : null;
  const add = () => {
    if (!newName.trim() || addProblem) return;
    edit([...files, { path: newPath, executable: folder === "scripts", content: folder === "scripts" ? "#!/bin/bash\nset -euo pipefail\n" : "" }]);
    setPath(newPath);
    setNewName("");
  };

  const send = async (what: "check" | "save") => {
    if (!actions) return;
    setBusy(what);
    setError(null);
    try {
      if (what === "check") {
        const checked = await actions.check(files, kind);
        setPins(checked.ok && checked.pins?.length ? Object.fromEntries(checked.pins.map((pin) => [pin.name, pin.hash])) : null);
        return setResult(checked);
      }
      // The bundle versions the last Check showed, when no file was edited since: those are the ones
      // saved with it, also after a Save that failed for another reason (a name that is taken).
      const saved = await actions.save({ name: name.trim(), files, kind, ...(pins ? { pins } : {}) });
      if (saved.ok) onSaved?.(saved.id);
      else setResult(saved);
    } catch (e) {
      setError(e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <PageHead
        title={kind === "bundle" ? "New bundle" : "New template"}
        sub={
          kind === "bundle"
            ? copyOf
              ? `A copy of ${copyOf}. A saved bundle never changes. Save this with the same name in its template.yaml and it becomes the newer version.`
              : "A small template for one tool or integration. A template uses it by name in its template.yaml (uses: [bundles/<name>]). You can also apply it to a running agent, beside its template."
            : captured
            ? `A draft made from how ${captured.agent} is set up now. Read it, change what you want, then save it.`
            : repairOf
              ? `A copy of ${repairOf.template} with the change a Doctor repair made to the step ${repairOf.step} on ${repairOf.agent}. A coding agent wrote that change: read the files, check them, then save. Saving applies nothing to any agent.`
              : copyOf
              ? `A copy of ${copyOf}. A saved template never changes, so changes are saved as a new one.`
              : "Steps that set up an agent: its instructions, plugins, settings and scripts."
        }
      />

      {captured ? (
        <div className="mb-4 rounded-[14px] border border-line bg-surface p-5 text-[13px] text-ink-2" data-testid="org-template-captured">
          <p className="max-w-[78ch]">
            <span className="font-semibold text-ink">This is a draft, not a template yet.</span> Nothing is saved until you press Save template. An unsaved draft is deleted after 1 hour.
          </p>

          {captured.fromSession ? (
            <div className="mt-3 rounded-[10px] border border-ask bg-ask-soft p-3.5 text-ink" data-testid="org-template-from-session">
              {captured.fromSession.steps.length || captured.fromSession.files.length ? (
                <>
                  <p className="max-w-[78ch] font-semibold">From a capture session, not checked by ControlClaw. Read every one before you save.</p>
                  <p className="mt-1 max-w-[78ch] text-ink-2">
                    A coding agent wrote these steps and files while it read {captured.agent} with root access. It read files an agent wrote, and a page, an email or a document can mislead an
                    agent. A script here runs on every agent you apply the template to. ControlClaw checked only that this is a valid template with nothing that looks like a secret.
                  </p>
                </>
              ) : (
                <p className="max-w-[78ch] font-semibold" data-testid="org-template-session-nothing">A capture session read {captured.agent}, and nothing it wrote is in this draft.</p>
              )}
              {captured.fromSession.steps.length ? (
                <ul className="mt-2 space-y-1" data-testid="org-template-session-steps">
                  {captured.fromSession.steps.map((step) => (
                    <li key={step.step} className="[overflow-wrap:anywhere]">
                      <span className="font-mono text-[12px]">{step.step}</span>
                      <span className="text-ink-2">
                        {" "}
                        · {step.kind}
                        {step.holds === null ? "" : step.holds ? ` · the session says it held on ${captured.agent}` : ` · the session says it didn’t hold on ${captured.agent}`}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {captured.fromSession.files.length ? (
                <div className="mt-3 space-y-2" data-testid="org-template-session-files">
                  <p className="max-w-[78ch] text-ink-2">The session’s files in full, as they are in this draft now. Edit them in the list below.</p>
                  {captured.fromSession.files.map((path) => {
                    const file = files.find((f) => f.path === path);
                    return (
                      <details key={path} open className="min-w-0 rounded-[10px] border border-line bg-surface" data-testid="org-template-session-file">
                        <summary className="cursor-pointer px-3 py-2 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">
                          {path}
                          {file?.executable ? <span className="ml-1.5 font-sans text-[11px] text-ink-2">script</span> : null}
                          {file ? null : <span className="ml-1.5 font-sans text-[11px] text-ink-2">removed from the draft</span>}
                        </summary>
                        {/* Text, never markup: a coding agent wrote it. Wide lines scroll in this box. */}
                        {file ? <pre className="m-0 max-h-[24rem] overflow-auto border-t border-line p-3 font-mono text-[12px] leading-[1.55] text-ink">{file.content}</pre> : null}
                      </details>
                    );
                  })}
                </div>
              ) : null}
              {captured.fromSession.leftOut.length ? (
                <div className="mt-2">
                  <p className="text-ink-2">Not taken from the session:</p>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink-2 [overflow-wrap:anywhere]" data-testid="org-template-session-left-out">
                    {captured.fromSession.leftOut.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="mt-3 rounded-[10px] border border-ask bg-ask-soft p-3.5 text-ink" data-testid="org-template-from-agent">
            <p className="max-w-[78ch] font-semibold">From the agent, not checked by ControlClaw. Read these before you save.</p>
            {captured.fromAgent.length ? (
              <>
                <p className="mt-1 max-w-[78ch] text-ink-2">
                  The text of these files came from {captured.agent}. A page, an email or a document an agent reads can mislead it. Whatever is in these files becomes the instructions and
                  skills of every agent made from the template. ControlClaw checked them for secrets and nothing else.
                </p>
                <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[12px] [overflow-wrap:anywhere]">
                  {captured.fromAgent.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="mt-1 text-ink-2">No file of this draft came from the agent.</p>
            )}
            {captured.agentSettings?.length ? (
              <div className="mt-3" data-testid="org-template-agent-settings">
                <p className="max-w-[78ch] text-ink-2">These OpenClaw settings are in the draft with the value {captured.agent} reported. ControlClaw checked only that each value is valid for its setting.</p>
                <ul className="mt-1.5 space-y-0.5 font-mono text-[12px] [overflow-wrap:anywhere]">
                  {captured.agentSettings.map((setting, i) => (
                    <li key={i}>
                      {setting.path}: {setting.value}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {captured.agentSteps?.length ? (
              <div className="mt-3" data-testid="org-template-agent-steps">
                <p className="max-w-[78ch] text-ink-2">
                  These steps come from the scheduled jobs and MCP servers {captured.agent} reported. ControlClaw built each step and checked it for secrets and nothing else. Read each one in{" "}
                  <code className="font-mono text-[12px]">template.yaml</code>. The confirmation notice shows them in full wherever the saved template is used.
                </p>
                <ul className="mt-1.5 space-y-1 text-[12.5px] [overflow-wrap:anywhere]">
                  {captured.agentSteps.map((step) => (
                    <li key={step.step} data-testid="org-template-agent-step">
                      <code className="font-mono text-[12px]">{step.step}</code> · {step.what}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {captured.agentPlugins?.length ? (
              <div className="mt-3" data-testid="org-template-agent-plugins">
                <p className="max-w-[78ch] text-ink-2">
                  {captured.agent} reports these plugins as installed. None is in the draft: a plugin is a package that runs inside every agent made from the template, and ControlClaw doesn’t know
                  these. Add one by hand, as an <code className="font-mono text-[12px]">openclaw.plugin</code> step, only if you trust it.
                </p>
                <ul className="mt-1.5 space-y-0.5 font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {captured.agentPlugins.map((plugin, i) => (
                    <li key={i} data-testid="org-template-agent-plugin">
                      {plugin.id} from {plugin.package || "(the agent didn’t say)"}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          <p className="mt-3 max-w-[78ch]">
            <span className="font-semibold text-ink">From ControlClaw’s own data, not from the agent:</span> the steps of this draft, this agent’s own internet and security rules
            {captured.base ? `, and everything that comes from ${captured.base.name}: its to-do list, its line, settings and skill steps with their values, and its scripts` : ""}. What came from the agent
            is in the box above and nowhere else.
          </p>
          {captured.base?.scripts.length ? (
            <p className="mt-2 max-w-[78ch]" data-testid="org-template-base-scripts">
              Scripts, ControlClaw’s copy of {captured.base.name}: <span className="font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{captured.base.scripts.join(", ")}</span>
            </p>
          ) : null}
          <p className="mt-2 max-w-[78ch]">Never in a draft: the agent’s memory, its notes on its person and on local tools, and its identity file. Also left out: conversations, channel logins and keys.</p>

          {captured.leftOut.length ? (
            <div className="mt-3" data-testid="org-template-left-out">
              <h3 className="font-semibold text-ink">Left out by ControlClaw</h3>
              <ul className="mt-1.5 list-disc space-y-1 pl-5 [overflow-wrap:anywhere]">
                {captured.leftOut.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {captured.agentSays.length ? (
            <div className="mt-3" data-testid="org-template-agent-says">
              <h3 className="font-semibold text-ink">What the agent says it didn’t read (the agent’s words)</h3>
              <ul className="mt-1.5 space-y-1 rounded-lg border border-line bg-bg-2 p-3 font-mono text-[12px] leading-[1.5] text-ink [overflow-wrap:anywhere]">
                {captured.agentSays.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      <Card className="p-5" data-testid="org-template-editor">
        <label className="block text-[13px] font-medium text-ink" htmlFor="org-template-name">
          Name
        </label>
        <Input id="org-template-name" className="mt-1.5 max-w-[26rem]" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Sales agent" autoComplete="off" data-testid="org-template-name-input" />
        {nameProblem && name ? <p className="mt-1 text-[12.5px] text-block-fg">{nameProblem}</p> : null}

        <div className="mt-5 grid gap-3 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
          <div className="min-w-0">
            <ul className="flex gap-1.5 overflow-x-auto md:block md:space-y-1 md:overflow-visible" data-testid="org-template-editor-files">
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
                  </button>
                  {f.path === "template.yaml" ? null : (
                    <button
                      type="button"
                      aria-label={`Remove ${f.path}`}
                      className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-2 hover:bg-bg-2 hover:text-ink"
                      onClick={() => {
                        edit(files.filter((x) => x.path !== f.path));
                        if (path === f.path) setPath("template.yaml");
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
                <NativeSelect className={cn(selectClass, "h-8 w-auto text-[12.5px]")} value={folder} onChange={(e) => setFolder(e.target.value as (typeof FOLDERS)[number])} aria-label="Folder">
                  <option value="files">files/</option>
                  <option value="scripts">scripts/</option>
                </NativeSelect>
                <Input
                  className="h-8 min-w-0 flex-1 basis-[7rem] font-mono text-[12.5px]"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())}
                  placeholder={folder === "scripts" ? "install.sh" : "SOUL.md"}
                  aria-label="File name"
                  data-testid="org-template-add-name"
                />
                <Button size="sm" variant="outline" className="h-8 gap-1" onClick={add} disabled={!newName.trim() || !!addProblem} data-testid="org-template-add">
                  <Plus size={13} />
                  Add
                </Button>
              </div>
              {addProblem ? <p className="mt-1 text-[12.5px] text-block-fg">{addProblem}</p> : null}
              <p className="mt-1.5 text-[12.5px] text-ink-2">
                A step names its file as <code className="font-mono text-[12px]">files/…</code> or <code className="font-mono text-[12px]">scripts/…</code>. Scripts run on the agent.
              </p>
            </div>
          </div>

          {file ? (
            <div className="min-w-0">
              <textarea
                key={file.path}
                value={file.content}
                onChange={(e) => edit(files.map((f) => (f.path === file.path ? { ...f, content: e.target.value } : f)))}
                spellCheck={false}
                aria-label={file.path}
                className="block h-[26rem] w-full resize-y rounded-[10px] border border-line bg-bg-2 p-3 font-mono text-[12.5px] leading-[1.55] text-ink outline-none focus-visible:border-brand"
                data-testid="org-template-editor-text"
              />
              {file.path.startsWith("scripts/") ? (
                <label className="mt-2 flex items-center gap-2 text-[12.5px] text-ink-2">
                  <input type="checkbox" checked={file.executable} onChange={(e) => edit(files.map((f) => (f.path === file.path ? { ...f, executable: e.target.checked } : f)))} />
                  Can be run by its own first line (<code className="font-mono text-[12px]">#!/bin/bash</code>)
                </label>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="mt-5 rounded-[10px] border border-line bg-bg-2 p-3.5 text-[13px] text-ink-2" data-testid="org-template-storage-note">
          <p className="max-w-[78ch]">
            <span className="font-semibold text-ink">Where this is kept.</span> A saved template is stored in ControlClaw’s database, where ControlClaw can read it, and ControlClaw sends its files to
            the agents you choose it for. It isn’t kept on your firewall. So put no password, token or key in it. Name the secret a step needs, and add it under Secrets, where it stays on
            your firewall. ControlClaw refuses a file that looks like it contains a secret.
          </p>
          <p className="mt-2 max-w-[78ch]">
            Scripts in a template run commands on the agent, as the agent’s own user. Whoever applies the template sees them first. At most {ORG_TEMPLATE_FILES} files, {ORG_TEMPLATE_FILE_KB} KB
            each, {ORG_TEMPLATE_TOTAL_KB} KB in all.
          </p>
        </div>

        {result ? (
          result.ok ? (
            <p className="mt-4 flex items-start gap-2 text-[13px] text-allow-fg" data-testid="org-template-check-ok">
              <Check size={15} className="mt-[2px] shrink-0" />
              <span>
                This is a valid {kind === "bundle" ? "bundle" : "template"}: {result.summary.steps.length} {result.summary.steps.length === 1 ? "step" : "steps"}
                {result.summary.steps.some((s) => s.kind === "run") ? `, ${result.summary.steps.filter((s) => s.kind === "run").length} of them a script` : ""}. Version{" "}
                <code className="font-mono text-[12px]" title={result.hash}>
                  {shortHash(result.hash)}
                </code>
                .{result.versionOf ? ` Once saved, it becomes the newest version of the bundle ${versionWords(result.versionOf)}, which has the same name in its template.yaml.` : ""}
                {result.pins?.length ? (
                  <span className="mt-1 block text-ink-2" data-testid="org-template-check-pins">
                    If saved now, it uses {result.pins.length === 1 ? "this version of its bundle" : "these versions of its bundles"}: {result.pins.map((pin) => `${pin.name}: ${versionWords(pin)}`).join("; ")}. Edit a file or press
                    Check again to look up the newest versions again.
                  </span>
                ) : null}
              </span>
            </p>
          ) : (
            <div className="mt-4" data-testid="org-template-problems">
              <p className="text-[13px] font-semibold text-block-fg">{result.problems.length === 1 ? "One thing has to change. Nothing was saved." : `${result.problems.length} things have to change. Nothing was saved.`}</p>
              <ul className="mt-1.5 list-disc space-y-1 pl-5 text-[13px] text-ink [overflow-wrap:anywhere]">
                {result.problems.map((p, i) => (
                  <li key={i}>{p.replace(/^template: /, "")}</li>
                ))}
              </ul>
            </div>
          )
        ) : null}
        {error ? <p className="mt-4 text-[13px] text-block-fg">{error}</p> : null}

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button onClick={() => void send("save")} disabled={!!busy || !actions || !!nameProblem} data-testid="org-template-save">
            {busy === "save" ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : null}
            {kind === "bundle" ? "Save bundle" : "Save template"}
          </Button>
          <Button variant="outline" onClick={() => void send("check")} disabled={!!busy || !actions} data-testid="org-template-check">
            {busy === "check" ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : null}
            {kind === "bundle" ? "Check bundle" : "Check template"}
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
