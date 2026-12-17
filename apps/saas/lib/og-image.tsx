import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

/** Every Open Graph image is this size and type; the `opengraph-image.tsx` files export these. */
export const OG_SIZE = { width: 1200, height: 630 };
export const OG_CONTENT_TYPE = "image/png";

/** The site's colours (home-v6.css): --ink, and --brand at a few lightnesses (oklch 265). */
const C = {
  bg: "#070b17",
  ink: "#ffffff",
  muted: "#a3adc2",
  brand: "#345fcf",
  brandLight: "#89acfa",
  brandSoft: "#b8cefd",
  line: "rgba(184, 206, 253, 0.16)",
};

type LoadedFont = { name: string; data: Buffer; weight: 400 | 600; style: "normal" | "italic" };

/**
 * The fonts are TrueType files in `assets/fonts` (ImageResponse cannot read WOFF2), the ones Google
 * Fonts serves. They used to be fetched from Google on every render, and the share cards are
 * prerendered, so a slow or failed fetch failed the build with "No fonts are loaded".
 */
const OG_FONTS = [
  { name: "Inter", file: "inter-400.ttf", weight: 400, style: "normal" },
  { name: "Inter", file: "inter-600.ttf", weight: 600, style: "normal" },
  { name: "Instrument Serif", file: "instrument-serif-400-italic.ttf", weight: 400, style: "italic" },
] as const;

let fontsLoad: Promise<LoadedFont[]> | undefined;

function loadFonts(): Promise<LoadedFont[]> {
  fontsLoad ??= Promise.all(
    OG_FONTS.map(async ({ file, ...font }) => ({ ...font, data: await readFile(join(process.cwd(), "assets/fonts", file)) })),
  );
  return fontsLoad;
}

/** Shortens text to `max` characters at a word, with an ellipsis. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > max * 0.6 ? cut.lastIndexOf(" ") : cut.length).replace(/[\s,.;:]+$/, "")}…`;
}

export type OgImageContent = {
  /** Small capitals above the title: "Docs", "Compare", "Blog". */
  kicker?: string;
  title: string;
  /** Appended to the title in the serif italic the site uses for emphasis. */
  accent?: string;
  /** One or two lines under the title. */
  description?: string;
};

/**
 * The site's Open Graph card for a page: dark, with the brand's blue glow, the logo, a kicker, the
 * page's title and a line of description. Every per-page image calls this; the root default is the
 * hero screenshot in app/opengraph-image.tsx.
 */
export async function renderOgImage({ kicker, title, accent, description }: OgImageContent): Promise<ImageResponse> {
  const t = clip(title, 110);
  const d = description ? clip(description, 170) : undefined;
  const k = kicker?.toUpperCase();
  // Two lines with an accent; otherwise smaller as the title gets longer, so it fits in three.
  const titleSize = accent ? 64 : t.length > 60 ? 54 : t.length > 32 ? 64 : 76;

  const fonts = await loadFonts();

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "64px 72px",
          backgroundColor: C.bg,
          backgroundImage: `radial-gradient(circle at 88% 8%, rgba(52, 95, 207, 0.55), rgba(7, 11, 23, 0) 52%), radial-gradient(circle at 0% 100%, rgba(74, 120, 234, 0.22), rgba(7, 11, 23, 0) 45%)`,
          color: C.ink,
          fontFamily: "Inter",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
          <svg width="52" height="52" viewBox="0 0 48 48">
            <defs>
              <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor="#6a99ff" />
                <stop offset="1" stopColor="#0b288e" />
              </linearGradient>
            </defs>
            <path d="M24 3 L42 10 L42 24 C42 34 34 42 24 45 C14 42 6 34 6 24 L6 10 Z" fill="url(#g)" />
            <path d="M15 18 C18 23 20 28 19 34" stroke="white" strokeWidth="2.6" strokeLinecap="round" fill="none" />
            <path d="M22 15 C25 21 27 28 25 35" stroke="white" strokeWidth="2.6" strokeLinecap="round" fill="none" />
            <path d="M29 16 C32 22 33 28 31 34" stroke="white" strokeWidth="2.6" strokeLinecap="round" fill="none" />
          </svg>
          <span style={{ fontSize: 34, fontWeight: 600, letterSpacing: "-0.02em" }}>ControlClaw</span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
          {k ? (
            <span style={{ display: "flex", fontSize: 22, fontWeight: 600, letterSpacing: "0.14em", color: C.brandLight }}>{k}</span>
          ) : null}
          {/* The accent goes on a line of its own: ImageResponse lays out each element as a box, so
              text in two fonts cannot share one wrapping line. */}
          <div style={{ display: "flex", flexDirection: "column", fontSize: titleSize, lineHeight: 1.08, maxWidth: 1040 }}>
            <div style={{ display: "flex", fontWeight: 600, letterSpacing: "-0.03em" }}>{t}</div>
            {accent ? (
              <div style={{ display: "flex", fontFamily: "Instrument Serif", fontStyle: "italic", fontWeight: 400, color: C.brandSoft, letterSpacing: "-0.01em" }}>
                {accent}
              </div>
            ) : null}
          </div>
          {d ? <div style={{ display: "flex", fontSize: 26, lineHeight: 1.4, color: C.muted, maxWidth: 1000 }}>{d}</div> : null}
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderTop: `1px solid ${C.line}`, paddingTop: 22 }}>
          <span style={{ fontSize: 22, color: C.muted }}>controlclaw.com</span>
          <div style={{ display: "flex", gap: 8 }}>
            {[C.brand, C.brandLight, C.brandSoft].map((c) => (
              <span key={c} style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: c }} />
            ))}
          </div>
        </div>
      </div>
    ),
    { ...OG_SIZE, fonts },
  );
}
