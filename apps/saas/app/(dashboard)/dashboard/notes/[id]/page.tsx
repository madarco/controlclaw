import { notFound } from "next/navigation";
import { getSession } from "@/lib/auth";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { NOTES_ID } from "@/app/(notes)/lib/org-notes.schema";
import { getOrgNotes } from "@/app/(notes)/lib/org-notes.server";
import { NotesDetailLive } from "@/app/(notes)/components/NotesPage";
import { notFoundAsNull } from "@/app/(skills)/lib/not-found";

/** One set of shared notes. Every member reads it. */
export default async function NotesSetPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  const { id } = await params;
  const set = NOTES_ID.test(id) ? await getOrgNotes(session.organizationId, id).catch(notFoundAsNull) : null;
  if (!set) notFound();
  return (
    <ConsolePage data-testid="notes-set-page">
      <NotesDetailLive set={set} canManage={mayApply(session.memberRole)} />
    </ConsolePage>
  );
}
