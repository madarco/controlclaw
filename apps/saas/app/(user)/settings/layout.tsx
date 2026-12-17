import { ConsoleLayout } from "@/app/(dashboard)/components/ConsoleLayout";
import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";

/** The console: kept out of search results. */
export const metadata: Metadata = { robots: NO_INDEX };

/**
 * `/settings/*` runs on the same console shell as `/dashboard`. Deliberately no onboarding
 * gate: the billing pages must stay reachable while onboarding is still in progress.
 */
export default function UserSettingsLayout({ children }: { children: React.ReactNode }) {
  return <ConsoleLayout>{children}</ConsoleLayout>;
}
