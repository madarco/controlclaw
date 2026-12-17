import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requirePagePermission } from "@/lib/page-guard";
import { hasPermission } from "@/lib/permissions";
import { OrganizationSettings } from "@/app/(iam)/components/OrganizationSettings";
import { getOrganizationSettings } from "@/app/(iam)/lib/organization-settings.server";
import { ProblemEmailsSetting } from "@/app/(problems)/components/ProblemEmailsSetting";
import { getProblemSettings } from "@/app/(problems)/lib/problems.server";
import { DatabaseBackupSection } from "@/app/(user)/components/DatabaseBackupSection";
import { backupsEnabled, backupStatusView } from "@/lib/db/pglite-backup";
import { backupSchedule } from "@/lib/db/pglite.cron";

export const metadata: Metadata = {
  title: "Organization",
  description: "Your organization’s name and details",
};

/**
 * Every role may open it: members see the name and details read-only, owners and admins can rename.
 * `viewConsole` is held by every role, so the guard only turns away a session with no membership.
 */
export default async function OrganizationSettingsPage() {
  const session = await requirePagePermission("viewConsole", "/settings/profile");
  const [org, problemSettings] = await Promise.all([getOrganizationSettings(session.organizationId), getProblemSettings(session.organizationId)]);
  if (!org) notFound();
  const canManage = hasPermission(session.memberRole, "manageAgents");
  // A self-hosted console on PGlite: how the nightly backup went (docs/pglite-backups.md), for every
  // role, since every member sees its Problem and its link leads here; the folder only for owners
  // and admins. Nothing on Postgres, the cloud included.
  const backup = backupsEnabled() ? backupStatusView(backupSchedule()) : null;

  return (
    <OrganizationSettings
      organization={org}
      role={session.memberRole}
      canEdit={hasPermission(session.memberRole, "renameOrganization")}
    >
      <ProblemEmailsSetting initial={problemSettings} canEdit={canManage} />
      {backup ? <DatabaseBackupSection view={canManage ? backup : { ...backup, dir: "" }} /> : null}
    </OrganizationSettings>
  );
}
