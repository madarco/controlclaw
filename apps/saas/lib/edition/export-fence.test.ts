import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The firewall's export takes only files on standalone/oss/published.json (and pictures on
 * pictures.json): a new, moved or renamed file under its paths fails here, in its own PR, instead of
 * stopping a release (REVIEW-908c, finding 2). `published.py check-repo` works on this checkout: no
 * Java, no Copybara. The public repo has no standalone/oss tooling, so it skips there.
 */
const SCRIPT = join(import.meta.dirname, "../../../../standalone/oss/published.py");

test("every file the firewall's export takes is on the published-files list", { skip: !existsSync(SCRIPT) && "no standalone/oss here" }, () => {
  const r = spawnSync("python3", [SCRIPT, "check-repo"], { encoding: "utf8" });
  assert.equal(r.error, undefined, `python3 is needed: ${r.error?.message}`);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
});
