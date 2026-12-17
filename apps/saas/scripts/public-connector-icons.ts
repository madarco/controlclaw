import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
// Relative, not the package path: next.config.ts imports this file, and the config loader does not
// compile TypeScript it reaches through node_modules.
import { CONNECTOR_VERSION } from "../../../packages/console-ui/src/lib/connector-version";

/**
 * Copies the app logos (`packages/console-ui/connector-icons/<service>.webp`) to
 * `public/connector-icons/<CONNECTOR_VERSION>/`, so they are served as static files at the URL
 * `connectorIconUrl` builds. `next.config.ts` calls it, so `next dev` and every `next build` have
 * them, however the build is started. The copy is gitignored: the logos are kept once, in
 * console-ui, where the firewall's panel packs them from too.
 *
 * A file already copied, with the same size and time, is left alone, since the config is loaded by
 * more than one process. Folders of an older version are removed: their URLs were never served
 * after a version change. See docs/features/integrations.md, "App logos".
 */
export function copyConnectorIcons(appDir: string): void {
  const source = join(appDir, "..", "..", "packages", "console-ui", "connector-icons");
  const root = join(appDir, "public", "connector-icons");
  if (!existsSync(source)) return;
  if (existsSync(root)) {
    for (const entry of readdirSync(root)) if (entry !== CONNECTOR_VERSION) rmSync(join(root, entry), { recursive: true, force: true });
  }
  const target = join(root, CONNECTOR_VERSION);
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (!name.endsWith(".webp")) continue;
    const from = statSync(join(source, name));
    const to = join(target, name);
    if (existsSync(to)) {
      const copied = statSync(to);
      if (copied.size === from.size && copied.mtimeMs >= from.mtimeMs) continue;
    }
    copyFileSync(join(source, name), to);
  }
}
