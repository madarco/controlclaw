"use client";

import { useRouter } from "next/navigation";
import { orpc } from "@/lib/orpc.client";
import type { SkillCheck, SkillDetail as Detail, SkillFileData } from "../lib/org-skills.schema";
import { SkillDetail } from "./SkillDetail";
import { SkillImport } from "./SkillImport";
import { SkillEditor } from "./SkillEditor";
import { SkillOnAgentsLive } from "./SkillOnAgents";

/** A skill's page, live: Delete calls the server and goes back to the list. */
export function SkillDetailLive({ skill, canManage }: { skill: Detail; canManage: boolean }) {
  const router = useRouter();
  const id = skill.id;
  return (
    <SkillDetail
      skill={skill}
      canManage={canManage}
      onSetDefault={id ? async (on) => void (await orpc.skills.directory.setDefault({ id, on })) : undefined}
      onAgents={id && skill.source !== "controlclaw" ? <SkillOnAgentsLive skillId={id} /> : undefined}
      onDelete={
        id
          ? async () => {
              await orpc.skills.directory.delete({ id });
              router.push("/dashboard/skills#organization");
              router.refresh();
            }
          : undefined
      }
    />
  );
}

/** Import, live: Look it up and Save go to the server; a saved skill opens on its own page. */
export function SkillImportLive() {
  const router = useRouter();
  return (
    <SkillImport
      actions={{ lookup: (input) => orpc.skills.directory.import.lookup(input), save: (input) => orpc.skills.directory.import.save(input) }}
      onSaved={(id) => {
        router.push(`/dashboard/skills/${id}`);
        router.refresh();
      }}
      onCancel={() => router.push("/dashboard/skills#organization")}
    />
  );
}

/** The editor, live: Check, Upload and Save go to the server; a saved skill opens on its own page. */
export function SkillEditorLive({ initial, editing, copyOf, fromAgent }: { initial: SkillFileData[]; editing?: { id: string; name: string; title: string; version: number } | null; copyOf?: string | null; /** A draft an agent sent: Save goes to the draft’s own save, and drops the draft. */ fromAgent?: { vmId: string; draft: string; agent: string; leftOut: string[]; check: SkillCheck } | null }) {
  const router = useRouter();
  const back = editing ? `/dashboard/skills/${editing.id}` : "/dashboard/skills#organization";
  return (
    <SkillEditor
      initial={initial}
      editing={editing}
      copyOf={copyOf}
      fromAgent={fromAgent ? { agent: fromAgent.agent, leftOut: fromAgent.leftOut, check: fromAgent.check } : null}
      actions={{
        check: (files) => orpc.skills.directory.check({ files }),
        upload: (input) => orpc.skills.directory.upload(input),
        save: (input) => (fromAgent ? orpc.skills.capture.save({ vmId: fromAgent.vmId, draft: fromAgent.draft, files: input.files, ...(input.id ? { id: input.id } : {}), ...(input.note ? { note: input.note } : {}) }) : orpc.skills.directory.save(input)),
      }}
      onSaved={(id) => {
        router.push(`/dashboard/skills/${id}`);
        router.refresh();
      }}
      onCancel={() => router.push(back)}
    />
  );
}
