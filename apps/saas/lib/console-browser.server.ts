import "server-only";
import { headers } from "next/headers";
import { consoleBaseUrl } from "./auth.cookies";

/**
 * Whether the request being handled came to the console's own base address (`BETTER_AUTH_URL`,
 * `http://localhost:3000` on a console on one machine): a browser on the console's machine. Links
 * for it stay on that machine's names (`.localhost`), which it can open and a `ts.net` name it may
 * not resolve. False outside a request (an MCP tool, a job) and on any other address.
 */
export async function requestOnConsoleMachine(): Promise<boolean> {
  const base = consoleBaseUrl();
  if (!base) return false;
  try {
    const host = (await headers()).get("host")?.toLowerCase();
    return !!host && host === new URL(base).host.toLowerCase();
  } catch {
    return false;
  }
}
