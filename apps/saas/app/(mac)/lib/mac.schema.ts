import { z } from "zod";
import type { DeviceChangeKind, DeviceChangeStatus } from "@/lib/db/schema/mac-devices";
import type { BoxRead } from "@/app/(vm)/lib/box-read";
import { TAILSCALE_SHELL_USER } from "@/app/(tailscale)/lib/tailscale.schema";

/**
 * Shared types and input validation for the "Connect the Mac app" section
 * (`apps/saas/docs/features/mac-app.md`). No server imports: the client bundles this.
 */

/**
 * The shell user on an agent box, and the user the Mac app's SSH mode signs in as. The same account
 * the Tailscale section hands out a shell for, so it is that constant and not a second copy: the two
 * would have to be changed together, and a box only has one.
 */
export const MAC_SSH_USER = TAILSCALE_SHELL_USER;

/** OpenClaw's gateway port. Loopback-only on our boxes; the app forwards it over SSH. */
export const MAC_GATEWAY_PORT = 18789;

/** Where the app is downloaded, and the page that documents the settings below. */
export const MAC_APP_DOCS_URL = "https://docs.openclaw.ai/platforms/mac/remote";

/**
 * A change queued but never picked up is called stuck after this — the same wording and window the
 * Tailscale and agent-update sections use.
 */
export const DEVICE_CHANGE_STUCK_MS = 20_000;

/**
 * OpenClaw's ids for a pending request and a paired device. Checked here so a mangled id is a form
 * error rather than a round trip to the firewall and a failed CLI call two minutes later; the
 * pattern is OpenClaw's own (`PAIRING_CONNECT_REQUEST_ID_PATTERN`, 2026.9.6).
 */
export const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const deviceId = z.string().trim().min(1).max(128).regex(DEVICE_ID_RE, "That doesn’t look like a device id.");

export const vmIdSchema = z.object({ vmId: z.string().min(1) });
export const changeIdSchema = z.object({ changeId: z.string().min(1) });
export const confirmDeviceChangeSchema = z.object({ changeId: z.string().min(1), code: z.string().min(1).max(12) });
export const deviceRequestSchema = z.object({ vmId: z.string().min(1), requestId: deviceId });
export const deviceRemoveSchema = z.object({ vmId: z.string().min(1), deviceId });

export type DeviceRequestInput = z.infer<typeof deviceRequestSchema>;
export type DeviceRemoveInput = z.infer<typeof deviceRemoveSchema>;

export type DeviceChangeView = {
  id: string;
  vmId: string;
  kind: DeviceChangeKind;
  targetId: string;
  targetLabel: string | null;
  summary: string;
  status: DeviceChangeStatus;
  tofu: boolean;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  createdAt: string;
  stuck: boolean;
};

/** A device waiting to be let in, as the box reported it. */
export type PendingDeviceView = {
  requestId: string;
  deviceId: string;
  /** What the device calls itself, already fallen back to something printable. */
  name: string;
  /** "macOS", "Linux", … — the device's own word, tidied. */
  platform: string | null;
  /** Whether this is an operator (a person driving the agent) or a node lending it a machine. */
  kind: "operator" | "node" | "browser" | "other";
  scopes: string[];
  /** ISO, from the gateway's own clock. */
  at: string | null;
};

/** A device the gateway has already approved. */
export type PairedDeviceView = {
  deviceId: string;
  name: string;
  platform: string | null;
  kind: "operator" | "node" | "browser" | "other";
  scopes: string[];
  connected: boolean;
  approvedAt: string | null;
  lastSeenAt: string | null;
  /**
   * Why Remove is not offered for this one, in the owner's words. Null when it is. The console's
   * own browser sessions are the case that matters: they pair themselves on every **Open** and
   * removing one only logs the person out of a tab they are probably reading.
   */
  removeBlocked: string | null;
};

/**
 * The exact lines to type into the Mac app's settings. Built here so the copy buttons, the doc and
 * the test all agree.
 *
 * This is the **SSH** route: the app opens `ssh -N -L` to the box over the owner's tailnet and talks
 * to the gateway on the forwarded port. The gateway stays bound to loopback and no port is published,
 * which is the strictest reading of "no public port" — see `apps/saas/docs/features/mac-app.md` for
 * the `tailscale serve` alternative and what it buys.
 */
