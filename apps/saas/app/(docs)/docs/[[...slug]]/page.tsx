import { markdownSource } from "@/lib/markdown-source";
import { source } from "@/lib/source";
import { DocsPage, DocsBody, DocsDescription, DocsTitle } from "fumadocs-ui/layouts/notebook/page";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { DOCS_ENABLED } from "@/lib/docs-enabled";
import { docsMdxComponents } from "../../components/docs-mdx";
import { CopyMarkdownButton } from "../../components/copy-markdown-button";
import { GITHUB_URL } from "@/lib/site-links";
import { Bug, CircleHelp } from "lucide-react";
import { pageMetadata } from "@/lib/seo";
import { breadcrumbs, JsonLd } from "@/components/json-ld";

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  if (!DOCS_ENABLED) notFound();
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const MDX = page.data.body;
  const markdown = `# ${page.data.title}\n\n${markdownSource(page)}`;

  return (
    <DocsPage
      toc={page.data.toc}
      full={page.data.full}
      tableOfContent={{
        footer: (
          <div className="dc-toc-extra">
            <a href={`${GITHUB_URL}/issues/new`} target="_blank" rel="noopener">
              <Bug aria-hidden="true" />
              Report an issue
            </a>
            <a href="mailto:support@controlclaw.com">
              <CircleHelp aria-hidden="true" />
              Ask a question
            </a>
          </div>
        ),
      }}
    >
      <JsonLd data={breadcrumbs(page.url === "/docs" ? [["Docs", "/docs"]] : [["Docs", "/docs"], [page.data.title, page.url]])} />
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <div className="dc-page-actions">
        <CopyMarkdownButton markdown={markdown} />
      </div>
      <DocsBody>
        <MDX components={docsMdxComponents} />
      </DocsBody>
    </DocsPage>
  );
}

export async function generateStaticParams() {
  if (!DOCS_ENABLED) return [];
  return source.generateParams();
}

export async function generateMetadata(props: { params: Promise<{ slug?: string[] }> }): Promise<Metadata> {
  if (!DOCS_ENABLED) notFound();
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  return pageMetadata({
    title: `${page.data.title} · ControlClaw Docs`,
    absoluteTitle: true,
    description: page.data.description ?? "",
    path: page.url,
    keywords: page.data.keywords,
    image: { url: `/docs-og/${[...page.slugs, "image.png"].join("/")}`, width: 1200, height: 630, alt: page.data.title },
  });
}
