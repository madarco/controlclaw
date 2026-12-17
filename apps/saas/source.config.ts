import {
  defineConfig,
  defineDocs,
  defineCollections,
  frontmatterSchema,
} from "fumadocs-mdx/config";
import { z } from "zod";
import { remarkMarkdownSource } from "./lib/markdown-source";

// Every page's Markdown as written, exported as `markdownSource`: see lib/markdown-source.ts.
export default defineConfig({
  mdxOptions: { remarkPlugins: [remarkMarkdownSource], valueToExport: ["markdownSource"] },
});

// Documentation collection - exports { docs, meta }
export const { docs, meta } = defineDocs({
  dir: "content/docs",
  docs: {
    schema: frontmatterSchema.extend({
      /** A few search terms for the page's `<meta name="keywords">`. */
      keywords: z.array(z.string()).optional(),
    }),
  },
});

// Blog posts collection with extended schema
export const blog = defineCollections({
  type: "doc",
  dir: "content/blog",
  schema: frontmatterSchema.extend({
    author: z.string(),
    /** Shown under the author's name, e.g. "Founder". */
    authorRole: z.string().optional(),
    /** The author box at the end of the post. */
    authorBio: z.string().optional(),
    date: z.string().date().or(z.date()),
    /** The first tag is the post's topic (the filter on /blog and the label on its card). */
    tags: z.array(z.string()).optional(),
    image: z.string().optional(),
    /** A few search terms for `<meta name="keywords">`; the tags when there are none. */
    keywords: z.array(z.string()).optional(),
  }),
});
