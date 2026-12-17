import { requirePagePermission } from "@/lib/page-guard";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { runGetDiskStatus } from "@/app/(vm)/lib/disk.server";
import type { DiskStatusView } from "@/app/(vm)/lib/disk.schema";
import { runGetBrain } from "../lib/brain.server";
import { runGetAgentBackups } from "@/app/(backups)/lib/backups.server";
import type { AgentBackupsView } from "@/app/(backups)/lib/backups.schema";
import { BrainPanel } from "./BrainPanel";

/** /dashboard/brain — the organization's brain (docs/plans/gbrain.md §7). Anyone who can see agents can see it. */
export default async function BrainPage() {
  const session = await requirePagePermission("viewAgents");
  const initial = await runGetBrain(session.organizationId, session.memberRole);
  let disk: DiskStatusView | null = null;
  const boxId = initial.brain?.box?.id;
  // A read that fails must not take the page down: a locked disk is exactly when the rest of the
  // page cannot reach the box, and the Disk card is the one thing that still works.
  if (boxId) disk = await runGetDiskStatus(session.organizationId, boxId).catch(() => null);
  // Its backups, the agents' list and buttons (docs/plans/gbrain.md §10). Same rule as the disk.
  let backups: AgentBackupsView | null = null;
  if (boxId) backups = await runGetAgentBackups(session.organizationId, { userId: session.userId, memberRole: session.memberRole ?? "" }, boxId).catch(() => null);
  return (
    <ConsolePage>
      <BrainPanel initial={initial} disk={disk} backups={backups} />
    </ConsolePage>
  );
}
