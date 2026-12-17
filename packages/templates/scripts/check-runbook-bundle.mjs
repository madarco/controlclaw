// Run by `pnpm --filter @controlclaw/templates build:runbook`, after tsup: dist/cc-runbook.js must run on its own, with
// no node_modules next to it, as it does on an agent box.
import { mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const temp = mkdtempSync(`${tmpdir()}/cc-runbook-bundle-`);
try {
  copyFileSync(new URL("../dist/cc-runbook.js", import.meta.url), `${temp}/cc-runbook.mjs`);
  const help = spawnSync(process.execPath, [`${temp}/cc-runbook.mjs`, "--help"], { cwd: temp, encoding: "utf8", timeout: 10_000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /cc-runbook run/);
  const ensure = spawnSync(process.execPath, [`${temp}/cc-runbook.mjs`, "ensure", "line", "file=conf", "match=^a", "line=a=1"], {
    cwd: temp,
    env: { ...process.env, HOME: temp, KEYS_DIR: `${temp}/absent` },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(ensure.status, 0, ensure.stderr);
  console.log("cc-runbook: isolated bundle runs");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
