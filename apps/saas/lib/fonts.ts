import localFont from "next/font/local";
import "./fonts.css";

/**
 * The console's fonts, from files in `assets/fonts` rather than next/font/google: the Google fetch
 * at build time failed a production build every few deploys ("Can't resolve
 * '@vercel/turbopack-next/internal/font/google/font'").
 *
 * The files are the ones Google Fonts serves, split into the same subsets. Each call here loads and
 * preloads the latin file; `fonts.css` adds the other subsets (latin-ext, cyrillic, greek,
 * vietnamese) under the same family, each with its unicode-range, so the browser fetches one only
 * for a page that uses its characters. The weights are listed one by one, as Google declared them,
 * so a weight in between (the site uses 650) still renders as the next listed one. The fallback
 * shown until a font arrives is the one next/font/google generated, with its metrics, in `fonts.css`.
 *
 * Turbopack names the family in `--font-*` after the const, and CSS matches family names without
 * regard to case: keep each const and its `font-family` the same word, and the same as in
 * `fonts.css`. next/font only takes literals, hence the repeated unicode-range.
 */

export const inter = localFont({
  variable: "--font-inter",
  src: [
    { path: "../assets/fonts/inter-latin.woff2", weight: "400", style: "normal" },
    { path: "../assets/fonts/inter-latin.woff2", weight: "500", style: "normal" },
    { path: "../assets/fonts/inter-latin.woff2", weight: "600", style: "normal" },
    { path: "../assets/fonts/inter-latin.woff2", weight: "700", style: "normal" },
  ],
  declarations: [
    { prop: "font-family", value: "Inter" },
    { prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" },
  ],
  adjustFontFallback: false,
  fallback: ["InterFallback"],
});

export const instrumentSerif = localFont({
  variable: "--font-instrument-serif",
  src: [{ path: "../assets/fonts/instrument-serif-latin.woff2", weight: "400", style: "italic" }],
  declarations: [
    { prop: "font-family", value: "InstrumentSerif" },
    { prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" },
  ],
  adjustFontFallback: false,
  fallback: ["InstrumentSerifFallback"],
});

export const jetbrainsMono = localFont({
  variable: "--font-jetbrains-mono",
  src: [
    { path: "../assets/fonts/jetbrains-mono-latin.woff2", weight: "400", style: "normal" },
    { path: "../assets/fonts/jetbrains-mono-latin.woff2", weight: "500", style: "normal" },
    { path: "../assets/fonts/jetbrains-mono-latin.woff2", weight: "600", style: "normal" },
  ],
  declarations: [
    { prop: "font-family", value: "JetBrainsMono" },
    { prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" },
  ],
  adjustFontFallback: false,
  fallback: ["JetBrainsMonoFallback"],
});
