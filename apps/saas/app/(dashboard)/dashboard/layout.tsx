import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { getOnboardingState, isOnboardingComplete } from "@/lib/onboarding";
import { ConsoleLayout } from "../components/ConsoleLayout";
import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";
import { supportAddress } from "@/lib/support-address";
import { SupportAddressProvider } from "@/lib/support-context";

/** The console: kept out of search results. */
export const metadata: Metadata = { robots: NO_INDEX };

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();

  // The org's first user (owner) must finish onboarding (configure agent → choose plan → pay)
  // before reaching the console. Invited members (admin/member) skip onboarding entirely.
  // A null state means a legacy/seeded org created before onboarding existed — treat as done so
  // existing users aren't forced through the flow; only an in-progress draft triggers a redirect.
  if (session.memberRole === "owner") {
    const onboarding = await getOnboardingState(session.organizationId);
    if (onboarding && !isOnboardingComplete(onboarding)) {
      redirect("/onboarding");
    }
  }

  // The support address is read here, on the server, and handed to the client components that print it.
  return (
    <SupportAddressProvider address={supportAddress()}>
      <ConsoleLayout>{children}</ConsoleLayout>
    </SupportAddressProvider>
  );
}
