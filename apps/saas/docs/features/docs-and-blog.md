# Docs and blog

The docs (`/docs`) and the blog (`/blog`) are Fumadocs collections in `content/docs` and
`content/blog`. Designs: `theme/Docs.html` (with `theme/v3/docs.css`), `theme/Blog.html` and
`theme/Blog Post.html`.

## The switches

Both are in `lib/docs-enabled.ts`.

- `DOCS_ENABLED` (on): when false, every `/docs` route and `/api/search` is a 404, and the links to
  the docs (home nav, MCP panels) are hidden.
- `BLOG_ENABLED` (on): when false, `/blog` and every post are a 404, and the Blog links (docs top
  bar, site footer) are hidden. To see the blog locally while it is off, start the dev server with
  `BLOG_PREVIEW=1`. A production build ignores `BLOG_PREVIEW` (`lib/blog-preview.ts`).

## What the docs cover

A few short pages for customers, taken from the feature docs and `docs/security-design.md`:

| Page | File |
| --- | --- |
| What is ControlClaw | `content/docs/index.mdx` |
| The firewall | `content/docs/firewall.mdx` |
| Confirmation codes | `content/docs/confirmation-codes.mdx` |
| Channels | `content/docs/channels.mdx` |
| Connect Claude and other MCP apps | `content/docs/mcp.mdx` (linked from the console's MCP panels) |

Write them for people who use ControlClaw: plain short sentences, no internal file or service names,
and no feature that is not shipped. When a feature they describe changes, change the page with it.

Docs pictures are console screens with made-up data, from the site screenshot system
(`docs/site-screenshots.md`): each one is in `docs/site-screenshots.json` with the docs page in
`usedBy`, and is taken again with `shots:site`. Some are the product pages' images
(`public/images/site/`); the rest are in `public/images/docs/<page>/`. In the MDX a picture is a
plain ``, and every one needs alt text. `pnpm test` fails when a docs
page shows an image that is not in the manifest.

## Docs

- Layout: Fumadocs' **notebook** layout with the nav on top (`app/(docs)/docs/layout.tsx`). The top
  bar is our own header slot (`app/(docs)/components/docs-header.tsx`): logo back to the site, the
  site links, search, the theme switch, GitHub and Start a trial. On phones (under 768px) the sidebar
  is a drawer opened from the menu button, and the site links move into it.
- Styling: `app/(docs)/fumadocs.css`, unlayered CSS over Fumadocs' stylesheet, built on the console's
  colour tokens. Light and dark follow the app's theme (the same switch as the console).
- Sidebar: the order and the group headings (`---Start here---`) are in `content/docs/meta.json`. A
  page's `icon:` frontmatter is a lucide icon name (e.g. `BookOpen`, `CircleQuestionMark`).
- MDX: `Callout`, `Cards`/`Card` and `Steps`/`Step` are available without an import
  (`app/(docs)/components/docs-mdx.tsx`). Do not import them from `fumadocs-ui` in a page, or the
  page gets Fumadocs' own look instead of the design.
- Do not start a page with a `# Title`: the title comes from the frontmatter.
- A code block shows a title bar only when it has one: ` ```bash title="Install" `.
- Search: the ⌘K dialog queries `/api/search` (`app/(docs)/api/search/route.ts`), Fumadocs' built-in
  index of the docs. It is public and covers only the docs.

## Blog

- Inside the marketing site's nav and footer, under the homepage's `.hv6` scope; styles in
  `app/(blog)/blog.css`. The marketing site is light only, so the blog is too.
- Frontmatter: `title`, `description`, `author`, `date`, `tags`, and optionally `authorRole`,
  `authorBio` and `image`. The first tag is the post's topic; the topic buttons on `/blog` list every
  tag. Without an `image`, a post shows the design's striped placeholder.
- The newest post is the featured one at the top; "All posts" lists every post. Reading time is
  counted from the post's text.
- Pictures go in `public/images/blog/<slug>/` as WebP, at most 1600px wide, and in a post as a
  `<figure>` with an `<img>` (with `width` and `height`) and a `<figcaption>`. A post's `image` is a
  1200x675 cover; it is also the post's social card (`openGraph`, `twitter`), so keep the screenshot
  in its middle, since the cards and the post crop it to 16:10, 16:9 and 21:9.
- Check every screenshot before it goes in: no customer names, email addresses, phone numbers, ids,
  tokens or codes.
- The first posts are about features from the Status updates changelog in Notion: content rules,
  meetings and agent templates.
