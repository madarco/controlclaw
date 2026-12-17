import type { Metadata } from "next";
import { NO_INDEX } from "@/lib/seo";

/** The MCP sign-in and consent pages: kept out of search results. */
export const metadata: Metadata = { robots: NO_INDEX };

export default function McpOauthLayout({ children }: { children: React.ReactNode }) {
  return children;
}
