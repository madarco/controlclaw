#!/usr/bin/env node
/**
 * Run by the console image's build (apps/saas/Dockerfile) at the root of its context: refuses a
 * context that still has a private path of the cloud build, or a slot that does not point at the
 * open implementation (docs/plans/oss-fleet-seam.md). The image must be the open source edition.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXCLUDED, NOT_PUBLISHED, SEAMS, privatePathsIn, render } from "../scripts/edition.mjs";

const app = "apps/saas";
const found = privatePathsIn(app);
const stale = SEAMS.filter((s) => readFileSync(join(app, "lib/edition", s.slot), "utf8") !== render(s, false)).map((s) => s.slot);
if (found.length || stale.length) {
  if (found.length) console.error(`private paths in the build context: ${found.join(", ")}`);
  if (stale.length) console.error(`slots not in their open form: ${stale.join(", ")}`);
  console.error("Build the console image with scripts/console-image/build.sh, which removes them.");
  process.exit(1);
}
console.log(`open edition: none of the ${EXCLUDED.length} private paths and ${NOT_PUBLISHED.length} unpublished ones, ${SEAMS.length} slots open`);
