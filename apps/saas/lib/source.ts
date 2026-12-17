import { createElement } from "react";
import { icons } from "lucide-react";
import { docs, meta, blog as blogPosts } from "@/.source/server";
import { toFumadocsSource } from "fumadocs-mdx/runtime/server";
import { loader } from "fumadocs-core/source";

export const source = loader({
  baseUrl: "/docs",
  source: toFumadocsSource(docs, meta),
  // A page's `icon:` frontmatter is a lucide icon name (e.g. `BookOpen`), shown in the sidebar.
  icon(name) {
    if (name && name in icons) return createElement(icons[name as keyof typeof icons]);
  },
});

export const blog = loader({
  baseUrl: "/blog",
  source: toFumadocsSource(blogPosts, []),
});
