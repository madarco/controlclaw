import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requirePagePermission } from "@/lib/page-guard";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { GOOGLE_PAGE_INTRO } from "../lib/google.schema";
import { runGetGoogle } from "../lib/google.server";
import { GoogleSetupPanel } from "./GoogleSetupPanel";

/**
 * `/dashboard/integrations/google`: the Google account setup, in one place. Drive folders are not
 * here: they use a service account, not this account, and have their own page.
 */
export default async function GoogleSetupPage() {
  const session = await requirePagePermission("manageIntegrations");
  const google = await runGetGoogle(session.organizationId, session.memberRole ?? "");

  return (
    <ConsolePage>
      <Link href="/dashboard/integrations" className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink">
        <ArrowLeft className="h-[14px] w-[14px]" />
        Integrations
      </Link>
      <PageHead
        title="Google"
        serifAccent="setup"
        sub={GOOGLE_PAGE_INTRO}
      />
      <GoogleSetupPanel initial={google} />
    </ConsolePage>
  );
}
