import { test } from "node:test";
import assert from "node:assert/strict";
import { breadcrumbs, fileType } from "./files";

test("fileType reads the kind of a file from its name", () => {
  assert.equal(fileType("README.md"), "markdown");
  assert.equal(fileType("notes.MARKDOWN"), "markdown");
  assert.equal(fileType("openclaw.json"), "config");
  assert.equal(fileType(".env.local"), "config");
  assert.equal(fileType(".bashrc"), "config");
  assert.equal(fileType("weekly.sh"), "code");
  assert.equal(fileType("main.rs"), "code");
  assert.equal(fileType("chart.png"), "image");
  assert.equal(fileType("archive.tar.gz"), "archive");
  assert.equal(fileType("inbox.txt"), "text");
  assert.equal(fileType("Makefile"), "other");
});

test("breadcrumbs start at Home", () => {
  assert.deepEqual(breadcrumbs(".openclaw/workspace"), [
    { path: "", name: "Home" },
    { path: ".openclaw", name: ".openclaw" },
    { path: ".openclaw/workspace", name: "workspace" },
  ]);
});
