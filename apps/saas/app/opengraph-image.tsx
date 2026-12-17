import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { OG_CONTENT_TYPE, OG_SIZE, renderOgImage } from "@/lib/og-image";

export const alt = "ControlClaw: OpenClaw agents behind an AI firewall";
export const size = OG_SIZE;
export const contentType = OG_CONTENT_TYPE;

/**
 * The site's default share card, for every page without one of its own: the homepage hero laid
 * out for 1200x630 (app/og/home/page.tsx), with the hands, the Approve button and bigger copy. It
 * is a screenshot of that page, made by `pnpm og:cards` (scripts/capture-og-cards.ts), because the
 * hero's WebGL cubes and glows cannot be drawn by ImageResponse. The open edition has no
 * screenshots (apps/saas/scripts/edition.mjs), so there it draws the plain card instead.
 */
export default async function Image() {
  const png = await readFile(join(process.cwd(), "public/images/home/og-home.png")).catch(() => null);
  if (!png) return renderOgImage({ title: "ControlClaw", description: "OpenClaw agents behind an AI firewall." });
  return new Response(new Uint8Array(png), { headers: { "Content-Type": OG_CONTENT_TYPE } });
}
