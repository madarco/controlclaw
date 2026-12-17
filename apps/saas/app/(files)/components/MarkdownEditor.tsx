"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";

/**
 * Markdown, edited as the thing it renders to rather than as its source: `@milkdown/crepe`, the
 * batteries-included Milkdown editor. It is not a React component — it takes a DOM node and owns
 * what is inside it — so it is built in an effect and torn down with the pane. That also keeps it
 * away from React 19's rendering entirely, which is why it needs no React binding.
 *
 * What comes back out is `crepe.getMarkdown()`, i.e. Milkdown's serialiser, not the bytes that
 * went in. A file it round-trips can come back with its list markers or blank lines normalised
 * even where nobody touched them; the Source toggle above is the way out of that.
 */

/**
 * Crepe paints its own surface, a serif heading font and its own code block; these put it on the
 * console's tokens and type, with the same sizes and code block as the preview
 * (`lib/markdown-style.ts`), so pressing Edit does not change how the file looks. On `.milkdown`
 * itself, where Crepe sets its variables, or they would win over inherited ones.
 */
const CREPE_CSS = `
.cc-crepe .milkdown {
  --crepe-color-background: var(--surface);
  --crepe-color-on-background: var(--ink);
  --crepe-color-surface: var(--bg-2);
  --crepe-color-surface-low: var(--bg-2);
  --crepe-color-on-surface: var(--ink);
  --crepe-color-on-surface-variant: var(--ink-2);
  --crepe-color-outline: var(--line-2);
  --crepe-color-primary: var(--brand);
  --crepe-color-secondary: var(--brand-soft);
  --crepe-color-on-secondary: var(--ink);
  --crepe-color-inverse: var(--ink);
  --crepe-color-on-inverse: var(--surface);
  --crepe-color-inline-code: var(--ink);
  --crepe-color-error: var(--block-fg);
  --crepe-color-hover: var(--bg-2);
  --crepe-color-selected: var(--brand-soft);
  --crepe-color-inline-area: var(--line);
  --crepe-font-title: inherit;
  --crepe-font-default: inherit;
  --crepe-font-code: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  --crepe-base-font-size: 14.5px;
  background: transparent;
  color: var(--ink);
  font-family: inherit;
  font-size: 14.5px;
  line-height: 1.65;
}
.cc-crepe .milkdown .ProseMirror {
  padding: 4px 2px;
  max-height: 62vh;
  overflow: auto;
}
.cc-crepe .milkdown .ProseMirror:focus-visible { outline: none; }
.cc-crepe .milkdown .ProseMirror h1,
.cc-crepe .milkdown .ProseMirror h2,
.cc-crepe .milkdown .ProseMirror h3,
.cc-crepe .milkdown .ProseMirror h4,
.cc-crepe .milkdown .ProseMirror h5,
.cc-crepe .milkdown .ProseMirror h6 { font-family: inherit; font-weight: 600; padding: 0; line-height: 1.3; }
.cc-crepe .milkdown .ProseMirror h1 { font-size: 22px; letter-spacing: -0.02em; margin: 24px 0 8px; }
.cc-crepe .milkdown .ProseMirror h2 { font-size: 17px; letter-spacing: -0.01em; margin: 20px 0 6px; }
.cc-crepe .milkdown .ProseMirror h3 { font-size: 15px; margin: 16px 0 4px; }
.cc-crepe .milkdown .ProseMirror h4,
.cc-crepe .milkdown .ProseMirror h5,
.cc-crepe .milkdown .ProseMirror h6 { font-size: 14.5px; margin: 12px 0 4px; }
.cc-crepe .milkdown .ProseMirror > :first-child { margin-top: 0; }
.cc-crepe .milkdown .ProseMirror p { line-height: 1.65; padding: 3px 0; }
.cc-crepe .milkdown .ProseMirror a { color: var(--brand-ink); }
.cc-crepe .milkdown .ProseMirror code { font-family: var(--crepe-font-code); font-size: 13px; background: var(--bg-2); color: var(--ink); }
.cc-crepe .milkdown .ProseMirror blockquote::before { background: var(--line-2); }
.cc-crepe .milkdown .ProseMirror blockquote { color: var(--ink-2); padding-left: 14px; }
.cc-crepe .milkdown .ProseMirror hr { background-color: var(--line); }
.cc-crepe .milkdown table td, .cc-crepe .milkdown table th { border-color: var(--line); }
.cc-crepe .milkdown table th { background: var(--bg-2); font-weight: 600; }
.cc-crepe .milkdown .milkdown-code-block {
  margin: 12px 0;
  padding: 10px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--bg-2);
}
.cc-crepe .milkdown .milkdown-code-block .cm-editor,
.cc-crepe .milkdown .milkdown-code-block .cm-gutters { background: transparent; }
.cc-crepe .milkdown .milkdown-code-block .cm-gutters { display: none; }
.cc-crepe .milkdown .milkdown-code-block .cm-content,
.cc-crepe .milkdown .milkdown-code-block .cm-line { font-family: var(--crepe-font-code); font-size: 13px; line-height: 1.55; color: var(--ink); }
.cc-crepe .milkdown .milkdown-code-block .cm-activeLine { background: transparent; }
.cc-crepe .milkdown .milkdown-code-block .cm-content * { color: inherit !important; }
.cc-crepe .milkdown .milkdown-code-block .tools { position: absolute; top: 4px; right: 6px; margin: 0; z-index: 1; }
`;

export function MarkdownEditor({
  value,
  onChange,
  onReady,
}: {
  /** The markdown the editor opens with. Later changes are ignored; remount to reset. */
  value: string;
  onChange: (next: string) => void;
  /**
   * What `value` serialises back to once it has been through the editor. Parsing and serialising
   * is not the identity — a file can come back with its list markers or blank lines tidied — so
   * this, not `value`, is what "unchanged" means while this editor is open.
   */
  onReady?: (markdown: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const notify = useRef(onChange);
  notify.current = onChange;
  const announce = useRef(onReady);
  announce.current = onReady;
  const initial = useRef(value);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    let crepe: { destroy: () => Promise<unknown> } | null = null;
    let cancelled = false;

    void (async () => {
      try {
        // Dynamic: Milkdown and ProseMirror are a large chunk, and nobody who only reads files
        // should have to download it.
        const { Crepe } = await import("@milkdown/crepe");
        if (cancelled) return;
        const editor = new Crepe({ root: parent, defaultValue: initial.current });
        editor.on((api) => {
          api.markdownUpdated((_ctx, markdown) => notify.current(markdown));
        });
        await editor.create();
        if (cancelled) {
          void editor.destroy();
          return;
        }
        crepe = editor;
        announce.current?.(editor.getMarkdown());
        setReady(true);
      } catch (error) {
        console.error("the markdown editor could not start", error);
        if (!cancelled) setFailed(true);
      }
    })();

    return () => {
      cancelled = true;
      void crepe?.destroy();
    };
  }, []);

  if (failed) {
    return (
      <p className="text-[13px] text-block" data-testid="files-markdown-editor-failed">
        Couldn’t open the rich editor. Switch to Source to edit the Markdown.
      </p>
    );
  }

  return (
    <div className="cc-crepe" data-testid="files-markdown-editor" data-ready={ready ? "1" : "0"}>
      <style>{CREPE_CSS}</style>
      {!ready ? (
        <div className="flex items-center gap-2 py-6 text-[13px] text-ink-2">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          Opening the editor…
        </div>
      ) : null}
      <div ref={host} className={ready ? undefined : "hidden"} />
    </div>
  );
}
