import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { listOrgNotes } from "@/app/(notes)/lib/org-notes.server";
import { NotesList } from "@/app/(notes)/components/NotesList";

/** The organization's shared notes. Every member reads them; owners and admins change them. */
export default async function NotesPage() {
  const session = await getSession();
  return (
    <ConsolePage data-testid="notes-page">
      <NotesList sets={await listOrgNotes(session.organizationId)} canManage={mayApply(session.memberRole)} />
    </ConsolePage>
  );
}
