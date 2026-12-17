"use client";

import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Download, FileQuestion, Loader2, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isMarkdown, languageFor, type Preview } from "../lib/files";
import { MARKDOWN_BODY } from "../lib/markdown-style";
import { BackButton, FileMeta, FileTypeIcon, PaneHeader } from "./FilePane";

/**
 * The right-hand pane: a header with the file's name, size and date, then Markdown rendered, code coloured by extension, images inline, anything
 * else reduced to its size and date with a Download button.
 *
 * Shiki is loaded with a dynamic import, so the ~1 MB of grammars only arrives when someone
 * actually opens a code file, and only the grammars for that language.
 */

/** Shiki's dual-theme output paints light by default; this is what flips it under `.dark`. */
const SHIKI_DARK_CSS = `
.cc-shiki .shiki, .cc-shiki .shiki span { background-color: transparent !important; }
.dark .cc-shiki .shiki, .dark .cc-shiki .shiki span {
  color: var(--shiki-dark) !important;
  font-style: var(--shiki-dark-font-style) !important;
  font-weight: var(--shiki-dark-font-weight) !important;
  text-decoration: var(--shiki-dark-text-decoration) !important;
}`;

function Frame({ children }: { children: React.ReactNode }) {
  return <div className="overflow-auto rounded-[10px] border border-line bg-bg-2 p-4">{children}</div>;
}

function Highlighted({ code, lang }: { code: string; lang: string }) {
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    setFailed(false);
    void (async () => {
      try {
        const { codeToHtml } = await import("shiki");
        const out = await codeToHtml(code, { lang, themes: { light: "github-light", dark: "github-dark" } });
        if (!cancelled) setHtml(out);
      } catch (error) {
        // An unknown grammar is not worth an error state: the plain text below is the fallback.
        console.warn("shiki could not highlight this file", error);
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, lang]);

  if (html && !failed) {
    return (
      <div className="cc-shiki">
        <style>{SHIKI_DARK_CSS}</style>
        <div
          className="[&_pre]:!bg-transparent [&_pre]:text-[12.5px] [&_pre]:leading-[1.6] [&_code]:font-mono"
          // Shiki's output: our own text, tokenised by Shiki into spans. No user HTML survives it.
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
    );
  }
  return (
    <pre className="whitespace-pre-wrap break-words font-mono text-[12.5px] leading-[1.6] text-ink">
      {code}
      {!failed ? <Loader2 className="ml-2 inline h-3 w-3 animate-spin text-ink-2" /> : null}
    </pre>
  );
}

export function FilePreview({
  preview,
  downloadUrl,
  loading,
  error,
  onEdit,
  onBack,
}: {
  preview: Preview | null;
  downloadUrl: string | null;
  loading: boolean;
  error: string | null;
  /** Given only when this person may edit this file: owners and admins, text under 1 MB. */
  onEdit?: () => void;
  /** On a phone the file is a view of its own; this goes back to the folder. */
  onBack?: () => void;
}) {
  const lang = useMemo(() => (preview?.kind === "text" ? languageFor(preview.name) : null), [preview]);

  if (loading || error || !preview) {
    return (
      <div className="flex min-h-[320px] flex-1 flex-col">
        {onBack ? (
          <div className="border-b border-line px-4 py-2 lg:hidden">
            <BackButton onBack={onBack} />
          </div>
        ) : null}
        {loading ? (
          <div className="grid flex-1 place-items-center text-[13.5px] text-ink-2" data-testid="file-preview-loading">
            <Loader2 className="h-4 w-4 animate-spin" aria-label="Opening the file" />
          </div>
        ) : error ? (
          <div className="grid flex-1 place-items-center px-6 text-center text-[13.5px] text-block-fg" data-testid="file-preview-error">
            {error}
          </div>
        ) : (
          <div className="grid flex-1 place-items-center px-6 text-center" data-testid="file-preview-empty">
            <div>
              <FileQuestion className="mx-auto mb-2 h-5 w-5 text-ink-2" aria-hidden />
              <p className="text-[13.5px] text-ink-2">Pick a file on the left to preview it.</p>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="file-preview" data-preview-kind={preview.kind}>
      <PaneHeader name={preview.name} meta={<FileMeta preview={preview} />} onBack={onBack} nameTestId="file-preview-name">
        {onEdit ? (
          <Button size="sm" variant="outline" onClick={onEdit} data-testid="file-preview-edit">
            <Pencil className="h-3.5 w-3.5" />
            Edit
          </Button>
        ) : null}
        {downloadUrl ? (
          <Button asChild size="icon-sm" variant="outline" data-testid="file-preview-download">
            <a href={downloadUrl} download={preview.name} aria-label={`Download ${preview.name}`} title="Download">
              <Download className="h-3.5 w-3.5" />
            </a>
          </Button>
        ) : null}
      </PaneHeader>

      <div className="min-w-0 px-4 py-5 sm:px-7">
        {preview.kind === "text" && isMarkdown(preview.name) ? (
          <div className={MARKDOWN_BODY} data-testid="file-preview-markdown">
            {/* No rehype-raw: the Markdown is a file the agent wrote, so raw HTML in it stays text. */}
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{preview.content}</ReactMarkdown>
          </div>
        ) : null}

        {preview.kind === "text" && !isMarkdown(preview.name) ? (
          <Frame>
            {lang ? (
              <Highlighted code={preview.content} lang={lang} />
            ) : (
              <pre
                className="whitespace-pre-wrap break-words font-mono text-[12.5px] leading-[1.6] text-ink"
                data-testid="file-preview-text"
              >
                {preview.content}
              </pre>
            )}
          </Frame>
        ) : null}

        {preview.kind === "text" && preview.truncated ? (
          <p className="mt-3 text-[12.5px] text-ink-2" data-testid="file-preview-truncated">
            Showing the first 1 MB. Download the file for the rest.
          </p>
        ) : null}

        {preview.kind === "image" ? (
          <Frame>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={preview.url}
              alt={preview.name}
              className="mx-auto max-h-[60vh] max-w-full object-contain"
              data-testid="file-preview-image"
            />
          </Frame>
        ) : null}

        {preview.kind === "binary" ? (
          <div className="rounded-[10px] border border-dashed border-line-2 px-5 py-8 text-center" data-testid="file-preview-binary">
            <FileTypeIcon name={preview.name} className="mx-auto mb-2 h-6 w-6" />
            <p className="mx-auto max-w-[46ch] text-[13.5px] text-ink-2">
              {preview.reason === "too_large"
                ? "This image is too large to show here. Download it to look at it."
                : "There is no preview for this kind of file. Download it to open it on your machine."}
            </p>
            {downloadUrl ? (
              <Button asChild size="sm" variant="outline" className="mt-3">
                <a href={downloadUrl} download={preview.name}>
                  <Download className="h-3.5 w-3.5" />
                  Download
                </a>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
