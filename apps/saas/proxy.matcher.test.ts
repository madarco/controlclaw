/**
 * The proxy's matcher must leave every favicon file alone: a signed-out request for one that the
 * matcher covers gets a redirect to /login, and the browser shows no icon.
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx proxy.matcher.test.ts
 */
import assert from "node:assert/strict";
import { config } from "./proxy";
import { CONSOLE_ICONS, SITE_ICONS } from "./lib/favicons";

const matcher = new RegExp(`^${config.matcher[0]}$`);

function iconUrls(icons: typeof SITE_ICONS): string[] {
  if (!icons || typeof icons !== "object" || Array.isArray(icons) || icons instanceof URL) return [];
  const urls: string[] = [];
  for (const list of [icons.icon, icons.apple]) {
    for (const item of Array.isArray(list) ? list : list ? [list] : []) {
      if (typeof item === "string") urls.push(item);
      else if (item instanceof URL) urls.push(item.pathname);
      else urls.push(String(item.url));
    }
  }
  return urls;
}

let fails = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    fails++;
    console.log(`  ❌ ${name}: ${(err as Error).message}`);
  }
}

const icons = [...iconUrls(SITE_ICONS), ...iconUrls(CONSOLE_ICONS)];
check("finds the favicon files", () => assert.equal(icons.length, 6));
for (const url of icons) {
  check(`does not match ${url}`, () => assert.equal(matcher.test(url), false));
}
check("still matches /dashboard", () => assert.equal(matcher.test("/dashboard"), true));
// A console with no website redirects `/` in the proxy (lib/console-root.ts).
check("matches /", () => assert.equal(matcher.test("/"), true));

if (fails) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
