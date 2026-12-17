"use client";

import Link from "next/link";
import { BookOpen, Download, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge, Card, EmptyState, useHashTab } from "@/app/(dashboard)/components/console-ui";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { cn } from "@/lib/utils";
import { ORG_SKILL_LIMIT, type SkillListItem } from "../lib/org-skills.schema";

/**
 * The Skills page (docs/features/skills.md): ControlClaw's skills and the organization's own, in
 * two tabs. Every member reads it; `canManage` shows the buttons that change something.
 */

const TABS = ["controlclaw", "organization"] as const;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export const skillHref = (skill: Pick<SkillListItem, "id" | "name">) => (skill.id ? `/dashboard/skills/${skill.id}` : `/dashboard/skills/controlclaw/${skill.name}`);

function SkillCard({ skill }: { skill: SkillListItem }) {
  return (
    <li data-testid="skill-card">
      <Link href={skillHref(skill)} className="block h-full rounded-[14px] border border-line bg-surface p-4 hover:border-brand focus-visible:border-brand focus-visible:outline-none">
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-ink [overflow-wrap:anywhere]" data-testid="skill-card-title">
              {skill.title}
            </div>
            {skill.title !== skill.name ? <div className="font-mono text-[12px] text-ink-2 [overflow-wrap:anywhere]">{skill.name}</div> : null}
          </div>
          <div className="flex shrink-0 flex-wrap gap-1.5">
            {skill.category ? <Badge>{skill.category}</Badge> : null}
            {skill.everyAgent ? <Badge tone="brand">On every agent</Badge> : null}
            {skill.forNewAgents ? <Badge tone="allow">For new agents</Badge> : null}
          </div>
        </div>
        <p className="mt-2 line-clamp-3 text-[13px] text-ink-2 [overflow-wrap:anywhere]">{skill.description ?? "No description in its SKILL.md."}</p>
        <p className="mt-3 text-[12.5px] text-ink-2">
          {plural(skill.fileCount, "file", "files")}
          {skill.runnable ? `, ${skill.runnable === 1 ? "1 can be run" : `${skill.runnable} can be run`}` : ""}
          {skill.todo ? ` · ${plural(skill.todo, "thing", "things")} to set up` : ""}
          {skill.version ? ` · version ${skill.version}` : ""}
          {skill.agents === null ? "" : ` · ${skill.agents ? `on ${plural(skill.agents, "agent", "agents")}` : "on no agent"}`}
          {skill.updatedAt ? (
            <>
              {" · saved "}
              <RelativeTime date={skill.updatedAt} />
              {skill.updatedBy ? ` by ${skill.updatedBy}` : ""}
            </>
          ) : null}
        </p>
      </Link>
    </li>
  );
}

export function SkillsDirectory({ controlclaw, organization, canManage }: { controlclaw: SkillListItem[]; organization: SkillListItem[]; canManage: boolean }) {
  const [tab, setTab] = useHashTab("controlclaw", TABS);
  const full = organization.length >= ORG_SKILL_LIMIT;
  const shown = tab === "organization" ? organization : controlclaw;
  return (
    <>
      <PageHead
        title="Skills"
        sub="Step-by-step instructions an agent reads when a task matches, with the scripts and reference files it needs."
        actions={
          canManage && !full ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button asChild variant="outline" className="h-[38px] gap-[7px] rounded-[10px] px-[15px]" data-testid="skill-import-open">
                <Link href="/dashboard/skills/import">
                  <Download className="h-[15px] w-[15px]" />
                  Import
                </Link>
              </Button>
              <Button asChild variant="brand" className="h-[38px] gap-[7px] rounded-[10px] px-[15px]" data-testid="skill-new">
                <Link href="/dashboard/skills/new">
                  <Plus className="h-[15px] w-[15px]" />
                  New skill
                </Link>
              </Button>
            </div>
          ) : null
        }
      />
      <div role="tablist" className="mb-5 flex gap-1 overflow-x-auto border-b border-line pb-2.5" data-testid="skills-tabs">
        {(
          [
            ["controlclaw", `ControlClaw (${controlclaw.length})`],
            ["organization", `Your organization (${organization.length})`],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={cn("shrink-0 rounded-[7px] px-2.5 py-1.5 text-[13px] whitespace-nowrap", tab === id ? "bg-bg-2 font-semibold text-ink" : "text-ink-2 hover:bg-bg-2 hover:text-ink")}
            data-testid={`skills-tab-${id}`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "controlclaw" ? (
        <p className="mb-4 max-w-[78ch] text-[13px] text-ink-2" data-testid="skills-controlclaw-note">
          These come with every agent, matched to the programs they use, and update when the agent does.
          {canManage ? " You can switch one off on an agent’s Skills tab. To change one, copy it to your organization under another name." : " An owner or admin can switch one off on an agent’s Skills tab."}
        </p>
      ) : (
        <p className="mb-4 max-w-[78ch] text-[13px] text-ink-2" data-testid="skills-organization-note">
          Skills your organization wrote or uploaded. They are kept in ControlClaw’s database. A skill marked “For new agents” is installed on every agent created from now on.
          {full ? ` You have ${ORG_SKILL_LIMIT}, the most an organization can have. Delete one to add another.` : ""}
        </p>
      )}

      {shown.length === 0 ? (
        <Card>
          <EmptyState icon={BookOpen} title="No skills of your own yet" data-testid="skills-empty">
            {canManage
              ? "Write one in the editor, upload a SKILL.md or a zip of a skill’s folder, or copy one of ControlClaw’s and change it."
              : "An owner or admin of your organization can write or upload one."}
          </EmptyState>
        </Card>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2" data-testid={`skills-list-${tab}`}>
          {shown.map((skill) => (
            <SkillCard key={skill.id ?? skill.name} skill={skill} />
          ))}
        </ul>
      )}
    </>
  );
}
