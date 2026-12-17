"use client";

import { useEffect, useState } from "react";
import { TerminalSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import { shortHash, type OrgTemplateFile } from "../lib/org-templates.schema";
import { runsSentence, workspaceSkills, type OrgTemplateRuns } from "../lib/system-templates";

/**
 * What a person is told before one of the organization's own templates is used on an agent
 * (docs/features/agent-templates.md): whose template it is, and everything in it that runs code on
 * the agent or writes a file there. Scripts (every file under `scripts/`, named by a step or not),
 * packages it installs, skills it installs (every file of each, readable in full), and each file a step writes with where it goes. The person's Confirm is the
 * gate, so nothing that runs is left out and the summary line never says less than the list.
 * Presentational; `load` fetches the files once.
 */

export type OrgTemplateFilesLoader = () => Promise<{ hash: string; files: OrgTemplateFile[] }>;
type Loaded = { state: "loading" } | { state: "error" } | { state: "changed" } | { state: "ready"; files: OrgTemplateFile[] };

function FileText({ label, path, loaded }: { label: string; path: string; loaded: Loaded }) {
  const file = loaded.state === "ready" ? loaded.files.find((f) => f.path === path) : null;
  return (
    <details className="group min-w-0 rounded-lg border border-line bg-surface" data-testid="org-template-script">
      <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2 text-[12.5px] text-ink">
        <span className="font-medium">{label}</span>
        <code className="min-w-0 font-mono text-[12px] text-ink-2 [overflow-wrap:anywhere]">{path}</code>
      </summary>
      {file ? (
        <pre className="max-h-72 overflow-auto border-t border-line px-3 py-2 font-mono text-[12px] leading-[1.5] text-ink" data-testid="org-template-script-text">
          {file.content}
        </pre>
      ) : (
        <p className="border-t border-line px-3 py-2 text-[12.5px] text-ink-2">
          {loaded.state === "loading" ? "Loading the file…" : loaded.state === "changed" ? "This template changed since the preview. Preview it again." : "Couldn’t load the file. Open it on the template’s page."}
        </p>
      )}
    </details>
  );
}

/** What a file of a carried skill is. Every one is installed on the agent. */
const SKILL_FILE = { instructions: "Instructions", runnable: "Can be run", file: "File" } as const;

export function OrgTemplateNotice({
  runs,
  load,
  secrets,
  before = "you confirm",
  className,
}: {
  runs: OrgTemplateRuns;
  load?: OrgTemplateFilesLoader;
  /**
   * Where an agent is about to be created from the template: asks which of the secrets its MCP
   * servers are given the organization does not have. Creating goes on all the same; the person is
   * told here, by name, and the agent's to-do list names the secret too.
   */
  secrets?: () => Promise<{ missing: string[] } | { unchecked: true } | { noFirewall: true } | null>;
  /** What the person is about to do: "you confirm", "you create the agent". */
  before?: string;
  className?: string;
}) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const hash = runs.hash;
  const wanted = runs.scripts.length + runs.otherScripts.length + runs.skills.length + runs.writes.filter((w) => w.from).length > 0;
  useEffect(() => {
    if (!wanted || !load) return;
    let cancelled = false;
    load().then(
      (got) => !cancelled && setLoaded(got.hash === hash ? { state: "ready", files: got.files } : { state: "changed" }),
      () => !cancelled && setLoaded({ state: "error" }),
    );
    return () => {
      cancelled = true;
    };
    // `load` is an inline function at the callers; the hash says when to load again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hash, wanted]);
  const [lacking, setLacking] = useState<{ missing: string[] } | { unchecked: true } | { noFirewall: true } | null>(null);
  const refers = (runs.mcpServers ?? []).some((m) => m.needs.length > 0);
  useEffect(() => {
    if (!secrets || !refers) return;
    let cancelled = false;
    secrets().then(
      (got) => !cancelled && setLacking(got),
      () => !cancelled && setLacking({ unchecked: true }),
    );
    return () => {
      cancelled = true;
    };
    // `secrets` is an inline function at the callers; the hash says when to ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hash, refers]);
  const shown: Loaded = load ? loaded : { state: "error" };
  const mcpServers = runs.mcpServers ?? [];
  const schedules = runs.schedules ?? [];
  const anything = runs.scripts.length + runs.otherScripts.length + runs.installs.length + runs.skills.length + runs.writes.length + runs.settings.length + mcpServers.length + schedules.length > 0;
  const head = "text-[12px] font-semibold tracking-[0.02em] text-ink-2 uppercase";

  return (
    <div className={cn("max-w-full min-w-0 overflow-hidden rounded-[10px] border border-line bg-bg-2 p-3.5", className)} data-testid="org-template-notice">
      <p className="flex items-start gap-2 text-[13px] text-ink">
        <TerminalSquare size={15} className="mt-[2px] shrink-0 text-ink-2" aria-hidden />
        <span className="min-w-0">
          <span className="font-semibold">One of your organization’s templates.</span> <span data-testid="org-template-runs-sentence">{runsSentence(runs)}</span>
          {anything ? ` Read what follows before ${before}.` : ""}
        </span>
      </p>

      {lacking && "missing" in lacking && lacking.missing.length ? (
        <p className="mt-3 rounded-lg border border-ask bg-ask-soft px-3 py-2 text-[12.5px] text-ink" data-testid="org-template-missing-secrets">
          <span className="font-semibold">
            You have no secret called {lacking.missing.join(", ")}.
          </span>{" "}
          The agent is still created. The MCP server that uses {lacking.missing.length === 1 ? "it" : "them"} starts once you add {lacking.missing.length === 1 ? "it" : "them"} under Secrets. The
          agent’s to-do list will say so.
        </p>
      ) : lacking && "noFirewall" in lacking ? (
        <p className="mt-3 text-[12.5px] text-ink-2" data-testid="org-template-secrets-no-firewall">
          Your organization has no firewall yet: it is created with your first agent. The secrets this template uses are checked once the firewall exists, so add them under Secrets then. Until a secret exists, the MCP
          server that uses it doesn’t start, and the agent’s to-do list names it.
        </p>
      ) : lacking && "unchecked" in lacking ? (
        <p className="mt-3 text-[12.5px] text-ink-2" data-testid="org-template-secrets-unchecked">
          Your firewall didn’t report your secrets, so ControlClaw couldn’t check the ones this template uses. An MCP server whose secret is missing doesn’t start, and the agent’s to-do list names it.
        </p>
      ) : null}

      {runs.scripts.length || runs.otherScripts.length ? (
        <div className="mt-3" data-testid="org-template-scripts">
          <h4 className={head}>Scripts</h4>
          <ul className="mt-1.5 space-y-3">
            {runs.scripts.map((s) => (
              <li key={s.step} data-testid="org-template-run-step">
                <div className="text-[12.5px] font-medium text-ink [overflow-wrap:anywhere]">{s.title}</div>
                <div className="mt-1.5 space-y-1.5">
                  <FileText label="Runs" path={s.apply} loaded={shown} />
                  {s.verify === s.apply ? null : <FileText label="Checks with" path={s.verify} loaded={shown} />}
                </div>
              </li>
            ))}
            {runs.otherScripts.length ? (
              <li data-testid="org-template-other-scripts">
                <div className="text-[12.5px] font-medium text-ink">Other files under scripts/, which a script can use</div>
                <div className="mt-1.5 space-y-1.5">
                  {runs.otherScripts.map((path) => (
                    <FileText key={path} label="File" path={path} loaded={shown} />
                  ))}
                </div>
              </li>
            ) : null}
          </ul>
        </div>
      ) : null}

      {runs.installs.length ? (
        <div className="mt-3" data-testid="org-template-installs">
          <h4 className={head}>Packages it installs into OpenClaw</h4>
          <ul className="mt-1.5 space-y-1 text-[12.5px] text-ink">
            {runs.installs.map((p) => (
              <li key={p.step} className="[overflow-wrap:anywhere]">
                <code className="font-mono text-[12px]">{p.package}</code> <span className="text-ink-2">· {p.title}. Its code runs inside OpenClaw.</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {runs.settings.length ? (
        <div className="mt-3" data-testid="org-template-settings">
          <h4 className={head}>OpenClaw settings it changes</h4>
          <ul className="mt-1.5 space-y-1.5">
            {runs.settings.map((s, i) => (
              <li key={`${s.step}-${i}`} data-testid="org-template-setting" data-runs-code={s.runsCode}>
                <details className="group min-w-0 rounded-lg border border-line bg-surface" open={s.runsCode}>
                  <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2 text-[12.5px] text-ink">
                    <code className="min-w-0 font-mono text-[12px] font-medium [overflow-wrap:anywhere]">{s.path}</code>
                    {s.runsCode ? <span className="font-medium text-ask-fg">can run a command or change where the agent sends its requests</span> : null}
                  </summary>
                  <pre className="max-h-56 overflow-auto border-t border-line px-3 py-2 font-mono text-[12px] leading-[1.5] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]" data-testid="org-template-setting-value">
                    {s.value}
                  </pre>
                </details>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {mcpServers.length ? (
        <div className="mt-3" data-testid="org-template-mcp">
          <h4 className={head}>MCP servers it adds</h4>
          <ul className="mt-1.5 space-y-1.5">
            {mcpServers.map((m) => (
              <li key={m.step} className="min-w-0 rounded-lg border border-line bg-surface" data-testid="org-template-mcp-server" data-runs-command={!!m.runs}>
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2 text-[12.5px] text-ink">
                  <code className="min-w-0 font-mono text-[12px] font-medium [overflow-wrap:anywhere]">{m.name}</code>
                  {m.managed ? (
                    <span className="text-ink-2">your organization’s server of that name, from Integrations: the firewall provides it and handles sign-in</span>
                  ) : m.runs ? (
                    <span className="font-medium text-ask-fg">runs a command on the agent, as the agent’s own user, whenever the agent uses its tools</span>
                  ) : (
                    <span className="text-ink-2">the agent sends requests to this address and gets tools from it</span>
                  )}
                  {m.enabled ? null : <span className="text-ink-2">· added switched off</span>}
                </div>
                {m.managed ? null : (
                  <pre className="max-h-56 overflow-auto border-t border-line px-3 py-2 font-mono text-[12px] leading-[1.5] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]" data-testid="org-template-mcp-value">
                    {m.runs ?? `${m.url}${m.transport ? `  (${m.transport})` : ""}`}
                  </pre>
                )}
                {m.values.length || m.tools || m.needs.length ? (
                  <dl className="space-y-0.5 border-t border-line px-3 py-2 text-[12px] text-ink">
                    {m.values.map((v) => (
                      <div key={v.name} className="flex flex-wrap gap-x-2">
                        <dt className="text-ink-2">{m.runs ? "Environment" : "Header"}</dt>
                        <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">
                          {v.name}
                          {m.runs ? "=" : ": "}
                          {v.value}
                        </dd>
                      </div>
                    ))}
                    {m.tools ? (
                      <div className="flex flex-wrap gap-x-2">
                        <dt className="text-ink-2">Tools</dt>
                        <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">{m.tools}</dd>
                      </div>
                    ) : null}
                    {m.needs.length ? (
                      <div className="flex flex-wrap gap-x-2">
                        <dt className="text-ink-2">Needs</dt>
                        <dd className="min-w-0 [overflow-wrap:anywhere]">{m.needs.map((need) => need.replace(/^secret:/, "the secret ")).join(", ")}, added under Secrets. The template holds no value for {m.needs.length === 1 ? "it" : "them"}.</dd>
                      </div>
                    ) : null}
                  </dl>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {schedules.length ? (
        <div className="mt-3" data-testid="org-template-schedules">
          <h4 className={head}>Jobs it schedules</h4>
          <p className="mt-1 text-[12.5px] text-ink-2">The agent runs these at the set times without anyone asking. If the agent already has a job with the same name, that job is kept as it is.</p>
          <ul className="mt-1.5 space-y-1.5">
            {schedules.map((j) => (
              <li key={j.step} className="min-w-0 rounded-lg border border-line bg-surface" data-testid="org-template-schedule">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2 text-[12.5px] text-ink">
                  <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{j.name}</span>
                  <span className="text-ink-2">
                    {j.when}
                    {j.timeZone ? `, ${j.timeZone} time` : j.agentZone ? ", in the agent’s time zone" : ""}
                    {j.deliver === "announce" ? ". The answer is posted in the agent’s conversation with its person" : ". The answer isn’t sent anywhere"}
                    {j.enabled ? "" : ". Added paused"}
                  </span>
                </div>
                <pre className="max-h-56 overflow-auto border-t border-line px-3 py-2 font-mono text-[12px] leading-[1.5] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]" data-testid="org-template-schedule-message">
                  {j.message}
                </pre>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {runs.skills.length ? (
        <div className="mt-3" data-testid="org-template-skills">
          <h4 className={head}>Skills it installs</h4>
          <ul className="mt-1.5 space-y-3">
            {runs.skills.map((k) => (
              <li key={k.step} data-testid="org-template-skill-step">
                <div className="text-[12.5px] font-medium text-ink [overflow-wrap:anywhere]">
                  <code className="font-mono text-[12px]">{k.name}</code> <span className="font-normal text-ink-2">· {k.title}. The agent follows these instructions when a task matches. They can tell it to run or read any file listed here.</span>
                </div>
                <div className="mt-1.5 space-y-1.5">
                  {k.files.map((f) => (
                    <FileText key={f.path} label={SKILL_FILE[f.is]} path={f.path} loaded={shown} />
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {workspaceSkills(runs).length ? (
        <div className="mt-3" data-testid="org-template-workspace-skills">
          <h4 className={head}>Skills it writes into the agent’s workspace</h4>
          <ul className="mt-1.5 space-y-3">
            {workspaceSkills(runs).map((k) => (
              <li key={k.name} data-testid="org-template-workspace-skill">
                <div className="text-[12.5px] font-medium text-ink [overflow-wrap:anywhere]">
                  <code className="font-mono text-[12px]">{k.name}</code>{" "}
                  <span className="font-normal text-ink-2">· The agent follows these instructions when a task matches. They can tell it to run or read any file listed here. The files are also listed below.</span>
                </div>
                <ul className="mt-1 space-y-0.5 font-mono text-[12px] text-ink [overflow-wrap:anywhere]">
                  {k.writes.map((w) => (
                    <li key={w.step}>{w.path}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {runs.writes.length ? (
        <div className="mt-3" data-testid="org-template-writes">
          <h4 className={head}>Files it writes in the agent’s workspace</h4>
          <ul className="mt-1.5 space-y-1.5">
            {runs.writes.map((w) =>
              w.from ? (
                <li key={w.step}>
                  <FileText label={w.path} path={w.from} loaded={shown} />
                </li>
              ) : (
                <li key={w.step} data-testid="org-template-line-step">
                  <details className="group min-w-0 rounded-lg border border-line bg-surface">
                    <summary className="flex cursor-pointer flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2 text-[12.5px] text-ink">
                      <span className="font-medium [overflow-wrap:anywhere]">{w.path}</span>
                      <span className="text-ink-2">one line</span>
                    </summary>
                    <div className="space-y-1.5 border-t border-line px-3 py-2 text-[12.5px] text-ink-2">
                      <div>
                        Puts this line in the file:
                        <pre className="mt-1 max-h-40 overflow-auto font-mono text-[12px] leading-[1.5] text-ink" data-testid="org-template-line-text">
                          {w.line}
                        </pre>
                      </div>
                      <div className="[overflow-wrap:anywhere]">
                        In place of every line that matches <code className="font-mono text-[12px] text-ink">{w.match}</code>, or at the end when none does.
                      </div>
                    </div>
                  </details>
                </li>
              ),
            )}
          </ul>
          <p className="mt-1.5 text-[12.5px] text-ink-2">
            These are all in the agent’s workspace. A file or line step can’t write anywhere else. Changes outside the workspace are made by the scripts listed above.
          </p>
        </div>
      ) : null}

      <p className="mt-3 text-[12.5px] text-ink-2">
        ControlClaw stores this template’s files and sends them to the agent, which runs them only if they match this version. Version{" "}
        <code className="font-mono text-[12px] text-ink" title={hash} data-testid="org-template-hash">
          {shortHash(hash)}
        </code>
        .
      </p>
    </div>
  );
}
