"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import {
  type Box,
  type Side,
  cardWidth,
  intersect,
  placeCard,
} from "../lib/tour-placement";

/** How much breathing room the cutout leaves around the highlighted element. */
const PADDING = 8;
/** Space kept between the scrolled-to target and the top of its scroll area. */
const SCROLL_MARGIN = 16;
/** Rough card height, for deciding how to scroll before the card has been measured. */
const CARD_HEIGHT_GUESS = 220;
/** Frames the target must hold still before the card appears for a new step. */
const SETTLE_FRAMES = 6;
/** Show the card after this long even if the target never holds still. */
const SETTLE_TIMEOUT_MS = 1200;

const OVERLAY_SELECTOR = '[data-testid="tour-overlay"]';

type Frame = {
  /** The on-screen part of the target, or `null` when none of it is visible. */
  visible: Box | null;
  /** The target's full, unclipped height. */
  fullHeight: number;
  /** The room the card has: the viewport minus fixed bars at its left, right and bottom. */
  viewport: { left: number; width: number; height: number };
};

function findAnchor(anchor: string) {
  return document.querySelector<HTMLElement>(`[data-tour="${anchor}"]`);
}

function toBox(r: DOMRect): Box {
  return { top: r.top, left: r.left, width: r.width, height: r.height };
}

/** Ancestors whose overflow clips the element — the console's `<main>` scroll area, for one. */
function clippingAncestors(el: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const s = getComputedStyle(p);
    if (s.overflowX !== "visible" || s.overflowY !== "visible") out.push(p);
  }
  return out;
}

/** The part of the screen the element can actually be seen in: the viewport, cut by every clipping ancestor. */
function clipBox(el: HTMLElement): Box {
  let box: Box | null = { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight };
  for (const a of clippingAncestors(el)) {
    box = box && intersect(box, toBox(a.getBoundingClientRect()));
  }
  return box ?? { top: 0, left: 0, width: 0, height: 0 };
}

/**
 * A fixed or sticky bar under the point (a page header the content scrolls under, a consent banner
 * along the bottom, a fixed side nav), or `null`. `big` filters out small floating things like a
 * chat bubble. The tour's own overlay and anything that contains the target never count.
 */
function barAt(
  target: HTMLElement,
  x: number,
  y: number,
  big: (r: DOMRect) => boolean,
): DOMRect | null {
  for (const hit of document.elementsFromPoint(x, y)) {
    if (!(hit instanceof HTMLElement) || hit.closest(OVERLAY_SELECTOR)) continue;
    for (let p: HTMLElement | null = hit; p && p !== document.body; p = p.parentElement) {
      if (p.contains(target)) break;
      const pos = getComputedStyle(p).position;
      if (pos === "fixed" || pos === "sticky") {
        const r = p.getBoundingClientRect();
        if (big(r)) return r;
        break;
      }
    }
  }
  return null;
}

type Insets = { top: number; right: number; bottom: number; left: number };

/**
 * How much sticky or fixed bars cover: at the top of `area` (where a header hides a scrolled
 * target), and at the bottom, left and right of the viewport (where they would hide the card).
 */
function insets(target: HTMLElement, area: Box): Insets {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const wide = (r: DOMRect) => r.width >= vw / 2;
  const tall = (r: DOMRect) => r.height >= vh / 2;
  const top =
    area.height > 0
      ? barAt(target, area.left + area.width / 2, area.top + 1, (r) => r.width >= area.width / 2)
      : null;
  const bottom = barAt(target, vw / 2, vh - 2, wide);
  const left = barAt(target, 1, vh / 2, tall);
  const right = barAt(target, vw - 2, vh / 2, tall);
  return {
    top: top ? Math.max(0, top.bottom - area.top) : 0,
    bottom: bottom ? Math.max(0, vh - bottom.top) : 0,
    left: left ? Math.max(0, left.right) : 0,
    right: right ? Math.max(0, vw - right.left) : 0,
  };
}

