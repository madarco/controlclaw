// ESLint 9 flat config. It carries over what `.eslintrc.json` had: next/core-web-vitals,
// import/recommended + import/typescript, prettier and storybook/recommended, with the same ignores.
//
// tailwindcss/recommended is gone: eslint-plugin-tailwindcss 3.x reads `tailwindcss/resolveConfig`,
// which Tailwind 4 no longer has, so it crashed ESLint on load. The two rules the old config turned
// off (no-custom-classname, classnames-order) were the ones that mattered least.
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import importPlugin from "eslint-plugin-import";
import prettier from "eslint-config-prettier/flat";
import { configs as storybookConfigs } from "eslint-plugin-storybook";

// The `next` block: it registers the plugins (import, react-hooks, …) for these files.
const nextImportConfig = nextVitals.find((config) => config.plugins?.import);

export default defineConfig([
  globalIgnores([
    "**/components/ui/**",
    "**/*.md",
    ".next/**",
    ".source/**",
    "out/**",
    "dist-box/**",
    "public/**",
    "playwright-report/**",
    "test-results/**",
    "next-env.d.ts",
  ]),
  ...nextVitals,
  // eslint-config-next already registers the `import` plugin, and flat config refuses a second copy
  // under the same name, so its instance is reused and only the presets' rules and settings are taken.
  {
    files: nextImportConfig.files,
    plugins: { import: nextImportConfig.plugins.import },
    rules: {
      ...importPlugin.flatConfigs.recommended.rules,
      ...importPlugin.flatConfigs.typescript.rules,
    },
    settings: {
      ...importPlugin.flatConfigs.typescript.settings,
      "import/resolver": {
        typescript: { alwaysTryTypes: true, project: "./tsconfig.json" },
      },
    },
  },
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    rules: {
      // tsc already checks every namespace member, and this rule cannot see the ones @sentry/nextjs
      // re-exports conditionally (replayIntegration, captureRouterTransitionStart).
      "import/namespace": "off",
    },
  },
  {
    // New in eslint-plugin-react-hooks 7 (the React Compiler rules), which Next 16's config turns
    // on; the old config never had them. Warnings until the ~35 places they flag are looked at one
    // by one — most are a setState in an effect that resets a dialog when it opens.
    files: nextImportConfig.files,
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/immutability": "warn",
      "react-hooks/static-components": "warn",
      "react-hooks/error-boundaries": "warn",
    },
  },
  ...storybookConfigs["flat/recommended"],
  prettier,
]);
