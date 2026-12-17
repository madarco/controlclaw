import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema";
import { eq, and } from "drizzle-orm";
import { agentHostname, type HostedBox } from "@/app/(agents)/lib/agent-domain";

/**
 * Relaying an unlock to a box whose disk is shut (`docs/plans/disk-encryption.md` §6.2).
 *
 * The control plane is a **pipe** here and nothing else. It carries:
 *
 *   box → owner   a boot id, this boot's public key, a signature over them, and the passphrase sealed
 *                 to the organization's recovery key — ciphertext we cannot open;
 *   owner → box   that passphrase, re-sealed to this boot's public key — ciphertext we cannot open
 *                 either.
 *
 * We never see a passphrase. What we *could* do, if ControlClaw were taken over, is serve the browser
 * a page that keeps a copy — which is why §6.3 exists and why the docs say so in those words rather
 * than implying this path is operator-proof. It is not, and the one that is does not involve us.
 *
 * The box side is on port 3101 behind Caddy at `/__cc/disk/*`, not the vm-agent's `/__cc/agent/*`:
 * when the disk is shut the vm-agent is not running, because its keys are inside the container.
 */

const TIMEOUT_MS = 15_000;

export interface LockedBoxStatus {
  locked: boolean;
  role: string;
  bootId: string;
  unlockPublicKey: string;
  /** Ed25519 over `bootId|unlockPublicKey`, by the box's long-lived unlock identity. */
  signature: string;
  identityPublicKey: string;
  identityFingerprint: string;
  recoverySealed: boolean;
  sealed: unknown | null;
}

async function boxFetch(box: HostedBox, path: string, init?: RequestInit, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const url = `https://${agentHostname(box)}/__cc/disk${path}`;
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * Ask a box what it can tell us about its shut disk. Returns null when the box does not answer — which
 * is the common case and not an error: a box that is *running* with the older daemon has nothing
 * listening here, because that daemon stops the listener the moment it opens the container. A newer
 * agent or brain keeps listening and answers `{ locked: false }`; callers read `locked`, and for a
 * box with a pinned identity that answer (which carries none) comes back as null like no answer.
 */
export async function readLockedBox(organizationId: string, vmId: string, opts: { timeoutMs?: number } = {}): Promise<LockedBoxStatus | null> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    columns: { name: true, domainSuffix: true, transportName: true, diskUnlockIdentity: true },
  });
  if (!row) return null;
  try {
    const res = await boxFetch(row, "/disk/status", undefined, opts.timeoutMs);
    if (!res.ok) return null;
    const body = (await res.json()) as LockedBoxStatus;

    // The box must be the one we already know. A locked box's identity is pinned on first sight
    // (`api/vm-agent/disk`), so a different key here means something is answering on its address.
    if (row.diskUnlockIdentity && body.identityPublicKey?.trim() !== row.diskUnlockIdentity.trim()) {
      throw new Error("identity mismatch");
    }
    return body;
  } catch {
    return null;
  }
}

/**
 * Hand a box a passphrase sealed to this boot's key. The ciphertext is produced in the owner's
 * browser (or by `@controlclaw/recover`) and is opaque to everything in between, including this.
 */
export async function relayUnlock(
  organizationId: string,
  vmId: string,
  sealed: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    columns: { name: true, domainSuffix: true, transportName: true },
  });
  if (!row) return { ok: false, error: "No such agent." };
  try {
    const res = await boxFetch(row, "/disk/unlock", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sealed }),
    });
    if (res.ok) return { ok: true };
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    // The box's own words. It knows why better than we do, and the two useful answers — "that payload
    // was not sealed to this box" and "that passphrase did not open this container" — are both things
    // an owner can act on.
    return { ok: false, error: body.error ?? `The box refused the unlock (${res.status}).` };
  } catch {
    return { ok: false, error: "That box didn’t answer. It may have opened its disk already, or be off." };
  }
}
