/** Which favicon every page gets: the filled shield in the cloud, the outlined one on a self-hosted console or a build without the website. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { HAS_WEBSITE } from "@/lib/edition/site.website";
import { appIcons, CONSOLE_ICONS, SITE_ICONS } from "./favicons";

test("the cloud build, not self-hosted, uses the filled shield", () => {
  assert.equal(appIcons(true, {}), SITE_ICONS);
  // SELF_HOSTED is ignored on Vercel production.
  assert.equal(appIcons(true, { VERCEL_ENV: "production", SELF_HOSTED: "true" }), SITE_ICONS);
});

test("a self-hosted console uses the outlined shield", () => {
  assert.equal(appIcons(true, { SELF_HOSTED: "true" }), CONSOLE_ICONS);
});

test("a build without the website (the open edition) uses the outlined shield", () => {
  assert.equal(appIcons(false, {}), CONSOLE_ICONS);
  assert.equal(appIcons(false, { SELF_HOSTED: "true" }), CONSOLE_ICONS);
});

test("the defaults read this build's edition and environment", () => {
  const saved = process.env.SELF_HOSTED;
  delete process.env.SELF_HOSTED;
  try {
    assert.equal(appIcons(), HAS_WEBSITE ? SITE_ICONS : CONSOLE_ICONS);
  } finally {
    if (saved !== undefined) process.env.SELF_HOSTED = saved;
  }
});
