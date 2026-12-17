/**
 * The switch for the Fumadocs docs at /docs.
 *
 * On: the pages in content/docs are served, and the links to them (the home nav, the docs and
 * blog nav, "How to connect an app" in the MCP panels) show. Set it to false to make every /docs
 * route a 404 and hide those links; the content and the Fumadocs setup stay in the repo.
 */
export const DOCS_ENABLED = true;

/**
 * The switch for the blog at /blog. Off, every /blog route is a 404 and the Blog links are hidden;
 * `BLOG_PREVIEW=1` shows it anyway in development (lib/blog-preview.ts).
 */
export const BLOG_ENABLED = true;
