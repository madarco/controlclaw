# Fonts

The console's fonts, committed so the build fetches nothing from Google Fonts.

| Files | Used by | Google Fonts request they came from |
| ----- | ------- | ----------------------------------- |
| `inter-<subset>.woff2` | `lib/fonts.ts`, `lib/fonts.css` | `css2?family=Inter:wght@400;500;600;700` |
| `instrument-serif-<subset>.woff2` | same | `css2?family=Instrument+Serif:ital,wght@1,400` |
| `jetbrains-mono-<subset>.woff2` | same | `css2?family=JetBrains+Mono:wght@400;500;600` |
| `inter-400.ttf`, `inter-600.ttf`, `instrument-serif-400-italic.ttf` | `lib/og-image.tsx` (share cards; ImageResponse cannot read WOFF2) | the same families, requested with no browser User-Agent, which gets TrueType |

The WOFF2 files are the ones a Chrome User-Agent gets, one per subset, byte for byte what
next/font/google used to download. The latin file of each font is preloaded; the others load only on a
page that uses their characters.

To update a font, request the URL above, download each subset's file over the old one, and copy any
changed `unicode-range` into `lib/fonts.ts` (latin) or `lib/fonts.css` (the rest).

All three are under the SIL Open Font License 1.1; the license texts are next to the files.
