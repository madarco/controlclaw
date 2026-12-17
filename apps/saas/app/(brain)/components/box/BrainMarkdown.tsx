"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { kindOfSlug } from "../../lib/brain-kinds";
import { linkWikilinks, slugFromHash } from "../../lib/brain-markdown";
import { kindStyle, pageHref } from "./kind-bits";

/** A `[[link]]` in a page, as a pill in its kind's colour (guessed from its folder); any other link as it was. */
function WikiLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  const slug = href?.startsWith("#") ? slugFromHash(href) : null;
  if (!slug) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className="text-brand-ink underline">
        {children}
      </a>
    );
  }
  return (
    <a
      href={pageHref(slug)}
      style={kindStyle(kindOfSlug(slug))}
      className="rounded-[6px] bg-[color-mix(in_oklch,var(--c)_12%,var(--surface))] px-1.5 py-px font-medium whitespace-nowrap text-[color-mix(in_oklch,var(--c)_55%,var(--ink))] no-underline shadow-[inset_0_-1px_0_color-mix(in_oklch,var(--c)_35%,transparent)] hover:bg-[color-mix(in_oklch,var(--c)_20%,var(--surface))]"
    >
      {children}
    </a>
  );
}

const INLINE = { a: WikiLink, p: ({ children }: { children?: React.ReactNode }) => <>{children}</> };

/**
 * Markdown with `[[links]]` as kind pills. Raw HTML is left out (`skipHtml`): the page is text agents
 * wrote, and GBrain's own markers (`<!--- gbrain:facts:begin -->`) are not for people.
 */
export function BrainMarkdown({ children, inline = false }: { children: string; inline?: boolean }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={inline ? INLINE : { a: WikiLink }}>
      {linkWikilinks(children)}
    </ReactMarkdown>
  );
}

