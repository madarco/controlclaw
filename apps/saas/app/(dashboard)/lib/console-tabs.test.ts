import test from "node:test";
import assert from "node:assert/strict";
import { FIREWALL_TAB_ANCHORS, tabForHash } from "./console-tabs";

const tabs = ["overview", "settings", "codes"];

test("a tab's own id opens it", () => {
  assert.equal(tabForHash("#settings", tabs, FIREWALL_TAB_ANCHORS, "overview"), "settings");
  assert.equal(tabForHash("codes", tabs, FIREWALL_TAB_ANCHORS, "overview"), "codes");
});

test("an old section link opens the tab that holds the section", () => {
  assert.equal(tabForHash("#code-recipients", tabs, FIREWALL_TAB_ANCHORS, "overview"), "codes");
  assert.equal(tabForHash("#automatic-updates", tabs, FIREWALL_TAB_ANCHORS, "overview"), "settings");
  assert.equal(tabForHash("#disk", tabs, FIREWALL_TAB_ANCHORS, "overview"), "settings");
});

test("anything else, or an anchor whose tab is not shown, falls back to the default", () => {
  assert.equal(tabForHash("", tabs, FIREWALL_TAB_ANCHORS, "overview"), "overview");
  assert.equal(tabForHash("#nope", tabs, FIREWALL_TAB_ANCHORS, "overview"), "overview");
  assert.equal(tabForHash("#toString", tabs, FIREWALL_TAB_ANCHORS, "overview"), "overview");
  assert.equal(tabForHash("#code-recipients", ["overview", "settings"], FIREWALL_TAB_ANCHORS, "overview"), "overview");
});
