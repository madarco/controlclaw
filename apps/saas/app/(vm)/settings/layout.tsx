import { ConsoleLayout } from "@/app/(dashboard)/components/ConsoleLayout";
import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";

/** The console: kept out of search results. */
export const metadata: Metadata = { robots: NO_INDEX };

/** The Private cloud page shares the console shell with the rest of `/settings/*`. */
export default function VmSettingsLayout({ children }: { children: React.ReactNode }) {
  return <ConsoleLayout>{children}</ConsoleLayout>;
}
