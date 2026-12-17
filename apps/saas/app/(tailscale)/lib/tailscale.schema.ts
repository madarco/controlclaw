import { z } from "zod";
import type { AgentTailscaleState, TailscaleChangeKind, TailscaleChangeStatus } from "@/lib/db/schema/tailscale";
import type { BoxRead } from "@/app/(vm)/lib/box-read";

/**
 * Shared types and input validation for the Tailscale section
 * (`apps/saas/docs/features/tailscale.md`). No server imports: the client bundles this.
 */

/** The shell user on an agent box. It exists on every box; the Ansible role creates it. */
export const TAILSCALE_SHELL_USER = "controlclaw";

/** Where the owner makes an auth key. Linked from the section so nobody has to hunt for it. */
export const TAILSCALE_KEYS_URL = "https://login.tailscale.com/admin/settings/keys";

/**
 * A change queued but never picked up is called stuck after this, the same wording and window the
 * agent-update section uses.
 */
export const TAILSCALE_CHANGE_STUCK_MS = 20_000;

/**
 * Tailscale auth keys are `tskey-auth-<keyID>-<secret>`. Checked here so a typo is a form error
 * rather than a round trip to the firewall and a failed `tailscale up` two minutes later. OAuth
 * client secrets (`tskey-client-…`) are deliberately NOT accepted: they mint keys of their own and
 * are a standing credential, which is exactly what this feature is built to avoid holding.
 */
export const TAILSCALE_AUTH_KEY_RE = /^tskey-auth-[A-Za-z0-9]+-[A-Za-z0-9]+$/;

export const joinTailscaleSchema = z.object({
  vmId: z.string().min(1),
  authKey: z
    .string()
    .trim()
    .min(1, "Paste the auth key from your Tailscale admin console.")
    .max(200)
    .regex(TAILSCALE_AUTH_KEY_RE, "A Tailscale auth key starts with tskey-auth-. Generate one in your Tailscale admin console."),
  ssh: z.boolean().default(true),
});
export type JoinTailscaleInput = z.infer<typeof joinTailscaleSchema>;

export const vmIdSchema = z.object({ vmId: z.string().min(1) });
export const changeIdSchema = z.object({ changeId: z.string().min(1) });
export const confirmTailscaleChangeSchema = z.object({ changeId: z.string().min(1), code: z.string().min(1).max(12) });

export type TailscaleChangeView = {
  id: string;
  vmId: string;
  kind: TailscaleChangeKind;
  summary: string;
  status: TailscaleChangeStatus;
  tofu: boolean;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  createdAt: string;
  stuck: boolean;
};

/** What the box says about itself right now, when it could be reached. */
export type TailscaleNodeView = {
  /** The MagicDNS name, e.g. `marco-bot.tail1234.ts.net`. */
  name: string | null;
  ip: string | null;
  ssh: boolean;
  /** When this was last heard. */
  at: string | null;
};

export type TailscaleView = {
  vmId: string;
  agentName: string;
  canManage: boolean;
  state: AgentTailscaleState;
  node: TailscaleNodeView | null;
  lastError: string | null;
  /** Null until the box has a tailnet name; otherwise the exact line to paste into a terminal. */
  sshCommand: string | null;
  /**
   * Why joining is not on offer, in the owner's words. Null when the button works. An unsecured
   * box has no firewall to carry the key, which is the only refusal that is about the box itself.
   */
  blocked: string | null;
  pending: TailscaleChangeView | null;
  recent: TailscaleChangeView[];
  /**
   * Whether the box's own tailnet identity was read for this view. `deferred` means the numbers
   * here are the last ones it reported and somebody is about to ask again — the section renders
   * the same either way, it only decides how soon the client asks. See `BoxRead`.
   */
  boxRead: BoxRead;
  /**
   * Remote access with Tailscale on a self-hosted console: on, and whether the firewall can put this
   * agent on the tailnet with no key typed (`tailnet_serve`). Absent: off, or not a self-hosted console.
   */
  remoteAccess?: { canServe: boolean; oauth: boolean };
};

export function sshCommandFor(name: string | null): string | null {
  return name ? `ssh ${TAILSCALE_SHELL_USER}@${name}` : null;
}
