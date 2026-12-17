import assert from "node:assert/strict";
import { test } from "node:test";
import { cardWidth, placeCard } from "./tour-placement";

const desktop = { width: 1440, height: 900 };
const phone = { width: 375, height: 812 };
const card = { width: 340, height: 200 };

test("uses the preferred side when it fits", () => {
  const p = placeCard({
    target: { top: 100, left: 300, width: 250, height: 100 },
    targetHeight: 100,
    card,
    viewport: desktop,
    preferred: "bottom",
  });
  assert.equal(p.mode, "side");
  assert.equal(p.mode === "side" && p.side, "bottom");
  assert.equal(p.top, 214);
});

test("falls back to the opposite side, then the others", () => {
  const below = placeCard({
    target: { top: 60, left: 300, width: 250, height: 100 },
    targetHeight: 100,
    card,
    viewport: desktop,
    preferred: "top",
  });
  assert.equal(below.mode === "side" && below.side, "bottom");

  const right = placeCard({
    target: { top: 150, left: 10, width: 230, height: 600 },
    targetHeight: 600,
    card,
    viewport: desktop,
    preferred: "top",
  });
  assert.equal(right.mode === "side" && right.side, "right");
});

test("pins to the bottom when the target is taller than the screen", () => {
  const p = placeCard({
    target: { top: 74, left: 300, width: 700, height: 826 },
    targetHeight: 1600,
    card,
    viewport: desktop,
    preferred: "right",
  });
  assert.equal(p.mode, "sheet");
  assert.equal(p.top, 900 - 16 - 200);
});

test("pins to the bottom, full width minus gutters, on a phone with no room", () => {
  const w = cardWidth(phone.width);
  assert.equal(w, 343);
  const p = placeCard({
    target: { top: 150, left: 16, width: 343, height: 520 },
    targetHeight: 520,
    card: { width: w, height: 230 },
    viewport: phone,
    preferred: "top",
  });
  assert.equal(p.mode, "sheet");
  assert.equal(p.left, 16);
  assert.equal(p.width, 343);
});

test("never places the card off screen", () => {
  const p = placeCard({
    target: { top: 100, left: 1400, width: 30, height: 30 },
    targetHeight: 30,
    card,
    viewport: desktop,
    preferred: "bottom",
  });
  assert.ok(p.left >= 16 && p.left + card.width <= desktop.width - 16);
});
