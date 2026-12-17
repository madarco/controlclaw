import { z } from "zod";
import type { AgentTailscaleState } from "@/lib/db/schema/tailscale";
import type { ConsoleTailnetCredential, ConsoleTailnetState } from "@/lib/db/schema/console-tailnet";
import { DEFAULT_NODE_NAME, NODE_NAME_RE, TAILNET_CLIENT_TAG, TAILNET_TAGS } from "@/app/(vm)/lib/docker/console-tailnet";

/**
 * Remote access with Tailscale (docs/features/tailscale.md, "Remote access to a console on one
 * machine"): the input, the view and the tailnet policy the owner adds. No server imports: the
 * client bundles this.
 */

/** Where the owner makes an OAuth client. */
export const TAILSCALE_OAUTH_URL = "https://login.tailscale.com/admin/settings/oauth";
/** Where the owner edits the tailnet policy. */
export const TAILSCALE_POLICY_URL = "https://login.tailscale.com/admin/acls/file";
/** Where HTTPS certificates are turned on. */
export const TAILSCALE_DNS_URL = "https://login.tailscale.com/admin/dns";

export const connectRemoteAccessSchema = z.object({
  /** An OAuth client's id; needed with an OAuth client secret only. */
  clientId: z.string().trim().max(100).optional(),
  secret: z
    .string()
    .trim()
    .min(1, "Paste the OAuth client secret or the auth key.")
    .max(200)
    .regex(/^tskey-(client|auth)-[A-Za-z0-9]+-[A-Za-z0-9]+$/, "A Tailscale OAuth client secret starts with tskey-client-, an auth key with tskey-auth-."),
  nodeName: z
    .string()
    .trim()
    .toLowerCase()
    .regex(NODE_NAME_RE, "Lowercase letters, digits and dashes, up to 63.")
    .default(DEFAULT_NODE_NAME),
  agentsJoin: z.boolean().default(true),
});
export type ConnectRemoteAccessInput = z.output<typeof connectRemoteAccessSchema>;

export const turnOnAgentSchema = z.object({ vmId: z.string().min(1) });

export type RemoteAccessView = {
  /** Why this console cannot have it (the cloud, a console not in its container); null when it can. */
  unavailable: string | null;
  connected: boolean;
  credential: ConsoleTailnetCredential | null;
  nodeName: string | null;
  state: ConsoleTailnetState | null;
  /** `https://<node>.<tailnet>.ts.net` once the console is on the tailnet. */
  url: string | null;
  httpsOn: boolean | null;
  /** The OAuth client can remove the machines it made (Devices Core); false: they stay listed. */
  devicesScope: boolean | null;
  lastError: string | null;
  agentsJoin: boolean;
  /** The organization's firewall: whether it can serve its pages on the tailnet (`tailnet_serve`), and whether it does. */
  firewall: { canServe: boolean; state: AgentTailscaleState | null; name: string | null };
  /** Agents on the tailnet now. */
  agentsOn: number;
  tags: typeof TAILNET_TAGS;
  /** The lines to add to the tailnet policy. */
  policy: string;
};

/**
 * What the owner adds to the tailnet policy: the three tags, owned by admins and by the OAuth
 * client's own tag (`tag:controlclaw`, which no machine carries), and members reaching them on 443
 * only. Nothing tagged reaches anything: no rule has a tag as its source. No `ssh` rule: Remote
 * access gives no shell.
 */
export function tailnetPolicy(): string {
  const tags = Object.values(TAILNET_TAGS);
  return JSON.stringify(
    {
      tagOwners: {
        [TAILNET_CLIENT_TAG]: ["autogroup:admin"],
        ...Object.fromEntries(tags.map((t) => [t, ["autogroup:admin", TAILNET_CLIENT_TAG]])),
      },
      grants: [{ src: ["autogroup:member"], dst: tags, ip: ["tcp:443"] }],
    },
    null,
    2,
  );
}