export type MacConnectSettings = {
  /** `gateway.remote.transport`. */
  mode: "ssh";
  /** What goes in "SSH target": `controlclaw@<agent>.<tailnet>.ts.net`. */
  sshTarget: string;
  /** Both the local and the remote gateway port. */
  port: number;
  /** The equivalent one-liner, for somebody who would rather use the CLI. */
  cliCommand: string;
  /**
   * How the owner reads the agent's gateway token, on the shell they already have.
   *
   * Deliberately a command and not a value: the token is the credential that drives the agent, it
   * lives in a `0600` file on the box, and ControlClaw does not hold it or pass it on. Printing it
   * in the console would put us back in the path this whole feature exists to stay out of.
   */
  tokenCommand: string;
};

export type MacAppView = {
  vmId: string;
  agentName: string;
  canManage: boolean;
  /** Members see the list; only owners and admins can change it. */
  canView: boolean;
  /**
   * Null until the agent is on a tailnet — the section then points at the Tailscale section
   * instead of offering settings that would not work.
   */
  connect: MacConnectSettings | null;
  pending: PendingDeviceView[];
  paired: PairedDeviceView[];
  /** The box could not read its own list (busy, restarting, or built before this feature). */
  listError: { busy: boolean; message: string } | null;
  /** Why nothing can be changed right now, in the owner's words. Null when the buttons work. */
  blocked: string | null;
  change: DeviceChangeView | null;
  recent: DeviceChangeView[];
  boxRead: BoxRead;
};

/**
 * What kind of client a device is, from what OpenClaw reports about it. Only used for a label and a
 * sort order, so an unrecognised client is `other` rather than an error.
 *
 * `browser` is picked out because those are the console's own **Open** sessions: they pair
 * themselves through the login shim (`apps/saas/docs/features/agent-access.md`) and an owner who
 * removes one has only signed a tab out, which is not what the button looks like it does.
 */
export function deviceKind(d: { clientMode: string | null; clientId: string | null; role: string | null; browserOrigin: string | null }): PendingDeviceView["kind"] {
  if (d.browserOrigin) return "browser";
  if (d.clientMode === "node" || d.role === "node") return "node";
  if (d.clientMode === "operator" || d.role === "operator" || d.clientId?.includes("mac")) return "operator";
  return "other";
}

/** OpenClaw's platform strings are lower-case ids; these are what a person calls them. */
export function prettyPlatform(platform: string | null, family: string | null): string | null {
  const p = (platform ?? "").toLowerCase();
  if (p === "darwin" || p === "macos" || p === "mac") return family && family !== "Mac" ? `macOS (${family})` : "macOS";
  if (p === "ios") return family ? `iOS (${family})` : "iOS";
  if (p === "linux") return family && family.toLowerCase() !== "linux" ? `Linux (${family})` : "Linux";
  if (p === "win32" || p === "windows") return "Windows";
  return family ?? (platform || null);
}

/** `ssh -N -L 18789:127.0.0.1:18789 controlclaw@<agent>.<tailnet>.ts.net`, for the CLI-minded. */
export function macCliCommand(tailnetName: string): string {
  return `ssh -N -L ${MAC_GATEWAY_PORT}:127.0.0.1:${MAC_GATEWAY_PORT} ${MAC_SSH_USER}@${tailnetName}`;
}

/** Where the box keeps the gateway token, as the Ansible role writes it (mode 0600, this user). */
export const MAC_TOKEN_PATH = "/opt/controlclaw/keys/openclaw_gateway_token";

export function macTokenCommand(tailnetName: string): string {
  return `ssh ${MAC_SSH_USER}@${tailnetName} cat ${MAC_TOKEN_PATH}`;
}

export function macConnectSettings(tailnetName: string | null): MacConnectSettings | null {
  if (!tailnetName) return null;
  return {
    mode: "ssh",
    sshTarget: `${MAC_SSH_USER}@${tailnetName}`,
    port: MAC_GATEWAY_PORT,
    cliCommand: macCliCommand(tailnetName),
    tokenCommand: macTokenCommand(tailnetName),
  };
}
