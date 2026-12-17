#!/usr/bin/env node
/**
 * The cloud and the open source build of the console are the same tree, minus a few private folders
 * (docs/plans/oss-fleet-seam.md). Shared code never imports those folders. Where it needs something
 * from one, it imports a slot in `lib/edition/`, and this script writes each slot as one line:
 *
 *   the private folder is there   → export * from "<the cloud implementation, inside that folder>"
 *   the private folder is missing → export * from "<the open implementation, in the shared tree>"
 *
 * The slots are committed in the form the tree they live in needs, so a fresh checkout builds with no
 * step first. `next.config.ts` and `pnpm typecheck` run this anyway, so a tree with a folder removed
 * (the public export, `scripts/check-public-build.mjs`) or added back corrects itself. It only writes
 * a file whose text changes.
 *
 *   node scripts/edition.mjs            # write the slots for this tree
 *   node scripts/edition.mjs --check    # exit 1 if a slot is out of date (used by the unit test)
 *   node scripts/edition.mjs --open     # write the open form, whatever is on disk (the export)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("..", import.meta.url));

/**
 * Paths, relative to `apps/saas`, that the public export leaves out. The public build check deletes
 * them, and the import test fails when a file outside them imports one.
 */
export const EXCLUDED = [
  "app/(payments)",
  "app/(admin)",
  "app/(site)",
  "app/(marketing)",
  "app/(home)",
  "app/(blog)",
  "app/(product)",
  "app/(legal)",
  "app/(videos)",
  "app/demo",
  "app/og",
  "scripts/site-shots",
  "scripts/capture-site-shots.ts",
  "scripts/capture-og-cards.ts",
  "remotion.config.ts",
];

/**
 * Paths, relative to `apps/saas`, that are not part of the seam but are not published either: the
 * cloud's own operations (the deploy file, the scripts that drive our servers, test accounts and
 * test numbers, the notes for our coding agents, the docs of the private parts). The open tree (the
 * public export, the console image, `check-public-build.mjs`) leaves them out too. Shared code never
 * imports them. A path ending in `*` is every path that starts with it.
 */
export const NOT_PUBLISHED = [
  // Notes for our coding agents: test accounts, the Telegram bot rule, Notion links.
  "CLAUDE.md",
  "docs/features/CLAUDE.md",
  "content/CLAUDE.md",
  // The cloud's deploy file and editor rules.
  "vercel.json",
  ".cursor",
  "agents-desktop-light.png",
  // Leftovers of the template the app started from, and pictures nothing uses: another project's
  // logo card, a video, the template's icons and two modules nothing imports.
  "public/assets/find_shop_domain.mp4",
  "public/images/base_heading_image.png",
  "public/bg_noise.png",
  "public/vercel.svg",
  "public/next.svg",
  "public/window.svg",
  "public/globe.svg",
  "public/file.svg",
  "lib/cloudflare-screenshot.ts",
  "lib/sandbox.server.ts",
  "lib/codesandbox.ts",
  // Blocks of a paid UI kit (shadcn/studio) that only our website used.
  "components/shadcn-studio",
  // The blog's posts: its pages are private (app/(blog)), and so are its pictures.
  "content/blog/*.mdx",
  // How the dev server's memory was tracked down (our machines, the demo pages).
  "docs/dev-memory.md",
  // The Playwright suite drives the demo pages, which are private, with the seeded test accounts.
  "e2e",
  "playwright.config.ts",
  // Docs of the private parts.
  "docs/features/admin-panel.md",
  "docs/features/signup-funnel.md",
  "docs/features/billing.md",
  "docs/features/dev-secured-pairs.md",
  "docs/features/ready-pool.md",
  "docs/features/home-hero.md",
  "docs/features/site-pages.md",
  "docs/features/product-pages.md",
  "docs/features/legal-pages.md",
  // Screenshots and screen recordings: for the owner, not the open source codebase (owner,
  // 2026-12-04). The docs keep their text: openTree drops the references to them.
  "docs/features/img",
  "public/images/docs",
  "public/images/site",
  "public/images/home",
  // Scripts that drive our servers, our test accounts and test numbers, or the system admin.
  "scripts/dev-add-agent.ts",
  "scripts/dev-autopatch-round.ts",
  "scripts/dev-callrecords-round.ts",
  "scripts/dev-content-rules.ts",
  "scripts/dev-fill-console.ts",
  "scripts/dev-fwapprove-round.ts",
  "scripts/dev-mcp-gate-check.ts",
  "scripts/dev-measure-log-review.ts",
  "scripts/dev-port3102-round.ts",
  "scripts/dev-seed-findings.ts",
  "scripts/dev-slack-user.ts",
  "scripts/dev-stripe-forward.ts",
  "scripts/dev-t100-round.ts",
  "scripts/dev-t70-rootshell-check.ts",
  "scripts/dev-t88-round.ts",
  "scripts/dev-t92-killswitch-check.ts",
  "scripts/dev-telegram-user.ts",
  "scripts/dev-template-grant.ts",
  "scripts/dev-test-org.ts",
  "scripts/dev-testmcp-round.ts",
  "scripts/dev-tg-bypass-round.ts",
  "scripts/dev-webhook-probe.ts",
  "scripts/dev-websearch-round.ts",
  "scripts/doctor-*",
  "scripts/fwsecrets-e2e.ts",
  "scripts/mitm-e2e.ts",
  "scripts/meet-e2e",
  "scripts/meet-e2e.ts",
  "scripts/twilio-e2e",
  "scripts/upgrade-matrix",
  "scripts/upgrade-matrix.sh",
  "scripts/grant-complimentary.ts",
  "scripts/set-system-role.ts",
  "scripts/ship-cloud-init.ts",
  "scripts/build-base-image.ts",
  "scripts/hetzner-snapshot-check.ts",
  "scripts/refresh-server-prices.ts",
  // Built on the recovery tool's test servers (packages/recover, private): the stand-in firewall for
  // local development, and the backups test that restores through it.
  "scripts/dev-fake-mitm-box.ts",
  "app/(backups)/lib/backups.e2e.test.ts",
  // Tests that run the role's own checks from docs/ansible, outside the app (not published): the ready
  // pool's (the cloud's), and the first boot's cache.
  "app/(vm)/lib/ready-pool-local.test.ts",
  "app/(vm)/lib/ready-pool-worker.test.ts",
  "app/(vm)/lib/ready-pool-complete.test.ts",
  "app/(vm)/lib/first-boot-cache.test.ts",
];

