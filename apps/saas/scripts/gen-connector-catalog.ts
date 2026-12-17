/**
 * Regenerate the checked-in OpenConnector catalog from the pinned runtime.
 *
 * The catalog — which providers exist, what each needs to be connected, how many actions it has —
 * is public data that never changes for a pinned version, so the console reads it from disk
 * instead of asking the org's firewall for it. Only live state (is an OAuth client configured on
 * *this* firewall, which connections exist) goes through the command queue.
 *
 * Run it against the pinned image, then commit both files:
 *
 *   docker run --rm -d --name oc-catalog -p 127.0.0.1:3399:3000 \
 *     -e OOMOL_CONNECT_ADMIN_TOKEN=local -e OOMOL_CONNECT_DATA_DIR=/tmp/oc \
 *     ghcr.io/oomol-lab/open-connector:<CONNECTOR_VERSION>
 *   npx tsx scripts/gen-connector-catalog.ts http://127.0.0.1:3399 local
 *
 * `connector-catalog.json` is the index the Integrations page searches; `connector-setup.json`
 * holds the per-provider credential descriptors and is imported only when a dialog needs one;
 * `connector-actions.json` lists each provider's actions with what they do (read, write,
 * destructive), for the Apps rules dialog, read on the server one app at a time.
 *
 * Then it runs `gen-connector-icons.ts`, which downloads each app's logo from OOMOL's public catalog
 * into `packages/console-ui/connector-icons/` (64x64 WebP) and sets `icon: true` in the index for
 * the apps that have one. Commit the changed logos too. `--no-icons` skips that step.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateIcons } from "./gen-connector-icons";

const args = process.argv.slice(2).filter((a) => a !== "--no-icons");
const withIcons = !process.argv.includes("--no-icons");
const base = (args[0] ?? "http://127.0.0.1:3399").replace(/\/$/, "");
const adminToken = args[1] ?? process.env.OOMOL_CONNECT_ADMIN_TOKEN ?? "";
const outDir = join(import.meta.dirname, "..", "app", "(integrations)", "lib");

type RawProvider = {
  service: string;
  displayName: string;
  categories?: string[];
  authTypes?: string[];
  description?: string | null;
  homepageUrl?: string | null;
  execution?: { actionCount?: number };
  actions?: Array<{ name?: string; operationType?: string }>;
  setup?: unknown[];
};

async function main() {
  const res = await fetch(`${base}/api/providers`, { headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : {} });
  if (!res.ok) throw new Error(`GET /api/providers → HTTP ${res.status}`);
  const raw = (await res.json()) as RawProvider[];
  console.log(`[catalog] ${raw.length} providers from ${base}`);

  const index = raw
    .map((p) => ({
      service: p.service,
      name: p.displayName,
      categories: p.categories ?? [],
      authTypes: p.authTypes ?? [],
      actions: p.execution?.actionCount ?? p.actions?.length ?? 0,
      ...(p.description ? { desc: p.description.slice(0, 240) } : {}),
      ...(p.homepageUrl ? { home: p.homepageUrl } : {}),
    }))
    .sort((a, b) => a.service.localeCompare(b.service));
  const setup: Record<string, unknown[]> = {};
  for (const p of raw) if (p.setup?.length) setup[p.service] = p.setup;

  // The index is searched by the shared views (the console and the firewall's panel).
  writeFileSync(join(outDir, "../../../../../packages/console-ui/src/lib/connector-catalog.json"), JSON.stringify(index) + "\n");
  writeFileSync(join(outDir, "connector-setup.json"), JSON.stringify(setup) + "\n");
  // `[name, kind]` per action, kind `r`, `w` or `d`: 17,000 actions, so the file stays small. An action
  // with no kind (or one this does not know) is `d`, as the firewall's Apps rules count it.
  const actions: Record<string, Array<[string, string]>> = {};
  for (const p of raw) {
    const list = (p.actions ?? []).filter((a) => typeof a.name === "string").map((a) => [a.name!, a.operationType === "read" ? "r" : a.operationType === "write" ? "w" : "d"] as [string, string]);
    if (list.length) actions[p.service] = list.sort((a, b) => a[0].localeCompare(b[0]));
  }
  writeFileSync(join(outDir, "connector-actions.json"), JSON.stringify(actions) + "\n");
  console.log(`[catalog] wrote ${index.length} index entries and ${Object.keys(setup).length} setup descriptors`);
  if (withIcons) await generateIcons();
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
