import { requirePagePermission } from "@/lib/page-guard";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { runGetBackupSettings } from "../lib/backups.server";
import { OrgBackupsPanel } from "./OrgBackupsPanel";

/** `/settings/backups`: the organization's backup settings and its recovery key. */
export default async function OrgBackupsPage() {
  const session = await requirePagePermission("viewBackups");
  const initial = await runGetBackupSettings(session.organizationId, {
    userId: session.userId,
    memberRole: session.memberRole ?? "",
  });
  return (
    <ConsolePage>
      <PageHead
        title="Backups"
        serifAccent="and recovery"
        sub="Encrypted on your own machines. ControlClaw keeps a copy, but never the key."
      />
      <OrgBackupsPanel initial={initial} />
    </ConsolePage>
  );
}
