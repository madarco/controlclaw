import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { STARTER_NOTES } from "@/app/(notes)/lib/org-notes.schema";
import { NotesEditorLive } from "@/app/(notes)/components/NotesPage";

/** Writing a new set of shared notes. Owners and admins. */
export default async function NewNotesPage() {
  const session = await getSession();
  if (!mayApply(session.memberRole)) redirect("/dashboard/notes");
  return (
    <ConsolePage data-testid="notes-new-page">
      <NotesEditorLive initial={{ name: "", title: "", description: "", files: STARTER_NOTES, always: null }} />
    </ConsolePage>
  );
}
