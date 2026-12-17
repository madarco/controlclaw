/**
 * `shiki` for the box bundle (scripts/build-box-files.mjs aliases it here). The full bundle carries
 * every grammar and theme Shiki has; the preview only ever asks for what `languageFor` returns
 * (lib/files.ts) and two themes, so the box ships those, on the JavaScript regex engine rather than
 * the Oniguruma wasm. Same `codeToHtml` the preview calls; an unlisted language throws, and the
 * preview already falls back to plain text for that.
 */
import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

const LANGS = {
  bash: () => import("shiki/langs/bash.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  dotenv: () => import("shiki/langs/dotenv.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
} as const;

let highlighter: Promise<HighlighterCore> | null = null;

export async function codeToHtml(code: string, opts: { lang: string; themes: { light: string; dark: string } }): Promise<string> {
  const load = LANGS[opts.lang as keyof typeof LANGS];
  if (!load) throw new Error(`no grammar for ${opts.lang} in the box build`);
  highlighter ??= createHighlighterCore({
    themes: [import("shiki/themes/github-light.mjs"), import("shiki/themes/github-dark.mjs")],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  });
  const h = await highlighter;
  if (!h.getLoadedLanguages().includes(opts.lang)) await h.loadLanguage(await load());
  return h.codeToHtml(code, { lang: opts.lang, themes: opts.themes });
}
