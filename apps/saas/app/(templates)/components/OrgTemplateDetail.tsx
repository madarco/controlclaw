"use client";

import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, Sec } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import type { OrgTemplateDetail as Detail } from "../lib/org-templates.schema";
import { OrgTemplateFiles } from "./OrgTemplateFiles";

const KIND: Record<string, string> = {
  file: "Writes a file",
  line: "Adds a line to a file",
  run: "Runs a script on the agent",
  "openclaw.plugin": "Installs or turns on a plugin",
  "openclaw.config": "Sets an OpenClaw setting",
  "openclaw.skill": "Installs a skill, or switches one on or off",
  "openclaw.notes": "Copies a set of shared notes to the agent, for it to search",
  "openclaw.schedule": "Schedules a job the agent runs on its own",
  "openclaw.mcp": "Adds an MCP server the agent gets tools from",
  "controlclaw.setting": "Changes a ControlClaw setting, after a confirmation",
};

/** One of the organization's templates, read-only: what its steps do, and every file as it was saved. */
export function OrgTemplateDetail({ template }: { template: Detail }) {
  return (
    <>
      <Link href="/dashboard/templates" className="mb-3 inline-flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink">
        <ArrowLeft size={14} />
        Templates
      </Link>
      <PageHead
        title={template.name}
        sub={template.description ?? undefined}
        actions={
          <Button asChild variant="outline" data-testid="org-template-copy">
            <Link href={`/dashboard/templates/new?from=${template.id}`}>{template.kind === "bundle" ? "Copy to a new bundle" : "Copy to a new template"}</Link>
          </Button>
        }
      />
      <p className="text-[13px] text-ink-2" data-testid="org-template-meta">
        Saved <RelativeTime date={template.createdAt} />
        {template.createdBy ? ` by ${template.createdBy}` : ""} · {template.usedBy ? `on ${template.usedBy} ${template.usedBy === 1 ? "agent" : "agents"}` : "on no agent"} · version{" "}
        <code className="font-mono text-[12px] text-ink [overflow-wrap:anywhere]">{template.hash}</code>
      </p>
      <p className="mt-1 max-w-[78ch] text-[13px] text-ink-2">
        A saved {template.kind === "bundle" ? "bundle" : "template"} never changes, so this version always has these files. To change it, copy it to a new {template.kind === "bundle" ? "bundle" : "template"}. It is
        stored in ControlClaw’s database.
      </p>
      {template.kind === "bundle" ? (
        <p className="mt-2 max-w-[78ch] text-[13px] text-ink-2" data-testid="org-bundle-how">
          <span className="font-medium text-ink">A bundle.</span> A template uses it by writing <code className="font-mono text-[12px] text-ink">uses: [bundles/{template.slug}]</code> in its template.yaml, and it can be
          applied to a running agent from Apply a template, beside the agent’s template.{" "}
          {template.usedIn.length ? `Used by ${template.usedIn.join(", ")}. Each keeps its own copy of these files from when it was saved.` : "No template uses it yet."}
        </p>
      ) : null}
      {template.uses.length ? (
        <div className="mt-3 max-w-[78ch] rounded-[10px] border border-line bg-bg-2 p-3.5 text-[13px] text-ink-2" data-testid="org-template-uses">
          <p className="font-medium text-ink">Bundles it uses, as they were when this template was saved</p>
          <ul className="mt-1.5 space-y-1">
            {template.uses.map((use) => (
              <li key={use.name} className="[overflow-wrap:anywhere]" data-testid="org-template-use" data-newer={!!use.newer}>
                <Link href={`/dashboard/templates/${use.id}`} className="font-medium text-ink hover:underline">
                  {use.label}
                </Link>{" "}
                (<code className="font-mono text-[12px]">bundles/{use.name}</code>, version <code className="font-mono text-[12px]">{use.hash.slice(0, 12)}</code>)
                {use.newer ? <span className="text-ask-fg"> · A newer version of this bundle exists. This template keeps the one it was saved with. Copy it to a new template to use the newer one.</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <Sec title="Steps" sub="In the order the agent runs them.">
        <Card className="p-5">
          {template.summary.steps.length ? (
            <ol className="space-y-2.5" data-testid="org-template-steps">
              {template.summary.steps.map((s, i) => (
                <li key={s.id} className="flex items-start gap-2.5 text-[13px]">
                  <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-bg-2 text-[12px] text-ink-2">{i + 1}</span>
                  <span className="min-w-0 pt-[2px]">
                    <span className="block text-ink [overflow-wrap:anywhere]">
                      {s.title ?? s.id}
                      {s.bundle ? <span className="text-ink-2"> · from the bundle {s.bundle}</span> : null}
                    </span>
                    <span className="block text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">
                      {KIND[s.kind] ?? s.kind}
                      {s.run ? `: ${s.run.apply}` : ""}
                      {s.plugin?.package ? `: ${s.plugin.package}` : ""}
                      {s.writes ? `: ${s.writes.path}` : ""}
                      {s.skill ? `: ${s.skill.name}${s.skill.enabled ? "" : " (off)"}` : ""}
                      {s.optional ? " · optional" : ""}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-[13px] text-ink-2">This template has no steps.</p>
          )}
          {template.summary.todo?.length ? (
            <div className="mt-4 border-t border-line pt-4">
              <h3 className="text-[13px] font-semibold text-ink">Still to do afterwards</h3>
              <ul className="mt-1.5 space-y-1 text-[13px] text-ink-2">
                {template.summary.todo.map((item) => (
                  <li key={item.id} className="[overflow-wrap:anywhere]">
                    <span className="text-ink">{item.title}</span> · {item.why}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Card>
      </Sec>

      <Sec title="Files" sub="Exactly as they were saved.">
        <Card className="p-5">
          <OrgTemplateFiles files={template.files} />
        </Card>
      </Sec>
    </>
  );
}
