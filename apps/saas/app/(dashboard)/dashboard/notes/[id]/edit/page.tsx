import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { NOTES_ID } from "@/app/(notes)/lib/org-notes.schema";
import { getOrgNotes } from "@/app/(notes)/lib/org-notes.server";
import { NotesEditorLive } from "@/app/(notes)/components/NotesPage";
import { notFoundAsNull } from "@/app/(skills)/lib/not-found";

/** Writing the next version of a set of shared notes. Owners and admins. */
export default async function EditNotesPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  const { id } = await params;
  if (!mayApply(session.memberRole)) redirect(NOTES_ID.test(id) ? `/dashboard/notes/${id}` : "/dashboard/notes");
  const set = NOTES_ID.test(id) ? await getOrgNotes(session.organizationId, id).catch(notFoundAsNull) : null;
  if (!set) notFound();
  return (
    <ConsolePage data-testid="notes-edit-page">
      <NotesEditorLive initial={{ name: set.name, title: set.title, description: set.description ?? "", files: set.files, always: set.always }} editing={{ id: set.id, version: set.version }} />
    </ConsolePage>
  );
}
