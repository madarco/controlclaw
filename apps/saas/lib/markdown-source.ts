/**
 * A docs page's or a blog post's Markdown as written, without the frontmatter, compiled into the
 * bundle. The blog's reading time and the docs' Copy Markdown button use it.
 *
 * Fumadocs' `getText("raw")` reads the .mdx file from disk each time it is called, and the content
 * folders are not in the server functions on Vercel, so a route rendered at request time (the
 * sitemap, every hour) failed with ENOENT. `getText("processed")` is in the bundle too, but by then
 * an image is `<img src={__img0} />`.
 */

/** The remark plugin that keeps the text, added for every collection in source.config.ts. */
export function remarkMarkdownSource() {
  return (_tree: unknown, file: { value: unknown; data: Record<string, unknown> }) => {
    // Fumadocs replaces the frontmatter with blank lines. Keep the first line's indent.
    file.data.markdownSource = String(file.value).replace(/^\s*\n/, "").trimEnd();
  };
}

/** The text of a page from `source` or `blog` in lib/source.ts. */
export function markdownSource(page: { url: string; data: { _exports: Record<string, unknown> } }): string {
  const text = page.data._exports.markdownSource;
  if (typeof text !== "string") throw new Error(`No Markdown source for ${page.url}`);
  return text;
}
