import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";

/** Where an app's sign-in sends the person back: kept out of search results. */
export const metadata: Metadata = { robots: NO_INDEX };

export default function IntegrationsOauthLayout({ children }: { children: React.ReactNode }) {
  return children;
}
