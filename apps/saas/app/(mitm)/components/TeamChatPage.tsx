import { requirePagePermission } from "@/lib/page-guard";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { getTeamChat } from "../lib/team-chat.server";
import { getTeamChatOverview } from "../lib/team-chat-stats.server";
import { TeamChatPanel } from "./TeamChatPanel";

/** /dashboard/team-chat: open Team chat (docs/features/team-chat.md). Every role. */
export default async function TeamChatPage() {
  const session = await requirePagePermission("openTeamChat");
  const initial = await getTeamChat(session.organizationId, { userId: session.userId, memberRole: session.memberRole ?? "" });
  // UTC on the server; the page reads it again in the reader's own time zone once it is open.
  const overview = initial.desired ? await getTeamChatOverview(session.organizationId) : null;
  return (
    <ConsolePage>
      <TeamChatPanel initial={initial} initialOverview={overview} />
    </ConsolePage>
  );
}
