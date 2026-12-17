import type { MetadataRoute } from "next";
import { absoluteUrl } from "@/lib/site";

/**
 * The public site is open to crawlers; the console, sign-in, the API and the demos are not. The
 * pages behind these paths also say `noindex`, for when they are linked from somewhere.
 */
const DISALLOWED_PATHS = [
  "/dashboard",
  "/settings",
  "/admin",
  "/demo",
  "/og/",
  "/api/",
  "/onboarding",
  "/signin",
  "/login",
  "/logins",
  "/register",
  "/verify",
  "/invite",
  "/oauth",
  "/org/",
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: DISALLOWED_PATHS }],
    sitemap: absoluteUrl("/sitemap.xml"),
  };
}
