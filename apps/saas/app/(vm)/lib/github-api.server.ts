import "server-only";

/**
 * Headers for the console's reads of the public ansible repos on GitHub (update-available.server.ts,
 * releases.server.ts). The token is honored when the deployment has one; the lookups work without
 * it. A token only raises the rate limit: the repos are public and nothing here writes.
 */
export function githubHeaders(accept: string): Record<string, string> {
  const headers: Record<string, string> = { accept, "user-agent": "controlclaw-console" };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}
