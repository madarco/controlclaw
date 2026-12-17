import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The one-time setup token of a self-hosted console's first run (docs/features/self-hosted.md).
 *
 * While the database has no user, the console prints a token to its log at start, and again when
 * somebody opens `/setup` with none made yet in this process. The setup page asks for it, so a
 * console that is reachable from the internet cannot be claimed by whoever finds it first: only
 * someone who can read the log can create the first account. Same idea as the standalone panel's
 * first run (docs/standalone/panel.md).
 *
 * Only the newest token works. It lives in this process's memory (on `globalThis`, so the
 * instrumentation hook and the routes, which Next.js bundles apart, share it), so a restart prints
 * a new one and the old one stops working. It is never written to the database or a file.
 */

type TokenState = { hash: Buffer | null };
const store = globalThis as typeof globalThis & { __controlclawSetupToken?: TokenState };
const state: TokenState = (store.__controlclawSetupToken ??= { hash: null });

function digest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/** Make a new token, forget the previous one, and print it. Returns the token (for tests). */
export function issueSetupToken(log: (line: string) => void = (line) => console.log(line)): string {
  const token = randomBytes(18).toString("base64url");
  state.hash = digest(token);
  log(`[setup] no account yet: open /setup on this console and enter this one-time setup token: ${token}`);
  return token;
}

/** A token exists in this process. */
export function hasSetupToken(): boolean {
  return state.hash !== null;
}

/** The token typed matches the newest one. Constant time; false when there is none. */
export function setupTokenMatches(token: string): boolean {
  if (!state.hash || !token) return false;
  return timingSafeEqual(digest(token.trim()), state.hash);
}

/** The first account exists: no token works any more. */
export function clearSetupToken(): void {
  state.hash = null;
}
