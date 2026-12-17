import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Metadata } from "next";
import { absoluteUrl, SITE_NAME } from "./site";

/** The site-wide Open Graph image, `app/opengraph-image.tsx`. */
export const DEFAULT_OG_IMAGE = { url: "/opengraph-image", width: 1200, height: 630, alt: "ControlClaw: OpenClaw agents behind an AI firewall" };

/**
 * The site-wide Open Graph video: the default card, moving (public/images/home/og-home.mp4, made by
 * `pnpm og:cards video`). Pages with the default image get it too. A static file, so it is served
 * as video/mp4 and answers byte-range requests with 206, which X and the others need to play it.
 */
export const DEFAULT_OG_VIDEO = { url: "/images/home/og-home.mp4", type: "video/mp4", width: 1200, height: 630 };

/** The open edition has no screenshots or recordings (scripts/edition.mjs): no og:video there. */
let ogVideo: boolean | undefined;
function hasDefaultOgVideo(): boolean {
  // One literal path, so the build traces this one file and not all of public/ (REVIEW-908c).
  ogVideo ??= existsSync(join(process.cwd(), "public/images/home/og-home.mp4"));
  return ogVideo;
}

export type OgImage = { url: string; width?: number; height?: number; alt?: string };

export type PageSeo = {
  /** The page's own title; the root layout adds " · ControlClaw" unless `absoluteTitle`. */
  title: string;
  absoluteTitle?: boolean;
  /** 140 to 160 characters, plain English. */
  description: string;
  /** The page's path, `/compare/myclaw`. Becomes the canonical URL and og:url. */
  path: string;
  keywords?: string[];
  /**
   * "generated": the route has its own `opengraph-image.tsx`, which Next.js puts in og:image and
   * twitter:image itself, so nothing is set here. An image: that picture (a blog post's hero).
   * Left out: the site's default image.
   */
  image?: OgImage | "generated";
  /** A blog post: og:type "article" and its dates and authors. */
  article?: { publishedTime: string; modifiedTime?: string; authors?: string[]; tags?: string[] };
};

/**
 * The metadata every public page sets: title, description, keywords, canonical, Open Graph and the
 * Twitter card. Child segments replace `openGraph` and `twitter` whole, so each page sets all of it.
 */
export function pageMetadata(p: PageSeo): Metadata {
  const url = absoluteUrl(p.path);
  const image = p.image === "generated" ? undefined : (p.image ?? DEFAULT_OG_IMAGE);
  const images = image ? [{ ...image, url: absoluteUrl(image.url) }] : undefined;
  // What <title> shows, also on the share card: the root layout's template is not applied there.
  const fullTitle = p.absoluteTitle ? p.title : `${p.title} · ${SITE_NAME}`;
  return {
    title: p.absoluteTitle ? { absolute: p.title } : p.title,
    description: p.description,
    ...(p.keywords?.length ? { keywords: p.keywords } : {}),
    alternates: { canonical: url },
    openGraph: {
      siteName: SITE_NAME,
      locale: "en_US",
      url,
      title: fullTitle,
      description: p.description,
      ...(images ? { images } : {}),
      ...(image === DEFAULT_OG_IMAGE && hasDefaultOgVideo() ? { videos: [{ ...DEFAULT_OG_VIDEO, url: absoluteUrl(DEFAULT_OG_VIDEO.url) }] } : {}),
      ...(p.article
        ? {
            type: "article",
            publishedTime: p.article.publishedTime,
            ...(p.article.modifiedTime ? { modifiedTime: p.article.modifiedTime } : {}),
            ...(p.article.authors?.length ? { authors: p.article.authors } : {}),
            ...(p.article.tags?.length ? { tags: p.article.tags } : {}),
          }
        : { type: "website" }),
    },
    twitter: {
      card: "summary_large_image",
      title: fullTitle,
      description: p.description,
      ...(images ? { images: images.map((i) => ({ url: i.url, alt: i.alt })) } : {}),
    },
  };
}

/** For pages a search engine should not list: sign-in, the console, demos. */
export const NO_INDEX: Metadata["robots"] = { index: false, follow: false };
