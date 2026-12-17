/**
 * Regenerate the app logos for the connector catalog, kept in `packages/console-ui/connector-icons/`.
 *
 * The pinned OpenConnector runtime does not carry logos. OOMOL's public catalog does
 * (`https://connector.oomol.com/public/v1/apps`, one `iconUrl` per `service` on `static.oomol.com`),
 * and OpenConnector's own web UI looks them up there too. This script downloads the logo of every
 * service in our pinned catalog and writes it as a 64x64 WebP, `<service>.webp`. Logos that are not
 * square are centred on a transparent background.
 *
 * SVGs are rasterized too: a third-party SVG served from our own origin could carry script, a WebP
 * cannot. The browser never calls `static.oomol.com`: the console and the firewall's panel serve
 * these files themselves (see apps/saas/docs/features/integrations.md, "App logos").
 *
 * It also sets `icon: true` in `connector-catalog.json` for each service that has a file, so the UI
 * does not ask for a logo that does not exist. `gen-connector-catalog.ts` runs it after writing the
 * index; to refresh only the logos:
 *
 *   npx tsx scripts/gen-connector-icons.ts
 *
 * The same input gives the same bytes (fixed size, fixed encoder settings, no metadata), so a run
 * changes only the logos that changed upstream. A logo that fails to download keeps the file from the
 * last run, if there is one. Services with no logo, or whose logo failed, are listed at the end.
 * The logos and brand names belong to their owners.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";

const OOMOL_APPS = "https://connector.oomol.com/public/v1/apps";
const ICON_HOST = "static.oomol.com";
const SIZE = 64;
/** SVGs are drawn at this size first, then scaled down with the same filter as the bitmaps. */
const SVG_RASTER = 256;
const CONCURRENCY = 8;

const UI = join(import.meta.dirname, "..", "..", "..", "packages", "console-ui");
export const ICON_DIR = join(UI, "connector-icons");
const INDEX = join(UI, "src", "lib", "connector-catalog.json");

type IndexEntry = { service: string; icon?: boolean } & Record<string, unknown>;
type OomolApp = { service?: string; iconUrl?: string | null };

/** One logo, as a 64x64 WebP. */
export async function toWebp(input: Buffer, isSvg: boolean): Promise<Buffer> {
  if (isSvg) input = cleanSvg(input);
  let img = sharp(input, { animated: false, limitInputPixels: 64_000_000 });
  if (isSvg) {
    // Pick a density that draws the larger side at SVG_RASTER px, whatever the SVG's own size.
    const meta = await sharp(input).metadata();
    const side = Math.max(meta.width ?? SIZE, meta.height ?? SIZE);
    const density = Math.min(2400, Math.max(1, (72 * SVG_RASTER) / side));
    img = sharp(input, { density, limitInputPixels: 64_000_000 });
  }
  return img
    .rotate() // apply an EXIF orientation, then drop it with the rest of the metadata
    .resize(SIZE, SIZE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 }, kernel: "lanczos3" })
    .webp({ quality: 85, alphaQuality: 100, effort: 6, smartSubsample: true })
    .toBuffer();
}

/**
 * Illustrator exports declare namespaces like `xmlns:x="ns_extend;"` and keep its own data in
 * `<metadata>`, which librsvg refuses as XML. Neither is drawn, so both go.
 */
function cleanSvg(input: Buffer): Buffer {
  const text = input
    .toString("utf8")
    .replace(/<metadata[\s>][\s\S]*?<\/metadata>/g, "")
    .replace(/\s+xmlns:[\w-]+="ns_[^"]*"/g, "");
  return Buffer.from(text, "utf8");
}

async function fetchBytes(url: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 500 * attempt));
    }
  }
}

export async function generateIcons(): Promise<void> {
  const index = JSON.parse(readFileSync(INDEX, "utf8")) as IndexEntry[];
  const res = await fetch(OOMOL_APPS, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`GET ${OOMOL_APPS} → HTTP ${res.status}`);
  const apps = ((await res.json()) as { data?: OomolApp[] }).data ?? [];
  const iconOf = new Map(apps.filter((a) => a.service && a.iconUrl).map((a) => [a.service!, a.iconUrl!]));
  console.log(`[icons] ${apps.length} apps in OOMOL's catalog, ${index.length} in ours`);

  mkdirSync(ICON_DIR, { recursive: true });
  const wanted = new Set(index.map((p) => p.service));
  // A service that left the catalog takes its logo with it.
  for (const f of readdirSync(ICON_DIR)) {
    if (!f.endsWith(".webp") || !wanted.has(f.slice(0, -5))) rmSync(join(ICON_DIR, f));
  }

  const noIcon: string[] = [];
  const failed: Array<{ service: string; why: string }> = [];
  let changed = 0;
  const queue = index.map((p) => p.service);
  async function worker() {
    for (let service = queue.shift(); service !== undefined; service = queue.shift()) {
      const url = iconOf.get(service);
      // The same ids the servers answer for (`connectorIconUrl`): the file name comes from it.
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(service)) {
        failed.push({ service, why: "not a service id a logo can have" });
        continue;
      }
      if (!url) {
        noIcon.push(service);
        continue;
      }
      try {
        const u = new URL(url);
        if (u.protocol !== "https:" || u.host !== ICON_HOST) throw new Error(`not on ${ICON_HOST}: ${url}`);
        const bytes = await fetchBytes(url);
        const isSvg = /\.svg$/i.test(u.pathname) || bytes.subarray(0, 512).toString("utf8").includes("<svg");
        const webp = await toWebp(bytes, isSvg);
        const file = join(ICON_DIR, `${service}.webp`);
        const same = existsSync(file) && hash(readFileSync(file)) === hash(webp);
        if (!same) {
          writeFileSync(file, webp);
          changed++;
        }
      } catch (e) {
        failed.push({ service, why: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // The flag follows the files on disk, so a failed download that kept last run's file keeps it.
  const have = new Set(readdirSync(ICON_DIR).filter((f) => f.endsWith(".webp")).map((f) => f.slice(0, -5)));
  for (const p of index) {
    if (have.has(p.service)) p.icon = true;
    else delete p.icon;
  }
  writeFileSync(INDEX, JSON.stringify(index) + "\n");

  const bytes = [...have].reduce((n, s) => n + readFileSync(join(ICON_DIR, `${s}.webp`)).length, 0);
  console.log(`[icons] ${have.size} logos, ${(bytes / 1024 / 1024).toFixed(2)} MB, ${changed} written this run → ${ICON_DIR}`);
  if (noIcon.length) console.log(`[icons] no logo in OOMOL's catalog (${noIcon.length}): ${noIcon.sort().join(", ")}`);
  if (failed.length) {
    console.log(`[icons] failed (${failed.length}):`);
    for (const f of failed.sort((a, b) => a.service.localeCompare(b.service))) console.log(`  ${f.service}: ${f.why}`);
  }
}

function hash(b: Buffer): string {
  return createHash("sha256").update(b).digest("hex");
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  void generateIcons().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
