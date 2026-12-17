import Link from "next/link";
import { requirePagePermission } from "@/lib/page-guard";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { getPhone } from "../lib/phone.server";
import { PhonePanel } from "./PhonePanel";
export default async function PhonePage({
  searchParams,
}: {
  searchParams: Promise<{ vmId?: string }>;
}) {
  const session = await requirePagePermission("manageIntegrations");
  return (
    <ConsolePage>
      <Link
        href="/dashboard/integrations"
        className="mb-4 inline-block text-sm text-ink-2"
      >
        ← Integrations
      </Link>
      <PageHead
        title="Phone"
        serifAccent="Twilio"
        sub="Call your agent on your own Twilio number. Twilio bills you for the calls."
      />
      <PhonePanel
        initial={await getPhone(session.organizationId)}
        selectedVmId={(await searchParams).vmId}
      />
    </ConsolePage>
  );
}
