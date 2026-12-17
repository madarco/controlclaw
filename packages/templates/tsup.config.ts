import { defineConfig } from "tsup";

/**
 * `dist/cc-runbook.js`, the template runner the Ansible role puts on an agent box's PATH as
 * `cc-runbook` and `cc-ensure` (scripts/deploy-vm-agent.sh builds it with `pnpm --filter @controlclaw/templates build:runbook` and stages it). A box runs it with the system
 * Node and no npm install, so every dependency is bundled; the banner gives the ESM bundle the
 * `require`, `__filename` and `__dirname` CommonJS dependencies read.
 */
export default defineConfig({
  entry: { "cc-runbook": "src/cc-runbook-bin.ts" },
  format: ["esm"],
  target: "node22",
  clean: true,
  noExternal: [/.*/],
  splitting: false,
  banner: { js: 'import { createRequire as __ccCreateRequire } from "node:module"; import { fileURLToPath as __ccFileURLToPath } from "node:url"; import { dirname as __ccDirname } from "node:path"; const require = __ccCreateRequire(import.meta.url); const __filename = __ccFileURLToPath(import.meta.url); const __dirname = __ccDirname(__filename);' },
});