/**
 * Only the public export leaves these out as well: it publishes the app's `package.json` without the
 * one private workspace package the app names (a dev dependency for one test), and without that test.
 * The console image keeps both: it installs with the private repo's lockfile, which lists them.
 */
/**
 * The app's package.json scripts that run something not published (the Playwright suite, the videos,
 * our website's screenshots, the scripts of NOT_PUBLISHED): openTree takes them out.
 */
export const SCRIPTS_NOT_PUBLISHED = [
  "dev:test-org",
  "dev:telegram",
  "dev:slack",
  "shots:site",
  "og:cards",
  "test:e2e",
  "test:e2e:ui",
  "test:e2e:debug",
  "remotion:dev",
  "remotion:render:merchant",
  "remotion:render:agency",
  "meet-e2e",
];

export const EXPORT_ONLY = {
  paths: ["app/(mitm)/lib/exit-allowance.e2e.test.ts"],
  devDependencies: ["@controlclaw/exit-relay"],
};

/**
 * The paths of `appDir` one entry names. A `*` in its last part matches any characters but `/`
 * (`docs/features/img/admin-*`, `content/blog/*.mdx`); every other entry is a path as it is.
 */
export function entryMatches(appDir, entry) {
  if (!entry.includes("*")) return existsSync(join(appDir, entry)) ? [entry] : [];
  const dir = dirname(entry);
  const re = new RegExp(`^${entry.slice(dir.length + 1).split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
  if (!existsSync(join(appDir, dir))) return [];
  return readdirSync(join(appDir, dir)).filter((name) => re.test(name)).map((name) => `${dir}/${name}`);
}

/** The paths of `appDir` a list names. */
function matching(appDir, list) {
  return list.flatMap((entry) => entryMatches(appDir, entry));
}

/** The private and unpublished paths still in the tree at `appDir` (none, for an open tree). */
export function privatePathsIn(appDir = APP) {
  return [...matching(appDir, EXCLUDED), ...matching(appDir, NOT_PUBLISHED)];
}

/**
 * Makes the tree at `appDir` the open edition, in place: the private paths and the unpublished ones
 * removed, the slots in their open form, and our website's pictures left out (the demo pages' and the
 * blog's, whose pages are private, and every file in the site's and the home page's folders that
 * nothing left in the app names: the docs at /docs use some of the site's, the default share card one
 * of the home's). `forExport` also applies EXPORT_ONLY. Never run it on a working tree.
 */
export function openTree(appDir, { forExport = false } = {}) {
  const pictures = websitePictures(appDir);
  for (const p of privatePathsIn(appDir)) rmSync(join(appDir, p), { recursive: true, force: true });
  for (const p of pictures) rmSync(join(appDir, p), { recursive: true, force: true });
  const file = join(appDir, "package.json");
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  for (const k of SCRIPTS_NOT_PUBLISHED) delete pkg.scripts?.[k];
  if (forExport) {
    for (const p of EXPORT_ONLY.paths) rmSync(join(appDir, p), { force: true });
    for (const d of EXPORT_ONLY.devDependencies) delete pkg.devDependencies?.[d];
  }
  writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
  const slots = writeSlots({ appDir, forceOpen: true });
  const dropped = dropMissingImages(appDir);
  return { slots, pictures: pictures.length, dropped };
}

/**
 * In every Markdown and MDX file of the tree, the image references whose file is gone (a screenshot
 * in NOT_PUBLISHED) are dropped, with the line when the image was alone on it, so /docs and the
 * feature docs read as text with no broken picture. Pictures on the web (http, https) are kept.
 * Returns how many were dropped.
 */
export function dropMissingImages(appDir) {
  const MD = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
  const HTML = /<(?:img|video|source)\b[^>]*\bsrc=["']([^"']+)["'][^>]*\/?>(?:\s*<\/video>)?/g;
  let dropped = 0;
  for (const rel of walkFiles(appDir)) {
    if (!/\.mdx?$/.test(rel)) continue;
    const file = join(appDir, rel);
    const text = readFileSync(file, "utf8");
    const gone = (target) => {
      if (/^(https?:|data:|#)/.test(target)) return false;
      const path = target.split(/[?#]/)[0];
      const full = path.startsWith("/") ? join(appDir, "public", path) : join(dirname(file), decodeURI(path));
      return !existsSync(full);
    };
    const drop = (m, target) => (gone(target) ? (dropped++, "\u0000") : m);
    const out = text
      .replace(MD, drop)
      .replace(HTML, drop)
      // A line that held only dropped pictures goes, and so does the blank line it leaves.
      .split("\n")
      .filter((line) => !(line.includes("\u0000") && line.replace(/\u0000/g, "").trim() === ""))
      .join("\n")
      .replace(/\u0000/g, "")
      .replace(/\n{3,}/g, "\n\n");
    if (out !== text) writeFileSync(file, out);
  }
  return dropped;
}

const SKIP_DIRS = new Set(["node_modules", ".next", ".source", ".turbo", "dist", "dist-box", "test-results", "playwright-report"]);

function walkFiles(root, dir = root) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : walkFiles(root, full);
    return [relative(root, full).split("\\").join("/")];
  });
}

function isPrivateIn(rel, privatePaths) {
  return privatePaths.some((p) => rel === p || rel.startsWith(`${p}/`));
}

/**
 * Our website's pictures in the tree at `appDir`, as paths relative to it: the demo pages' and the
 * blog's (their pages are private), and every file in the site's and the home page's folders that no
 * published file names (the docs at /docs use some of the site's, the default share card one of the
 * home's). Worked out from the published files only, so it is the same before and after openTree.
 */
export function websitePictures(appDir) {
  const privatePaths = privatePathsIn(appDir);
  const out = ["public/demo", "public/images/blog"].filter((p) => existsSync(join(appDir, p)));
  const text = walkFiles(appDir)
    .filter((f) => !f.startsWith("public/") && !isPrivateIn(f, privatePaths) && /\.(tsx?|mjs|cjs|js|mdx?|json|css)$/.test(f))
    .map((f) => readFileSync(join(appDir, f), "utf8"))
    .join("\n");
  for (const dir of ["public/images/site", "public/images/home"]) {
    for (const f of walkFiles(appDir, join(appDir, dir))) {
      if (!text.includes(`/${f.slice("public/".length)}`)) out.push(f);
    }
  }
  return out;
}



/**
 * Every slot: the file in `lib/edition/`, the folder that decides, and the two modules (paths relative
 * to `apps/saas`, without the extension). Both modules export the same names with the same types; the
 * open one is in the shared tree and is what a build without the folder gets.
 */
export const SEAMS = [
  // Billing (docs/plans/oss-fleet-seam.md "Billing").
  { slot: "billing.server.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.server", open: "lib/billing/none.server" },
  { slot: "billing.flags.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.flags", open: "lib/billing/none.flags" },
  { slot: "billing.rules.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.rules", open: "lib/billing/none.rules" },
  { slot: "billing.ui.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.ui", open: "lib/billing/none.ui" },
  { slot: "billing.banner.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.banner", open: "lib/billing/none.banner" },
  { slot: "billing.router.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.router", open: "lib/edition/open/billing.router" },
  { slot: "billing.tools.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.tools", open: "lib/edition/open/billing.tools" },
  { slot: "billing.webmcp.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.webmcp", open: "lib/edition/open/billing.webmcp" },
  { slot: "billing.inngest.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.inngest", open: "lib/edition/open/billing.inngest" },
  { slot: "billing.cron.ts", folder: "app/(payments)", cloud: "app/(payments)/edition/billing.cron", open: "lib/edition/open/billing.cron" },
  // The system admin panel and the sign-up funnel (docs/plans/oss-fleet-seam.md "Admin").
  { slot: "admin.server.ts", folder: "app/(admin)", cloud: "app/(admin)/edition/admin.server", open: "lib/admin/none.server" },
  { slot: "admin.ui.ts", folder: "app/(admin)", cloud: "app/(admin)/edition/admin.ui", open: "lib/admin/none.ui" },
  // The support address when SUPPORT_EMAIL is not set: the cloud's own, none in the open edition.
  { slot: "support.ts", folder: "app/(admin)", cloud: "app/(admin)/edition/support", open: "lib/edition/open/support" },
  { slot: "admin.router.ts", folder: "app/(admin)", cloud: "app/(admin)/edition/admin.router", open: "lib/edition/open/admin.router" },
  { slot: "admin.inngest.ts", folder: "app/(admin)", cloud: "app/(admin)/edition/admin.inngest", open: "lib/edition/open/admin.inngest" },
  // Our website.
  { slot: "site.router.ts", folder: "app/(site)", cloud: "app/(site)/edition/site.router", open: "lib/edition/open/site.router" },
  // Whether the pages use the site's favicon (lib/favicons.ts).
  { slot: "site.website.ts", folder: "app/(site)", cloud: "app/(site)/edition/site.website", open: "lib/edition/open/site.website" },
  { slot: "product.redirects.ts", folder: "app/(product)", cloud: "app/(product)/edition/product.redirects", open: "lib/edition/open/product.redirects" },
];

const SLOT_DIR = "lib/edition";

/** The text of one slot. Relative paths, so `next.config.ts` and plain `tsx` resolve it too. */
export function render(seam, cloud) {
  const target = cloud ? seam.cloud : seam.open;
  let spec = relative(join(APP, SLOT_DIR), join(APP, target)).split("\\").join("/");
  if (!spec.startsWith(".")) spec = `./${spec}`;
  const form = cloud ? "cloud" : "open";
  return [
    `// Generated by scripts/edition.mjs (${form} form: ${seam.folder} ${cloud ? "is here" : "is missing"}). Do not edit;`,
    "// see docs/plans/oss-fleet-seam.md.",
    `export * from "${spec}";`,
    "",
  ].join("\n");
}

