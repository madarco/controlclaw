#!/usr/bin/env node
// `cc-runbook` on an agent box: applies an agent template, and `cc-ensure` does one step by hand
// (apps/saas/docs/features/agent-templates.md). The code is this package; this file is
// only the entry point the build bundles.
import { main } from "./cli-runbook.js";

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    // Not the error's own text: it can hold a path or a value. CC_DEBUG=1 prints it.
    console.error(`cc-runbook stopped with an unexpected error (${error instanceof Error ? error.name : "error"}). Set CC_DEBUG=1 to see it.`);
    if (process.env.CC_DEBUG === "1") console.error(error);
    process.exit(1);
  },
);
