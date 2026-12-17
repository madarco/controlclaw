import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requirePagePermission } from "@/lib/page-guard";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { runGetDrive } from "../lib/drive.server";
import { DriveFoldersPanel } from "./DriveFoldersPanel";

/**
 * `/dashboard/integrations/drive-folders`: Drive folders, on a page of their own.
 *
 * They used to sit inside step 3 of the Google page, and people read that as "connect the Google
 * account first". They never use it: the credential is a service account key the customer creates,
 * held by the firewall. Everything else is the same panel, the same RPC and the same data.
 */
export default async function DriveFoldersPage() {
  const session = await requirePagePermission("manageIntegrations");
  const drive = await runGetDrive(session.organizationId, session.memberRole ?? "");

  return (
    <ConsolePage>
      <Link href="/dashboard/integrations" className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink">
        <ArrowLeft className="h-[14px] w-[14px]" />
        Integrations
      </Link>
      <PageHead
        title="Google Drive"
        serifAccent="folders"
        sub="Pick folders in your Drive and they appear on your agents as ordinary directories. You open the same files in Drive, in Google Docs, or on your own machine."
      />
      <DriveFoldersPanel initial={drive} heading={false} />
    </ConsolePage>
  );
}
