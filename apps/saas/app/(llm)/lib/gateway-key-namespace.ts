/**
 * Which environment an included-AI key at the gateway belongs to (docs/features/included-ai-tokens.md).
 *
 * Production, previews and every dev database keep their keys in the same Vercel team. A key is
 * named `cc-<namespace>-<organizationId>`, and the hourly orphan sweep deletes keys in its own
 * namespace that its database does not claim. Two databases that share a namespace therefore
 * delete each other's live keys.
 *
 * Pure functions only (no DB, no `server-only`) so the unit tests can run them.
 */

export const KEY_NAME_PREFIX = "cc-";

/** Longest namespace, after sanitising. Unchanged from before per-database namespaces. */
const MAX_NAMESPACE = 20;
/** Length of the per-database id appended to a dev namespace. */
export const INSTANCE_ID_LENGTH = 8;
/** What is left of a dev namespace's human-readable start once the id is appended. */
const DEV_PREFIX_MAX = MAX_NAMESPACE - INSTANCE_ID_LENGTH;

/**
 * Deployments whose database is theirs alone (`production`, `preview`): their namespace is exactly
 * what it was before per-database namespaces, so their existing keys are still recognised as
 * theirs and none of them is orphaned or renamed.
 */
const SHARED_DEPLOYMENTS = new Set(["production", "preview"]);

export type NamespaceEnv = {
  AI_GATEWAY_KEY_NAMESPACE?: string;
  VERCEL_ENV?: string;
};

function sanitize(raw: string): string {
  return raw.replace(/[^a-z0-9-]/gi, "");
}

/**
 * The namespace of a production or preview deployment, or null for anything else (a laptop, an
 * agent box, CI, `vercel dev`). Kept byte for byte as it was: `production` and `preview` unless
 * `AI_GATEWAY_KEY_NAMESPACE` overrides it.
 */
export function sharedDeploymentNamespace(env: NamespaceEnv): string | null {
  if (!env.VERCEL_ENV || !SHARED_DEPLOYMENTS.has(env.VERCEL_ENV)) return null;
  return sanitize(env.AI_GATEWAY_KEY_NAMESPACE || env.VERCEL_ENV).slice(0, MAX_NAMESPACE) || "local";
}

/**
 * The namespace for this process. A dev database gets its own: the human prefix
 * (`AI_GATEWAY_KEY_NAMESPACE`, else `VERCEL_ENV`, else `local`) cut to 12 characters, then the
 * database's 8-character id. The dev `.env` sets `AI_GATEWAY_KEY_NAMESPACE=devtest` and is copied
 * into every agent box, so the prefix alone would be shared by all of them.
 *
 * A dev namespace has no hyphen. Key names are split on hyphens, and an org id can contain them,
 * so a namespace with one could not be told from a shorter namespace plus an org id. It also
 * keeps processes still running the old code (which sweep everything under `cc-devtest-`) away
 * from the new keys: `cc-devtestab12cd34-…` does not start with `cc-devtest-`.
 */
export function keyNamespaceFor(env: NamespaceEnv, instanceId: string): string {
  const shared = sharedDeploymentNamespace(env);
  if (shared) return shared;
  const prefix = sanitize(env.AI_GATEWAY_KEY_NAMESPACE || env.VERCEL_ENV || "local")
    .replace(/-/g, "")
    .toLowerCase()
    .slice(0, DEV_PREFIX_MAX);
  const id = instanceId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, INSTANCE_ID_LENGTH);
  if (id.length !== INSTANCE_ID_LENGTH) throw new Error("The database id for the AI Gateway key namespace is malformed");
  return `${prefix || "local"}${id}`;
}

export function keyNameIn(namespace: string, organizationId: string): string {
  return `${KEY_NAME_PREFIX}${namespace}-${organizationId}`;
}

/**
 * True when `name` was made by `keyNameIn(namespace, …)`. The namespace has to match whole
 * hyphen-separated segments: `devtest` does not claim `cc-devtest2-…` or `cc-devtestab12cd34-…`.
 */
export function isKeyInNamespace(name: string | null | undefined, namespace: string): boolean {
  if (!name || !namespace || !name.startsWith(KEY_NAME_PREFIX)) return false;
  const segments = name.slice(KEY_NAME_PREFIX.length).split("-");
  const own = namespace.split("-");
  if (segments.length <= own.length) return false;
  if (own.some((s, i) => segments[i] !== s)) return false;
  // Something has to be left for the org id.
  return segments.slice(own.length).join("-").length > 0;
}

/** A new per-database id: 8 random lowercase letters and digits. */
export function newInstanceId(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  // 252 is the largest multiple of 36 under 256: bytes above it are dropped to keep it uniform.
  let out = "";
  while (out.length < INSTANCE_ID_LENGTH) {
    for (const b of random(16)) {
      if (b < 252 && out.length < INSTANCE_ID_LENGTH) out += alphabet[b % 36];
    }
  }
  return out;
}
