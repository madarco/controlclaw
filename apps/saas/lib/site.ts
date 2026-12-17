/**
 * The public site's address and name, for canonical links, Open Graph tags, the sitemap, robots.txt
 * and structured data. `NEXT_PUBLIC_APP_URL` when it is set (a preview or a dev tunnel), otherwise
 * production.
 */
export const SITE_URL = (process.env.NEXT_PUBLIC_APP_URL?.trim() || "https://controlclaw.com").replace(/\/+$/, "");

export const SITE_NAME = "ControlClaw";

/** The default description: the root layout's, and the home page's. */
export const SITE_DESCRIPTION =
  "Run OpenClaw AI agents for you or your team, each on its own machine, behind one AI firewall with approvals, email rules and a live audit trail.";

/** `/docs/mcp` → `https://controlclaw.com/docs/mcp`. A full URL is returned as it is. */
export function absoluteUrl(path: string): string {
  if (/^https?:\/\//.test(path)) return path;
  return `${SITE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}
