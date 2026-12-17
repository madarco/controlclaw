import { test } from "node:test";
import assert from "node:assert/strict";
import { initials, kindColour, kindLabel, kindOfSlug, kindOne, OTHER_COLOUR } from "./brain-kinds";

test("labels: many and one, unknown kinds by their own name", () => {
  assert.equal(kindLabel("person"), "People");
  assert.equal(kindOne("person"), "Person");
  assert.equal(kindLabel("calendar-event"), "Calendar events");
  assert.equal(kindOne("calendar-event"), "Calendar event");
  assert.equal(kindLabel("custom_research_kind"), "Custom research kind");
  assert.equal(kindOne("custom_research_kind"), "Custom research kind");
  assert.equal(kindOne(null), "Page");
  assert.equal(kindLabel(""), "Other");
});

test("colours: own for common kinds, stable spare for others, ink for none", () => {
  assert.equal(kindColour("company"), "var(--brand)");
  assert.equal(kindColour(null), OTHER_COLOUR);
  assert.equal(kindColour("other"), OTHER_COLOUR);
  assert.equal(kindColour("custom_kind"), kindColour("custom_kind"));
  assert.notEqual(kindColour("custom_kind"), OTHER_COLOUR);
});

test("kind of a slug from its folder", () => {
  assert.equal(kindOfSlug("people/lucia-ferri"), "person");
  assert.equal(kindOfSlug("companies/acme"), "company");
  assert.equal(kindOfSlug("meetings/2026-11-19-acme"), "meeting");
  assert.equal(kindOfSlug("analyses/q4"), "other");
  assert.equal(kindOfSlug("notes/pricing"), "note");
  assert.equal(kindOfSlug("random/thing"), "other");
  assert.equal(kindOfSlug("acme"), "other");
});

test("initials", () => {
  assert.equal(initials("Lucia Ferri"), "LF");
  assert.equal(initials("Bartholomew Featherstonehaugh-Ramirez, Head of Procurement"), "BF");
  assert.equal(initials("marco"), "M");
  assert.equal(initials("élodie dubois"), "ÉD");
  assert.equal(initials(""), "");
});
