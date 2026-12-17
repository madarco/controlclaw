import { notFound } from "next/navigation";
import { DOCS_ENABLED } from "@/lib/docs-enabled";
import { renderOgImage } from "@/lib/og-image";
import { source } from "@/lib/source";

/**
 * A docs page's share card: `/docs-og/<slug…>/image.png` (`/docs-og/image.png` for /docs). Not an
 * `opengraph-image.tsx` next to the page: Next.js does not allow one inside the optional
 * catch-all `[[...slug]]`. The page's metadata points here with `docsOgImage()`.
 */
export const dynamicParams = false;

export function generateStaticParams() {
  if (!DOCS_ENABLED) return [];
  return source.getPages().map((page) => ({ slug: [...page.slugs, "image.png"] }));
}

export async function GET(_req: Request, { params }: { params: Promise<{ slug: string[] }> }) {
  if (!DOCS_ENABLED) notFound();
  const { slug } = await params;
  if (slug.at(-1) !== "image.png") notFound();
  const page = source.getPage(slug.slice(0, -1));
  if (!page) notFound();
  return renderOgImage({ kicker: "Docs", title: page.data.title, description: page.data.description });
}
