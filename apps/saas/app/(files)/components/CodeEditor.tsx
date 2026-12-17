"use client";

import { useEffect, useRef } from "react";
import { Compartment, EditorState } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  HighlightStyle,
  LanguageDescription,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { tags } from "@lezer/highlight";

/**
 * CodeMirror 6 over one text file. Deliberately basic: line numbers, a language picked from the
 * file name, undo, and nothing else — no autocomplete, no linting, no vim mode.
 *
 * The grammar is loaded on demand from `@codemirror/language-data`, which is why the editor
 * starts as plain text and colours itself a tick later; a file type it does not know simply stays
 * plain. The view is created once per mount and the document is never pushed back into it, so the
 * editor owns the text while it is open and the caret cannot be moved by a re-render.
 */

/**
 * Colours as CSS custom properties rather than literals, defined for both themes below, so the
 * editor follows the console's light/dark switch with no JavaScript and no second view.
 */
const THEME_CSS = `
.cc-cm {
  --cc-cm-comment: #6a737d;
  --cc-cm-keyword: #cf222e;
  --cc-cm-string: #0a3069;
  --cc-cm-number: #0550ae;
  --cc-cm-name: #953800;
  --cc-cm-function: #8250df;
  --cc-cm-type: #116329;
  --cc-cm-invalid: #82071e;
  --cc-cm-selection: rgba(84, 110, 255, 0.18);
}
.dark .cc-cm {
  --cc-cm-comment: #8b949e;
  --cc-cm-keyword: #ff7b72;
  --cc-cm-string: #a5d6ff;
  --cc-cm-number: #79c0ff;
  --cc-cm-name: #ffa657;
  --cc-cm-function: #d2a8ff;
  --cc-cm-type: #7ee787;
  --cc-cm-invalid: #ffa198;
  --cc-cm-selection: rgba(140, 160, 255, 0.28);
}`;

const highlight = HighlightStyle.define([
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "var(--cc-cm-comment)", fontStyle: "italic" },
  { tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.operatorKeyword], color: "var(--cc-cm-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--cc-cm-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--cc-cm-number)" },
  { tag: [tags.variableName, tags.propertyName, tags.attributeName], color: "var(--cc-cm-name)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.labelName], color: "var(--cc-cm-function)" },
  { tag: [tags.typeName, tags.className, tags.tagName, tags.heading], color: "var(--cc-cm-type)" },
  { tag: [tags.link, tags.url], color: "var(--cc-cm-function)", textDecoration: "underline" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.invalid, color: "var(--cc-cm-invalid)" },
]);

/** Everything the editor draws, in the console's own tokens so both themes come for free. */
const theme = EditorView.theme({
  "&": {
    color: "var(--ink)",
    backgroundColor: "transparent",
    fontSize: "12.5px",
  },
  ".cm-content": {
    fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
    padding: "8px 0",
    caretColor: "var(--ink)",
  },
  ".cm-scroller": { lineHeight: "1.6", overflow: "auto", maxHeight: "52vh" },
  "&.cm-focused": { outline: "none" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--ink-2)",
    border: "none",
    borderRight: "1px solid var(--line)",
    paddingRight: "6px",
  },
  ".cm-activeLine": { backgroundColor: "var(--bg-2)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--ink)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--ink)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--cc-cm-selection)",
  },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "var(--brand-soft)",
    outline: "1px solid var(--brand-border)",
  },
});

export function CodeEditor({
  value,
  fileName,
  onChange,
}: {
  /** The text the editor opens with. Later changes to it are ignored; remount to reset. */
  value: string;
  /** Only used to pick a grammar. */
  fileName: string;
  onChange: (next: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  // Held in a ref so the view is built once: rebuilding it on every keystroke would lose the caret.
  const notify = useRef(onChange);
  notify.current = onChange;

  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    const language = new Compartment();
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          highlightSpecialChars(),
          drawSelection(),
          history(),
          indentOnInput(),
          bracketMatching(),
          syntaxHighlighting(highlight),
          language.of([]),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          EditorView.lineWrapping,
          theme,
          EditorView.updateListener.of((update) => {
            if (update.docChanged) notify.current(update.state.doc.toString());
          }),
        ],
      }),
    });

    let cancelled = false;
    const description = LanguageDescription.matchFilename(languages, fileName);
    if (description) {
      void description
        .load()
        .then((support) => {
          if (!cancelled) view.dispatch({ effects: language.reconfigure(support) });
        })
        .catch((error) => {
          // An unknown or unloadable grammar is not worth an error state: plain text is the file.
          console.warn("no CodeMirror grammar for this file", error);
        });
    }

    return () => {
      cancelled = true;
      view.destroy();
    };
    // `value` is the document this view is created with, on purpose: see the prop's comment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileName]);

  return (
    <div className="cc-cm" data-testid="files-code-editor">
      <style>{THEME_CSS}</style>
      <div ref={host} />
    </div>
  );
}