/** The nearest ancestor that scrolls vertically, else the page. */
function scrollParent(el: HTMLElement): Element {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const s = getComputedStyle(p);
    if (/(auto|scroll|overlay)/.test(s.overflowY) && p.scrollHeight > p.clientHeight) return p;
  }
  return document.scrollingElement ?? document.documentElement;
}

/**
 * Brings the target on screen before the step is shown. A target that fits is centred, leaving
 * room for the card around it; a taller one is scrolled so its top sits just under any sticky
 * header, and the card then pins to the bottom of the screen over the rest.
 *
 * Only the nearest scroll container moves. `scrollIntoView` would scroll every ancestor, the page
 * included, and push the console header off the top.
 */
function scrollTargetIntoView(el: HTMLElement) {
  const area = clipBox(el);
  if (area.height === 0) return;
  const inset = insets(el, area);
  const top = area.top + inset.top;
  const bottom = Math.min(area.top + area.height, window.innerHeight - inset.bottom);
  const r = el.getBoundingClientRect();
  if (r.top >= top && r.bottom <= bottom) return;

  const room = bottom - top - SCROLL_MARGIN * 2;
  const delta =
    r.height > room - CARD_HEIGHT_GUESS
      ? r.top - (top + SCROLL_MARGIN)
      : r.top + r.height / 2 - (top + bottom) / 2;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  scrollParent(el).scrollBy({ top: delta, behavior: reduceMotion ? "auto" : "smooth" });
}

/**
 * Tracks a `[data-tour="…"]` element's visible box, scrolling it into view first. A rAF loop
 * instead of scroll/resize/ResizeObserver listeners: the element can move for reasons none of
 * those fire for (a sibling finishing its own poll, a smooth scroll settling), and a few
 * `getBoundingClientRect` calls per frame cost nothing next to the overlay they feed.
 *
 * `visible` is `null` while the element is missing, not rendered, or scrolled fully out of sight —
 * below `md` the console sidebar is hidden, so two of the tour's anchors simply are not there.
 * `settled` turns true once the target has held still after the step changed (the scroll has
 * landed), so the card does not chase it around on the way.
 */
function useAnchorFrame(anchor: string): { frame: Frame | null; settled: boolean } {
  const [frame, setFrame] = useState<Frame | null>(null);
  const [settled, setSettled] = useState(false);
  // Reset during render, not in the effect: the effect runs after paint, which would show the new
  // step's card for one frame next to the previous step's element.
  const [tracked, setTracked] = useState(anchor);
  if (tracked !== anchor) {
    setTracked(anchor);
    setFrame(null);
    setSettled(false);
  }

  useEffect(() => {
    const initial = findAnchor(anchor);
    if (initial) scrollTargetIntoView(initial);

    let raf = 0;
    let last = "";
    let still = 0;
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      setSettled(true);
    };
    const timeout = window.setTimeout(settle, SETTLE_TIMEOUT_MS);

    const tick = () => {
      raf = requestAnimationFrame(tick);
      const target = findAnchor(anchor);
      const r = target?.getBoundingClientRect();
      const area = target
        ? clipBox(target)
        : { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight };
      // Fixed bars at the edges (the consent banner along the bottom) take that room from the card.
      const bars = insets(target ?? document.body, area);
      const viewport = {
        left: bars.left,
        width: window.innerWidth - bars.left - bars.right,
        height: window.innerHeight - bars.bottom,
      };
      const clip = target ? intersect(area, { top: 0, ...viewport }) : null;
      const visible = r && r.width > 0 && r.height > 0 && clip ? intersect(toBox(r), clip) : null;
      const next: Frame = { visible, fullHeight: r?.height ?? 0, viewport };
      const key = JSON.stringify(next);
      if (key === last) {
        if (++still >= SETTLE_FRAMES) settle();
        return;
      }
      still = 0;
      last = key;
      setFrame(next);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timeout);
    };
  }, [anchor]);

  return { frame, settled };
}

/** Tracks an element's rendered height. */
function useHeight(el: HTMLElement | null): number {
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    if (!el) return;
    setHeight(el.offsetHeight);
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return height;
}