/** Whether the cloud form applies: the deciding folder is on disk, and `--open` was not asked for. */
function cloudFor(seam, appDir, forceOpen) {
  return !forceOpen && existsSync(join(appDir, seam.folder));
}

/**
 * Writes the slots for the tree at `appDir`. Returns the slots that were (or, with `check`, would be)
 * rewritten.
 */
export function writeSlots({ appDir = APP, check = false, forceOpen = false } = {}) {
  const changed = [];
  for (const seam of SEAMS) {
    const file = join(appDir, SLOT_DIR, seam.slot);
    const text = render(seam, cloudFor(seam, appDir, forceOpen));
    const current = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (current === text) continue;
    changed.push(seam.slot);
    if (!check) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }
  return changed;
}

// `realpathSync`: on macOS a temporary folder is reached through a link (/var to /private/var), and
// argv[1] keeps the link while import.meta.url does not.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  if (process.argv[2] === "--open-tree") {
    // Only on a copy (scripts/console-image/build.sh, standalone/oss/export.sh): it deletes files.
    const appDir = process.argv[3];
    // A checkout has .git two folders up; the copies build.sh and export.sh make (git archive) do not.
    if (!appDir || existsSync(join(appDir, "../../.git"))) {
      console.error("--open-tree <copy of apps/saas>: it deletes files, so never in a git checkout");
      process.exit(2);
    }
    const { slots, pictures, dropped } = openTree(appDir, { forExport: process.argv.includes("--export") });
    console.log(`open tree: ${slots.length} slots rewritten, ${pictures} website pictures left out, ${dropped} references to pictures not published dropped from the docs`);
    process.exit(0);
  }
  const check = process.argv.includes("--check");
  const forceOpen = process.argv.includes("--open");
  const changed = writeSlots({ check, forceOpen });
  if (check && changed.length) {
    console.error(`lib/edition is out of date: ${changed.join(", ")}. Run node scripts/edition.mjs.`);
    process.exit(1);
  }
  if (!check && changed.length) console.log(`lib/edition: wrote ${changed.join(", ")}`);
}
