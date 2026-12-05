import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTAINER_NO_CODE_SHORT, codeViaLabel, containerCode, isContainerSentVia, sentViaWithoutCode } from "./container-code";

test("only a container firewall's answer carries a code to confirm with", () => {
  assert.equal(containerCode("container:424242"), "424242");
  for (const v of [null, undefined, "", "container", "dev:424242", "telegram:Marco", "container:42424", "container:4242421", "xcontainer:424242", "container:424242 "]) {
    assert.equal(containerCode(v), null, String(v));
  }
});

test("a change confirmed with no code reads so, and never shows the code", () => {
  assert.ok(isContainerSentVia("container"));
  assert.ok(isContainerSentVia("container:424242"));
  assert.ok(!isContainerSentVia("telegram:Marco"));
  assert.equal(sentViaWithoutCode("container:424242"), "container");
  assert.equal(sentViaWithoutCode("dev:424242"), "dev");
  assert.equal(sentViaWithoutCode("telegram:Marco"), "telegram:Marco");
  assert.equal(codeViaLabel("container"), ` · ${CONTAINER_NO_CODE_SHORT}`);
  assert.ok(!codeViaLabel("container:424242").includes("424242"));
  assert.equal(codeViaLabel("telegram:Marco"), " · code via telegram");
  assert.equal(codeViaLabel(null), "");
});
