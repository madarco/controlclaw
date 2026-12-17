import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import config, { docs, blog } from "@/source.config";
import { markdownSource, remarkMarkdownSource } from "./markdown-source";

const APP = join(import.meta.dirname, "..");

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(e.name) && !e.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

test("no page calls getText, which reads the .mdx file from disk", () => {
  const calls = ["app", "lib", "components"]
    .flatMap((dir) => sources(join(APP, dir)))
    .filter((file) => /\bgetText\b/.test(readFileSync(file, "utf8")))
    .map((file) => file.slice(APP.length + 1))
    .filter((file) => file !== "lib/markdown-source.ts"); // its comment explains why
  assert.deepEqual(calls, [], "use markdownSource() from lib/markdown-source.ts");
});

test("every collection keeps each page's Markdown in the bundle", () => {
  const options = config.mdxOptions as { remarkPlugins?: unknown[]; valueToExport?: string[] } | undefined;
  assert.ok(options?.remarkPlugins?.includes(remarkMarkdownSource), "no remarkMarkdownSource");
  assert.ok(options?.valueToExport?.includes("markdownSource"), "markdownSource not exported");
  // A collection with its own mdxOptions skips the global ones (and Fumadocs' preset with them).
  for (const [name, collection] of [
    ["docs", docs],
    ["blog", blog],
  ] as const) {
    assert.equal(collection.mdxOptions, undefined, `${name} has its own mdxOptions`);
  }
});

test("the plugin keeps the text as written, and markdownSource reads it back", () => {
  // Fumadocs hands the compiler the frontmatter as blank lines.
  const file = { value: "\n\n\nHello **world**.\n\n![A picture](/images/a.webp)\n", data: {} as Record<string, unknown> };
  remarkMarkdownSource()(null, file);
  const text = "Hello **world**.\n\n![A picture](/images/a.webp)";
  assert.equal(file.data.markdownSource, text);
  assert.equal(markdownSource({ url: "/docs/a", data: { _exports: { markdownSource: text } } }), text);
  assert.throws(() => markdownSource({ url: "/docs/b", data: { _exports: {} } }), /\/docs\/b/);

  // An indented code block as the first block stays a code block.
  const code = { value: "\n\n    pnpm install\n", data: {} as Record<string, unknown> };
  remarkMarkdownSource()(null, code);
  assert.equal(code.data.markdownSource, "    pnpm install");
});
