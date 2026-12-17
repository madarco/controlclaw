/**
 * `@codemirror/language-data` for the box bundle (scripts/build-box-files.mjs aliases it here).
 * The full list is ~150 grammars and ~10 MB once split, copied onto every box. An agent's workspace
 * is Markdown, JSON, YAML, scripts and a little web code, so the box ships those; anything else
 * opens as plain text, which is still editable. The console keeps the full list.
 */
import { LanguageDescription } from "@codemirror/language";

export const languages: LanguageDescription[] = [
  LanguageDescription.of({ name: "JavaScript", alias: ["js", "mjs", "cjs"], extensions: ["js", "mjs", "cjs", "jsx"], load: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }) }),
  LanguageDescription.of({ name: "TypeScript", alias: ["ts"], extensions: ["ts", "mts", "cts", "tsx"], load: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }) }),
  LanguageDescription.of({ name: "JSON", alias: ["json5"], extensions: ["json", "json5", "jsonl", "map"], load: async () => (await import("@codemirror/lang-json")).json() }),
  LanguageDescription.of({ name: "Markdown", extensions: ["md", "markdown", "mdx"], load: async () => (await import("@codemirror/lang-markdown")).markdown() }),
  LanguageDescription.of({ name: "Python", alias: ["py"], extensions: ["py", "pyw"], load: async () => (await import("@codemirror/lang-python")).python() }),
  LanguageDescription.of({ name: "YAML", extensions: ["yaml", "yml"], load: async () => (await import("@codemirror/lang-yaml")).yaml() }),
  LanguageDescription.of({ name: "HTML", extensions: ["html", "htm"], load: async () => (await import("@codemirror/lang-html")).html() }),
  LanguageDescription.of({ name: "CSS", extensions: ["css"], load: async () => (await import("@codemirror/lang-css")).css() }),
  LanguageDescription.of({ name: "SQL", extensions: ["sql"], load: async () => (await import("@codemirror/lang-sql")).sql() }),
  LanguageDescription.of({ name: "XML", extensions: ["xml", "svg", "plist"], load: async () => (await import("@codemirror/lang-xml")).xml() }),
  LanguageDescription.of({
    name: "Shell",
    alias: ["bash", "sh", "zsh"],
    extensions: ["sh", "bash", "zsh"],
    filename: /^(\.bashrc|\.profile|\.zshrc)$/,
    load: async () => {
      const [{ LanguageSupport, StreamLanguage }, { shell }] = await Promise.all([import("@codemirror/language"), import("@codemirror/legacy-modes/mode/shell")]);
      return new LanguageSupport(StreamLanguage.define(shell));
    },
  }),
];
