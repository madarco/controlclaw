"use client";

import { useRouter } from "next/navigation";
import { orpc } from "@/lib/orpc.client";
import type { NotesDetail as Detail, NotesFileData } from "../lib/org-notes.schema";
import { SkillOnAgentsLive } from "@/app/(skills)/components/SkillOnAgents";
import { NotesDetail } from "./NotesDetail";
import { NotesEditor } from "./NotesEditor";

/** A set's page, live: Delete calls the server and goes back to the list. */
export function NotesDetailLive({ set, canManage }: { set: Detail; canManage: boolean }) {
  const router = useRouter();
  return (
    <NotesDetail
      set={set}
      canManage={canManage}
      onAgents={<SkillOnAgentsLive skillId={set.id} />}
      onSetDefault={async (on) => void (await orpc.notes.setDefault({ id: set.id, on }))}
      onDelete={async () => {
        await orpc.notes.delete({ id: set.id });
        router.push("/dashboard/notes");
        router.refresh();
      }}
    />
  );
}

/** The editor, live: Check, Upload and Save go to the server; a saved set opens on its own page. */
export function NotesEditorLive({ initial, editing }: { initial: { name: string; title: string; description: string; files: NotesFileData[]; always: string | null }; editing?: { id: string; version: number } | null }) {
  const router = useRouter();
  return (
    <NotesEditor
      initial={initial}
      editing={editing}
      actions={{ check: (input) => orpc.notes.check(input), upload: (input) => orpc.notes.upload(input), save: (input) => orpc.notes.save(input) }}
      onSaved={(id) => {
        router.push(`/dashboard/notes/${id}`);
        router.refresh();
      }}
      onCancel={() => router.push(editing ? `/dashboard/notes/${editing.id}` : "/dashboard/notes")}
    />
  );
}