export interface TourSpotlightProps {
  /** Value of the target's `data-tour` attribute. */
  anchor: string;
  /** Where the card goes when there is room; otherwise another side, or pinned to the bottom. */
  side?: Side;
  /** Re-runs the entrance when it changes; pass the step id. */
  stepKey: string;
  className?: string;
  /** Called on Escape. Without it Escape does nothing (the first-run tour is closed with Skip). */
  onEscape?: () => void;
  /** Accessible name for the card, which is a dialog. */
  label?: string;
  children: React.ReactNode;
}

/**
 * Dims the page, cuts a hole around the anchored element and floats `children` next to it.
 *
 * The card goes on the preferred side when it fits, then any other side that does. When the
 * target is taller than the screen, or nothing fits, the card pins to the bottom of the viewport
 * (full width on phones) and the cutout covers only the part of the target left above it.
 *
 * Portalled to `document.body`: the console shell's outer grid is `overflow-hidden`, so a
 * full-viewport overlay nested inside it would be clipped.
 */
export function TourSpotlight({
  anchor,
  side = "bottom",
  stepKey,
  className,
  onEscape,
  label,
  children,
}: TourSpotlightProps) {
  const { frame, settled } = useAnchorFrame(anchor);
  useEffect(() => {
    if (!onEscape) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onEscape();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onEscape]);
  const [cardEl, setCardEl] = useState<HTMLDivElement | null>(null);
  const cardHeight = useHeight(cardEl);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) return null;

  const viewport = frame?.viewport ?? { left: 0, width: window.innerWidth, height: window.innerHeight };
  const width = cardWidth(viewport.width);
  const target = frame?.visible ?? null;
  const placement =
    target && cardHeight > 0
      ? placeCard({
          target,
          targetHeight: frame?.fullHeight ?? 0,
          card: { width, height: cardHeight },
          viewport,
          preferred: side,
        })
      : null;

  // In sheet mode, stop the cutout above the card so the highlighted part is the part you can see.
  let spot = target;
  if (target && placement?.mode === "sheet") {
    const bottom = Math.min(target.top + target.height, placement.top - PADDING * 2);
    if (bottom - target.top >= 48) spot = { ...target, height: bottom - target.top };
  }

  const cardStyle: React.CSSProperties = placement
    ? {
        position: "absolute",
        top: placement.top,
        left: placement.left,
        width: placement.width,
        maxHeight: placement.mode === "sheet" ? placement.maxHeight : viewport.height - 32,
      }
    : {
        // No anchor on screen (narrow viewport, hidden nav item), or not measured yet: centre it.
        position: "absolute",
        top: viewport.height / 2,
        left: viewport.left + viewport.width / 2,
        transform: "translate(-50%, -50%)",
        width,
        maxHeight: viewport.height - 32,
      };

  return createPortal(
    <div className="fixed inset-0 z-40" data-testid="tour-overlay">
      {/* Swallows clicks so the tour is modal; the dimming is painted by the cutout's shadow. */}
      <div className={cn("absolute inset-0", !spot && "bg-[rgb(13_17_23_/_0.55)]")} />

      {spot ? (
        <div
          aria-hidden
          className="pointer-events-none absolute rounded-[12px] transition-[top,left,width,height] duration-200"
          data-testid="tour-cutout"
          style={{
            top: spot.top - PADDING,
            left: spot.left - PADDING,
            width: spot.width + PADDING * 2,
            height: spot.height + PADDING * 2,
            boxShadow: "0 0 0 9999px rgb(13 17 23 / 0.55)",
            outline: "2px solid var(--brand-2)",
          }}
        />
      ) : null}

      <div
        ref={setCardEl}
        className={cn(
          "z-50 overflow-y-auto rounded-[14px] border border-line bg-surface p-[18px] text-ink shadow-xl transition-opacity duration-150",
          settled ? "opacity-100" : "pointer-events-none opacity-0",
          className,
        )}
        style={cardStyle}
        role="dialog"
        aria-label={label}
        data-testid="tour-card"
        data-tour-step={stepKey}
        data-tour-placement={placement ? (placement.mode === "sheet" ? "sheet" : placement.side) : "centre"}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
