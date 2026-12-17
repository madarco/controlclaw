import type { Metadata } from "next";
import { HAS_WEBSITE } from "@/lib/edition/site.website";
import { isSelfHosted } from "@/lib/runtime-env";

type Icons = NonNullable<Metadata["icons"]>;

/** The cloud's favicon: the filled shield, on the website and the console. */
export const SITE_ICONS: Icons = {
  icon: [
    { url: "/favicon.svg", type: "image/svg+xml", sizes: "any" },
    { url: "/favicon.ico", type: "image/x-icon", sizes: "48x48" },
  ],
  apple: [{ url: "/apple-touch-icon.png", type: "image/png", sizes: "180x180" }],
};

/** A self-hosted console's favicon: the same shield, outlined, so its tab can be told from the cloud's. */
export const CONSOLE_ICONS: Icons = {
  icon: [
    { url: "/console-icon.svg", type: "image/svg+xml", sizes: "any" },
    { url: "/console-icon.ico", type: "image/x-icon", sizes: "48x48" },
  ],
  apple: [{ url: "/console-apple-touch-icon.png", type: "image/png", sizes: "180x180" }],
};

/**
 * The icons for every page, set by the root layout. The cloud keeps the filled shield; a self-hosted
 * console, and a build without the website (the open edition), use the outlined one. Read when the
 * layout module loads: on a page prerendered at build time, that is the build's environment.
 */
export function appIcons(
  hasWebsite: boolean = HAS_WEBSITE,
  env: Record<string, string | undefined> = process.env,
): Icons {
  return hasWebsite && !isSelfHosted(env) ? SITE_ICONS : CONSOLE_ICONS;
}
