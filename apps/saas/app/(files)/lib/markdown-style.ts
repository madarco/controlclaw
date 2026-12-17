/**
 * How a Markdown file reads in the Files page's preview: the console's Inter, sans-serif headings,
 * and code blocks on the console's grey panel. The rich editor (`MarkdownEditor`'s CSS) copies these
 * sizes, so pressing Edit does not change how the file looks.
 */
export const MARKDOWN_BODY = [
  "max-w-[760px] text-[14.5px] leading-[1.65] text-ink [overflow-wrap:anywhere]",
  "[&_h1]:mt-6 [&_h1]:mb-2 [&_h1]:text-[22px] [&_h1]:leading-tight [&_h1]:font-semibold [&_h1]:tracking-[-0.02em] [&_h1:first-child]:mt-0",
  "[&_h2]:mt-5 [&_h2]:mb-1.5 [&_h2]:text-[17px] [&_h2]:font-semibold [&_h2]:tracking-[-0.01em] [&_h2:first-child]:mt-0",
  "[&_h3]:mt-4 [&_h3]:mb-1 [&_h3]:text-[15px] [&_h3]:font-semibold [&_h4]:mt-3 [&_h4]:font-semibold",
  "[&_p]:my-2.5 [&_a]:text-brand-ink [&_a]:underline [&_strong]:font-semibold",
  "[&_ul]:my-2.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-1",
  "[&_blockquote]:my-3 [&_blockquote]:border-l-2 [&_blockquote]:border-line-2 [&_blockquote]:pl-3 [&_blockquote]:text-ink-2",
  "[&_hr]:my-5 [&_hr]:border-line",
  "[&_table]:my-3 [&_table]:block [&_table]:w-fit [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:border-collapse [&_table]:text-[13.5px]",
  "[&_th]:border [&_th]:border-line [&_th]:bg-bg-2 [&_th]:px-3 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-semibold",
  "[&_td]:border [&_td]:border-line [&_td]:px-3 [&_td]:py-1.5",
  "[&_code]:font-mono [&_code]:text-[13px] [&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-bg-2 [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-px",
  "[&_pre]:my-3 [&_pre]:overflow-auto [&_pre]:rounded-[10px] [&_pre]:border [&_pre]:border-line [&_pre]:bg-bg-2 [&_pre]:px-3.5 [&_pre]:py-3 [&_pre]:leading-[1.55]",
  "[&_img]:max-w-full",
].join(" ");
