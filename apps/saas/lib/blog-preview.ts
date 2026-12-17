import { BLOG_ENABLED } from "@/lib/docs-enabled";

/**
 * Whether /blog is served. BLOG_ENABLED in lib/docs-enabled.ts is the switch; while it is off,
 * `BLOG_PREVIEW=1` in the environment shows the blog in development only, so the design can be
 * reviewed locally. A production build ignores BLOG_PREVIEW.
 */
export function blogVisible(): boolean {
  if (BLOG_ENABLED) return true;
  return process.env.NODE_ENV === "development" && process.env.BLOG_PREVIEW === "1";
}
