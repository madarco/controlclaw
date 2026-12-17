import { consoleBaseUrl } from "@/lib/auth.cookies";

/**
 * The callback URL a customer registers in their own OAuth app, and the one the firewall's
 * runtime is configured with (`OOMOL_CONNECT_ORIGIN`). One URL for every organization: the
 * `state` the provider returns is what routes a callback to the right firewall.
 */
export function oauthRedirectUri(): string {
  // The console's own address, as sign-in resolves it (`lib/auth.cookies.ts`: BETTER_AUTH_URL, else a
  // Vercel deployment's VERCEL_URL). No made-up default: a host here is registered in customers' OAuth
  // apps and receives their codes, so with nothing set at all this is an error.
  const base = (process.env.NEXT_PUBLIC_APP_URL || consoleBaseUrl()).trim().replace(/\/+$/, "");
  if (!base) throw new Error("The console's URL is not set (NEXT_PUBLIC_APP_URL, BETTER_AUTH_URL or VERCEL_URL), so there is no OAuth callback URL");
  return `${base}/oauth/callback`;
}
