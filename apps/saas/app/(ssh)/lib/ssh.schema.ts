import { z } from "zod";
import type { SshGrantStatus } from "@/lib/db/schema/ssh";

/**
 * Types and inputs for rescue shell access (`docs/features/shell-access.md`).
 *
 * Shaped so the console reuses the channels consent UI unchanged — `useFirewallChange` wants
 * `summary`, `status`, `tofu`, `sentVia`, `attemptsLeft`, `expiresAt`, `error`, `stuck` — with
 * `tofu` always false, because this is the one change that never applies on first use.
 */

/** A queued grant the firewall never picked up within this window is shown as stuck. */
export const SSH_CHANGE_STUCK_MS = 2 * 60_000;

/**
 * The windows the console offers, and the cap: 1 hour, 3 hours, 24 hours, 2 days, 3 days.
 * 24 h is the default; 72 h is the most.
 */
export const SSH_WINDOW_HOURS = [1, 3, 24, 48, 72] as const;
export const SSH_DEFAULT_HOURS = 24;
export const SSH_MAX_HOURS = 72;

/** "1 hour", "3 hours": a window as a grant's summary says it. */
export function sshHoursText(hours: number): string {
  return `${hours} ${hours === 1 ? "hour" : "hours"}`;
}

export const startSupportAccessSchema = z.object({
  vmId: z.string().min(1),
  hours: z.number().int().min(1).max(SSH_MAX_HOURS),
  /** Why. Required, because an operator reading this later needs the customer's own words. */
  note: z.string().trim().min(1).max(500),
});

export const sshVmSchema = z.object({ vmId: z.string().min(1) });
export const sshGrantIdSchema = z.object({ grantId: z.string().min(1) });
export const confirmSupportAccessSchema = z.object({
  grantId: z.string().min(1),
  code: z.string().trim().min(4).max(16),
});

/** One grant, as the customer's page shows it. Never carries the key. */
export type SshGrantView = {
  id: string;
  vmId: string;
  summary: string;
  status: SshGrantStatus;
  /** Always false. Present so this shares `useFirewallChange` with channels and updates. */
  tofu: boolean;
  sentVia: string | null;
  attemptsLeft: number | null;
  /** The CODE's deadline, which is what the consent UI counts down. */
  expiresAt: string | null;
  error: string | null;
  createdAt: string;
  stuck: boolean;
  note: string | null;
  windowHours: number;
  sshUser: string | null;
  host: string | null;
  /** Whether that account is root for the window. True on both box kinds since T-70. */
  sudo: boolean;
  fingerprint: string | null;
  openedAt: string | null;
  /** The GRANT's deadline. */
  endsAt: string | null;
  closedAt: string | null;
  /** How many times an operator has asked for the key. The customer sees this. */
  readCount: number;
  lastReadAt: string | null;
  requestedBy: string | null;
};

/** What the Shell access section on an agent's or the firewall's page needs to draw itself. */
export type SshAccessView = {
  /** The box this is about, and which kind it is — a session sees different things on each. */
  vmId: string;
  boxKind: "agent" | "firewall";
  boxName: string;
  /** False on an unsecured dev box: there is no firewall to ask, so there is no consent to get. */
  supported: boolean;
  /** Why not, when `supported` is false. */
  unsupportedReason: string | null;
  /** Whether this session may grant access at all. */
  canManage: boolean;
  /** The grant in flight or currently open, if any. */
  active: SshGrantView | null;
  /** The last few, newest first. */
  recent: SshGrantView[];
  defaultHours: number;
  maxHours: number;
  windowOptions: number[];
};

// ---- the operator side (`app/(admin)/admin/support-access`) ----
//
// Here rather than in `ssh-admin.server.ts` because the admin table is a client component and
// that file is `server-only`: a value import of the page size from there would drag the server
// module into the browser bundle.

export const SSH_ADMIN_PAGE_SIZE = 25;

/** One grant as the operator page shows it. Never carries the key — that has its own call. */
export type SshAdminRow = {
  id: string;
  organizationId: string;
  organizationName: string | null;
  vmId: string;
  vmName: string | null;
  boxKind: "agent" | "firewall";
  status: SshGrantStatus;
  summary: string;
  note: string | null;
  /** The email of the person in the organisation who granted it. */
  grantedBy: string | null;
  sshUser: string | null;
  host: string | null;
  sudo: boolean;
  fingerprint: string | null;
  openedAt: string | null;
  endsAt: string | null;
  closedAt: string | null;
  /** Whether the control plane still holds a usable key. False once the window has ended. */
  hasKey: boolean;
  readCount: number;
  lastReadAt: string | null;
  lastReadBy: string | null;
};

export type SshAdminList = { rows: SshAdminRow[]; total: number; page: number; canReadKey: boolean };

/** The file the key goes in: the name the ssh command uses and the name "Download key" saves. */
export function rescueKeyFileName(grantId: string): string {
  return `cc-rescue-${grantId.slice(0, 8)}`;
}

/** What "Get the key" hands back, once. */
export type SupportKey = {
  grantId: string;
  privateKey: string;
  /** Ready to paste, once the key is in a file next to it. */
  command: string;
  sshUser: string;
  host: string;
  fingerprint: string | null;
  endsAt: string | null;
  sudo: boolean;
  boxKind: "agent" | "firewall";
};
