"use client";

import ReactMarkdown from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";

/**
 * Markdown from somewhere the console does not trust (a skill someone uploaded, an AI model's answer),
 * rendered for reading:
 * - no `rehype-raw`: HTML in the text is shown as the text it is, and `rehype-sanitize` drops anything
 *   else that is not plain Markdown;
 * - a link goes only to an `http`, `https` or `mailto` address, in a new tab, `rel="noopener noreferrer nofollow"`;
 * - an image is never loaded (a picture's address would tell its server who opened the page): its
 *   words and its address are shown instead.
 */

const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

/** The console's prose: headings, lists, code, tables, in the console's tokens. */
export const MARKDOWN_PROSE =
  "max-w-none text-[13.5px] leading-[1.7] text-ink [overflow-wrap:anywhere] [&_a]:text-brand-ink [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-line [&_blockquote]:pl-3 [&_blockquote]:text-ink-2 [&_code]:font-mono [&_code]:text-[12.5px] [&_h1]:mb-2 [&_h1]:mt-4 [&_h1]:text-[17px] [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:text-[15px] [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:mt-3 [&_h3]:font-semibold [&_li]:my-1 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_pre]:overflow-auto [&_pre]:rounded-[8px] [&_pre]:bg-bg-2 [&_pre]:p-3 [&_table]:block [&_table]:overflow-x-auto [&_table]:text-[12.5px] [&_td]:border [&_td]:border-line [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-line [&_th]:bg-bg-2 [&_th]:px-2 [&_th]:py-1 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0";

export function SafeMarkdown({ text, className, "data-testid": testId }: { text: string; className?: string; "data-testid"?: string }) {
  return (
    <div className={cn(MARKDOWN_PROSE, className)} data-testid={testId}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={{
          a: ({ href, children }) =>
            href && SAFE_LINK.test(href) ? (
              <a href={href} target="_blank" rel="noopener noreferrer nofollow">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
          img: ({ alt, src }) => (
            <span className="text-ink-2" data-testid="markdown-image">
              [picture{alt ? `: ${alt}` : ""}
              {typeof src === "string" && src ? ` (${src})` : ""}, not loaded]
            </span>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
