import { redirect } from "next/navigation";
import { isSelfHosted } from "@/lib/runtime-env";
import { getSessionIfExists } from "@/lib/auth";
import { needsSetup } from "@/lib/self-hosted/setup-state.server";

/**
 * A self-hosted console has no sign-up wizard (docs/features/self-hosted.md): the first account is
 * made on `/setup`, everyone else is invited, and there is no plan or payment step. So every
 * onboarding page sends the visitor on: to the setup while there is no account, to the console when
 * signed in, to sign-in otherwise. The cloud renders the wizard as before.
 */
export default async function OnboardingLayout({ children }: { children: React.ReactNode }) {
  if (isSelfHosted()) {
    if (await needsSetup()) redirect("/setup");
    const session = await getSessionIfExists().catch(() => null);
    redirect(session ? "/dashboard" : "/login");
  }
  return children;
}
