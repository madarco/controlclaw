import "server-only";
import { type TailnetRole, mintKeyBody } from "@/app/(vm)/lib/docker/console-tailnet";

/**
 * Keys for machines joining the owner's tailnet (docs/features/tailscale.md, "Remote access to a
 * console on one machine").
 *
 * - An OAuth client: the console gets an access token with the client's id and secret, then mints a
 *   key for one machine (single use, pre-approved, tagged, ten minutes). The client needs the
 *   `auth_keys` scope and must own the tags it asks for.
 * - A reusable auth key: it is the key for every machine, with the tags it was made with.
 *
 * Errors carry a sentence for the person; Tailscale's own answer is logged, never shown (it can
 * repeat what it was sent).
 */

export const TAILSCALE_API = "https://api.tailscale.com";

export type TailnetCredential = { kind: "oauth"; clientId: string; secret: string } | { kind: "authkey"; key: string };

export class TailnetApiError extends Error {}

type Fetch = typeof fetch;

async function call(f: Fetch, url: string, init: RequestInit, what: string): Promise<unknown> {
  let res: Response;
  try {
    res = await f(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new TailnetApiError("The console could not reach Tailscale (api.tailscale.com).", { cause: error });
  }
  if (!res.ok) {
    console.warn(`[tailnet-api] ${what}: HTTP ${res.status}`);
    if (res.status === 401) throw new TailnetApiError("Tailscale refused the OAuth client. Check its id and secret.");
    if (res.status === 403) throw new TailnetApiError("Tailscale refused: the OAuth client needs the Auth Keys scope (write) and the tag tag:controlclaw.");
    if (res.status === 400) throw new TailnetApiError("Tailscale refused the request. Check that the OAuth client has the tag tag:controlclaw, and that your tailnet's policy has the lines the console shows, where tag:controlclaw owns the three others.");
    throw new TailnetApiError(`Tailscale answered ${res.status} to ${what}.`);
  }
  return res.json().catch(() => null);
}

async function accessToken(f: Fetch, clientId: string, secret: string): Promise<string> {
  const j = (await call(
    f,
    `${TAILSCALE_API}/api/v2/oauth/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: secret, grant_type: "client_credentials" }).toString(),
    },
    "the token request",
  )) as { access_token?: unknown } | null;
  if (typeof j?.access_token !== "string" || !j.access_token) throw new TailnetApiError("Tailscale gave no access token for the OAuth client.");
  return j.access_token;
}

/** Why a box cannot join with this credential; null when it can. */
export const AUTHKEY_BOXES =
  "Agents and the firewall join with an OAuth client only. A reusable auth key is used for this console's own machine, and never leaves it: a box that holds it could add machines to your tailnet.";

/**
 * A key for one machine joining as `role`. A reusable auth key is the console's own and is never
 * handed to a box: only the console's machine joins with it.
 */
export async function mintTailnetKey(cred: TailnetCredential, role: TailnetRole, description: string, f: Fetch = fetch): Promise<string> {
  if (cred.kind === "authkey") {
    if (role !== "console") throw new TailnetApiError(AUTHKEY_BOXES);
    return cred.key;
  }
  const token = await accessToken(f, cred.clientId, cred.secret);
  const j = (await call(
    f,
    `${TAILSCALE_API}/api/v2/tailnet/-/keys`,
    { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(mintKeyBody(role, description)) },
    "the key request",
  )) as { key?: unknown } | null;
  if (typeof j?.key !== "string" || !j.key.startsWith("tskey-auth-")) throw new TailnetApiError("Tailscale gave no key.");
  return j.key;
}

/** The credential is usable: an OAuth client gets a token (nothing is minted), an auth key is taken as it is. */
export async function checkTailnetCredential(cred: TailnetCredential, f: Fetch = fetch): Promise<void> {
  if (cred.kind === "oauth") await accessToken(f, cred.clientId, cred.secret);
}

/**
 * Remove a machine this console made from the owner's tailnet: the one named `name` (its MagicDNS
 * name) that carries `tag`, the tag of that machine's role, and no other. The name of a box is the
 * box's own word, so a box's machine is matched by its role's tag alone: an agent that reports the
 * console's or the firewall's name never gets that machine removed. Needs the OAuth client's Devices
 * Core scope (write). Returns what happened, never throws: a leave or a delete goes on without it.
 */
export async function deleteTailnetDevice(
  cred: TailnetCredential,
  name: string,
  tag: string,
  f: Fetch = fetch,
): Promise<"deleted" | "absent" | "no-scope" | "failed"> {
  if (cred.kind !== "oauth") return "no-scope";
  const want = name.trim().toLowerCase().replace(/\.$/, "");
  try {
    const token = await accessToken(f, cred.clientId, cred.secret);
    const res = await f(`${TAILSCALE_API}/api/v2/tailnet/-/devices`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 403) return "no-scope";
    if (!res.ok) return "failed";
    const j = (await res.json().catch(() => null)) as { devices?: { id?: unknown; nodeId?: unknown; name?: unknown; tags?: unknown }[] } | null;
    const hit = (j?.devices ?? []).find(
      (d) =>
        typeof d.name === "string" &&
        d.name.toLowerCase().replace(/\.$/, "") === want &&
        Array.isArray(d.tags) &&
        d.tags.includes(tag),
    );
    if (!hit) return "absent";
    const id = typeof hit.nodeId === "string" ? hit.nodeId : typeof hit.id === "string" ? hit.id : null;
    if (!id) return "failed";
    const del = await f(`${TAILSCALE_API}/api/v2/device/${encodeURIComponent(id)}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    if (del.status === 403) return "no-scope";
    return del.ok || del.status === 404 ? "deleted" : "failed";
  } catch (error) {
    console.warn("[tailnet-api] a machine could not be removed", error instanceof Error ? error.message : error);
    return "failed";
  }
}

/** The OAuth client can read the tailnet's machines (Devices Core): it can remove the ones it made. */
export async function checkDevicesScope(cred: TailnetCredential, f: Fetch = fetch): Promise<boolean> {
  if (cred.kind !== "oauth") return false;
  try {
    const token = await accessToken(f, cred.clientId, cred.secret);
    const res = await f(`${TAILSCALE_API}/api/v2/tailnet/-/devices`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    return res.ok;
  } catch {
    return false;
  }
}
