/**
 * Where the tour card goes, as a pure function of the target's visible box, the card's size and
 * the viewport. Kept free of the DOM so it can be tested and reasoned about on its own.
 */

export type Box = { top: number; left: number; width: number; height: number };
export type Side = "top" | "right" | "bottom" | "left";

export type CardPlacement =
  | { mode: "side"; side: Side; top: number; left: number; width: number }
  /** Pinned to the bottom of the viewport: the target is too tall, or no side has room. */
  | { mode: "sheet"; top: number; left: number; width: number; maxHeight: number };

/** Gap between the target and the card. */
export const CARD_GAP = 14;
/** Minimum distance between the card and the viewport edge. */
export const EDGE = 16;
/** Card width on desktop. */
export const CARD_WIDTH = 340;
/** Below this viewport width the card spans the screen minus the gutters. */
export const PHONE_BREAKPOINT = 640;

/** The card's width for a viewport, the same whether it sits beside the target or is pinned. */
export function cardWidth(viewportWidth: number): number {
  const full = Math.max(0, viewportWidth - EDGE * 2);
  return viewportWidth < PHONE_BREAKPOINT ? full : Math.min(CARD_WIDTH, full);
}

const clamp = (v: number, min: number, max: number) =>
  Math.max(min, Math.min(v, Math.max(min, max)));

function sideOrder(preferred: Side): Side[] {
  const opposite: Record<Side, Side> = { top: "bottom", bottom: "top", left: "right", right: "left" };
  const vertical = preferred === "top" || preferred === "bottom";
  const rest: Side[] = vertical ? ["bottom", "top", "right", "left"] : ["right", "left", "bottom", "top"];
  return [preferred, opposite[preferred], ...rest.filter((s) => s !== preferred && s !== opposite[preferred])];
}

export function placeCard(args: {
  /** The part of the target that is actually on screen. */
  target: Box;
  /** The target's full height, clipped or not — a target taller than the viewport gets a sheet. */
  targetHeight: number;
  card: { width: number; height: number };
  /** The usable screen: the viewport minus fixed bars at its left, right and bottom. */
  viewport: { left?: number; width: number; height: number };
  preferred: Side;
}): CardPlacement {
  const { target: t, card, viewport: vp, preferred } = args;
  const w = card.width;
  const h = card.height;
  const right = t.left + t.width;
  const bottom = t.top + t.height;
  const centreX = t.left + t.width / 2;
  const centreY = t.top + t.height / 2;
  const vl = vp.left ?? 0;
  const clampX = (x: number) => clamp(x, vl + EDGE, vl + vp.width - EDGE - w);
  const clampY = (y: number) => clamp(y, EDGE, vp.height - EDGE - h);
  const fitsVertically = h <= vp.height - EDGE * 2;

  const tooTall = args.targetHeight > vp.height - EDGE * 2;
  if (!tooTall) {
    for (const side of sideOrder(preferred)) {
      if (side === "bottom" && bottom + CARD_GAP + h <= vp.height - EDGE) {
        return { mode: "side", side, top: bottom + CARD_GAP, left: clampX(centreX - w / 2), width: w };
      }
      if (side === "top" && t.top - CARD_GAP - h >= EDGE) {
        return { mode: "side", side, top: t.top - CARD_GAP - h, left: clampX(centreX - w / 2), width: w };
      }
      if (side === "right" && fitsVertically && right + CARD_GAP + w <= vl + vp.width - EDGE) {
        return { mode: "side", side, top: clampY(centreY - h / 2), left: right + CARD_GAP, width: w };
      }
      if (side === "left" && fitsVertically && t.left - CARD_GAP - w >= vl + EDGE) {
        return { mode: "side", side, top: clampY(centreY - h / 2), left: t.left - CARD_GAP - w, width: w };
      }
    }
  }

  const maxHeight = Math.max(0, vp.height - EDGE * 2);
  const sheetHeight = Math.min(h, maxHeight);
  return {
    mode: "sheet",
    top: vp.height - EDGE - sheetHeight,
    left: vp.width < PHONE_BREAKPOINT ? vl + EDGE : clampX(centreX - w / 2),
    width: w,
    maxHeight,
  };
}

/** Intersection of two boxes, or `null` when they do not overlap. */
export function intersect(a: Box, b: Box): Box | null {
  const top = Math.max(a.top, b.top);
  const left = Math.max(a.left, b.left);
  const bottom = Math.min(a.top + a.height, b.top + b.height);
  const right = Math.min(a.left + a.width, b.left + b.width);
  if (bottom <= top || right <= left) return null;
  return { top, left, width: right - left, height: bottom - top };
}
