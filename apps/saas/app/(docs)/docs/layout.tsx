import { DocsLayout } from "fumadocs-ui/layouts/notebook";
import { RootProvider } from "fumadocs-ui/provider/next";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { DOCS_ENABLED } from "@/lib/docs-enabled";
import { blogVisible } from "@/lib/blog-preview";
import { source } from "@/lib/source";
import { DocsHeader } from "../components/docs-header";
import "../fumadocs.css";

/**
 * The docs shell (theme/Docs.html): Fumadocs' notebook layout with the nav on top. The top bar is
 * our own header slot; the sidebar, drawer, search and table of contents are Fumadocs', restyled in
 * fumadocs.css. The links in `links` are the ones the header shows next to the logo.
 */
export default function Layout({ children }: { children: ReactNode }) {
  // The switch is in lib/docs-enabled.ts: while it is off, every /docs route is a 404.
  if (!DOCS_ENABLED) notFound();
  return (
    // The app's ThemeProvider already runs next-themes (the console's light/dark switch), so the
    // docs follow it instead of starting a second one.
    <RootProvider theme={{ enabled: false }} search={{ options: { api: "/api/search" } }}>
      <DocsLayout
        tree={source.pageTree}
        nav={{ mode: "top" }}
        links={[
          { text: "Docs", url: "/docs", active: "nested-url" },
          { text: "Product", url: "/#console", active: "none" },
          { text: "Security", url: "/#security", active: "none" },
          ...(blogVisible() ? [{ text: "Blog", url: "/blog", active: "nested-url" as const }] : []),
        ]}
        sidebar={{ collapsible: false }}
        slots={{ header: DocsHeader }}
        containerProps={{
          className: "cc-docs",
          // Fumadocs' top-nav grid puts the header over the middle three columns only; here it spans
          // the whole row, so its bottom border runs edge to edge like the marketing nav's.
          style: {
            gridTemplate: `"header header header header header"
"sidebar sidebar toc-popover toc-popover ."
"sidebar sidebar main toc ." 1fr / minmax(min-content, 1fr) var(--fd-sidebar-col) minmax(0, calc(var(--fd-layout-width, 97rem) - var(--fd-sidebar-col) - var(--fd-toc-width))) var(--fd-toc-width) minmax(min-content, 1fr)`,
          },
        }}
      >
        {children}
      </DocsLayout>
    </RootProvider>
  );
}
