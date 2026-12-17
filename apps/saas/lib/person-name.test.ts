import assert from "node:assert/strict";
import { test } from "node:test";
import { initialsFrom, personLabel, personName } from "./person-name";

test("a name that is there is used as given", () => {
  assert.equal(personName("Solo User", "solo@example.com"), "Solo User");
  assert.equal(initialsFrom("Solo User", "solo@example.com"), "SU");
});

test("the empty string is not a name", () => {
  // The case production hit: a magic-link sign-up never asks, so `name` is "" rather than null,
  // and `name ?? email` waved it through into the greeting and the avatar.
  assert.equal(personName("", "madarco@example.com"), "madarco");
  assert.equal(personName("   ", "madarco@example.com"), "madarco");
  assert.equal(initialsFrom("", "madarco@example.com"), "MA");
  assert.equal(personLabel("", "madarco@example.com", "there"), "madarco");
});

test("null falls back the same way", () => {
  assert.equal(personName(null, "madarco@example.com"), "madarco");
  assert.equal(personName(undefined, "madarco@example.com"), "madarco");
  assert.equal(initialsFrom(null, "madarco@example.com"), "MA");
});

test("one word gives two letters, not one", () => {
  assert.equal(initialsFrom("Prince", null), "PR");
  assert.equal(initialsFrom(null, "x@example.com"), "X");
});

test("separators in an email local part read as words", () => {
  assert.equal(initialsFrom(null, "marco.dalia@example.com"), "MD");
  assert.equal(initialsFrom(null, "marco-dalia@example.com"), "MD");
  assert.equal(initialsFrom(null, "marco_dalia@example.com"), "MD");
});

test("nothing at all still renders something", () => {
  assert.equal(personName(null, null), null);
  assert.equal(personName("", ""), null);
  assert.equal(initialsFrom(null, null), "?");
  assert.equal(personLabel(null, null), "your account");
  assert.equal(personLabel(null, null, "there"), "there");
});
