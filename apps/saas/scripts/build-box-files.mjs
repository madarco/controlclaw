#!/usr/bin/env node
/**
 * Build the file explorer the box serves at /__cc/files (app/(files)/box/main.tsx), the log
 * viewer it serves at /__cc/logs (app/(agents)/box/logs-main.tsx) and the phone call history it
 * serves at /__cc/phone (app/(phone)/box/phone-main.tsx), and the pages a brain serves at /__cc/brain
 * (app/(brain)/box/brain-main.tsx), into apps/saas/dist-box/files-ui/.
 * scripts/deploy-vm-agent.sh runs this and copies the folder into controlclaw-ansible, which puts it
 * next to the Rust vm-agent on every agent box (/opt/controlclaw/agent/dist/files-ui).
 *
 * JS: esbuild, with `@/` mapped to this app and `next/dynamic` to a React.lazy shim, split so the
 * two editors load only when a file is opened for editing. CSS: the console's own globals through
 * Tailwind's PostCSS plugin, scanning only the explorer and the UI components it uses, plus the
 * page shell the agent and the firewall share (packages/cc-shell), whose markup uses the same
 * classes. Inter, the console's font, is copied next to the CSS: the box loads nothing from
 * elsewhere.
 */
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, rm, writeFile, readdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(APP, "dist-box/files-ui");
const BOX = join(APP, "app/(files)/box");

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

await build({
  entryPoints: { app: join(BOX, "main.tsx"), logs: join(APP, "app/(agents)/box/logs-main.tsx"), phone: join(APP, "app/(phone)/box/phone-main.tsx"), meetings: join(APP, "app/(meetings)/box/meetings-main.tsx"), brain: join(APP, "app/(brain)/box/brain-main.tsx") },
  outdir: OUT,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  jsx: "automatic",
  legalComments: "none",
  chunkNames: "chunk-[hash]",
  assetNames: "asset-[hash]",
  // KaTeX (inside the Markdown editor) ships each font three times. Every browser we support reads
  // woff2, so that one is copied next to the bundle and the woff/ttf fallbacks are dropped.
  loader: { ".woff2": "file", ".woff": "empty", ".ttf": "empty", ".svg": "dataurl", ".png": "dataurl" },
  alias: { "@": APP },
  plugins: [
    {
      // Exact names only: an esbuild `alias` also rewrites subpaths, and the shiki shim itself
      // imports `shiki/core`.
      name: "box-shims",
      setup(b) {
        const shims = {
          "next/dynamic": "next-dynamic-shim.tsx",
          "@codemirror/language-data": "language-data-shim.ts",
          shiki: "shiki-shim.ts",
        };
        const exact = new RegExp(`^(${Object.keys(shims).map((k) => k.replace(/[/.@-]/g, "\\$&")).join("|")})$`);
        b.onResolve({ filter: exact }, (args) => ({ path: join(BOX, shims[args.path]) }));
        // box.css is Tailwind source, not plain CSS: it is built below and must not be bundled raw.
        b.onResolve({ filter: /box\.css$/ }, () => ({ path: "box.css", external: true, sideEffects: false }));
      },
    },
  ],
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});

// esbuild left `import "box.css"` in the entries as an external; drop it, the pages link the CSS.
for (const name of ["app.js", "logs.js", "phone.js", "meetings.js", "brain.js"]) {
  const entry = join(OUT, name);
  await writeFile(entry, (await readFile(entry, "utf8")).replace(/import"box\.css";?/g, ""));
}

const from = join(BOX, "box.css");
const css = await postcss([tailwind({ base: join(APP, "app/(files)"), optimize: { minify: true } })]).process(
  `@source "../../../../../packages/console-ui/src/ui";\n@source "../../../../../packages/console-ui/src/kit/console-ui.tsx";\n@source "../../../../../packages/console-ui/src/kit/charts.tsx";\n@source "../../../../../packages/console-ui/src/kit/box-kit.tsx";\n@source "../../(agents)/components/AgentLogs.tsx";\n@source "../../(agents)/components/box-kit";\n@source "../../(agents)/box";\n@source "../../(phone)/components/PhoneCallHistory.tsx";\n@source "../../(phone)/box";\n@source "../../(meetings)/components/box";\n@source "../../(meetings)/box";\n@source "../../(brain)/components/box";\n@source "../../(brain)/box";\n@source "../../../../../packages/cc-shell/src/index.ts";\n@source "../../../../../rust/bins/vm-agent/src/boxside/pages/screen.html";\n@source "../../../../../rust/bins/vm-agent/src/boxside/pages/screen.js";\n@source "../../../../../rust/bins/vm-agent/src/boxside/pages/whatsapp.html";\n@source "../../../../../rust/bins/vm-agent/src/boxside/pages/whatsapp.js";\n${await readFile(from, "utf8")}`,
  { from },
);
// Inter, latin, one variable file for every weight. Named by its hash so it is cached for good.
// The console's next/font variables are set here too: an undefined one inside a font-family list
// voids the whole declaration, so `font-mono` text (the log, the file paths) fell back to Inter.
const inter = await readFile(createRequire(import.meta.url).resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"));
const interFile = `asset-inter-${createHash("sha256").update(inter).digest("hex").slice(0, 12)}.woff2`;
await writeFile(join(OUT, interFile), inter);
const fontFace = `@font-face{font-family:"Inter Variable";font-style:normal;font-display:swap;font-weight:100 900;src:url(${interFile}) format("woff2")}:root{--font-inter:"Inter Variable";--font-jetbrains-mono:ui-monospace;--font-instrument-serif:Georgia}`;
await writeFile(join(OUT, "tw.css"), fontFace + css.css);

let total = 0;
for (const f of await readdir(OUT)) total += (await stat(join(OUT, f))).size;
console.log(`files-ui: ${(await readdir(OUT)).length} files, ${(total / 1024).toFixed(0)} KiB → ${OUT}`);
