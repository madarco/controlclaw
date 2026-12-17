import type { PoolSize, PoolState } from "@/lib/db/schema/ready-pool";
import type { HetznerLocation } from "./box-sizes";
import { isProductionDeployment, isSelfHosted } from "@/lib/runtime-env";

export const POOL_PROTOCOL = 2;
export const POOL_IDLE_FRESH_MS = 30_000;
export const POOL_CLAIM_TIMEOUT_MS = 3 * 60_000;
// Prod pairs warm in 6 to 10 minutes; hel1 cx23 pairs kept passing 10 and were retired just after both boxes reported ready.
export const POOL_WARM_TIMEOUT_MS = 20 * 60_000;
/** A ready pair whose boxes have not reported for this long is retired (`pool_idle_stale`). */
export const POOL_IDLE_STALE_MS = 10 * 60_000;
/**
 * The waits between the claim watcher's checks (`inngest/ready-pool.ts`), in seconds. Five seconds
 * for the first 90, because a claim aims to be ready within 60 seconds and a slower check would
 * add up to its own interval to that; then thirty, since a claim that late is waiting on the
 * three-minute deadline or on the cold fallback, which takes minutes. Eleven minutes in all, as with
 * the old flat five seconds, at about a third of the Inngest steps when a claim runs that long.
 */
export const CLAIM_WATCH_DELAYS_S: readonly number[] = [...Array<number>(18).fill(5), ...Array<number>(19).fill(30)];
export const POOL_INVENTORY_STATES: PoolState[] = ["creating", "warming", "ready", "retiring"];
export type PoolStats = {
  asOf: string;
  hourly: { hour: string; signups: number; paidRequests: number; claims: number; misses: number; failures: number }[];
  level: Record<"creating" | "warming" | "ready" | "claimed" | "retiring", number>;
};

/** The sole target policy. Stats are supplied now so changing the policy needs no allocator rewrite. */
export function poolTarget(input: {
  size: PoolSize; location: HetznerLocation; now: Date; stats: PoolStats;
  config: { enabled: boolean; targetCount: number };
}): number {
  return input.config.enabled ? Math.max(0, Math.min(4, Math.floor(input.config.targetCount))) : 0;
}

export function readyPoolEnvironment(env: Record<string, string | undefined> = process.env): string | null {
  if (env.VERCEL_ENV === "production") return "production";
  // A self-hosted console has no ready pool: it builds every box cold (docs/plans/own-cloud-key.md §6).
  if (isSelfHosted(env)) return null;
  const name = env.READY_POOL_ENVIRONMENT;
  // Reject rather than normalize: two distinct names must never collapse to one selector.
  return name && /^(dev|preview)-[a-z0-9][a-z0-9-]{0,40}$/.test(name) ? name : null;
}

/** Production never substitutes the development payment switch for confirmed billing. */
export function poolPaymentEligible(status: unknown, confirmed: boolean, env: Record<string, string | undefined> = process.env): boolean {
  return status === "paid" && (confirmed || !isProductionDeployment(env) && env.ONBOARDING_SKIP_PAYMENT === "true");
}

export function poolLabels(environment: string, pairId: string, boxId?: string): Record<string, string> {
  return { "managed-by": "controlclaw", "cc-env": environment, "cc-pool": pairId, ...(boxId ? { "cc-pool-box": boxId } : {}) };
}
export function poolLabelsMatch(labels: Record<string, string>, environment: string, pairId: string, boxId?: string): boolean {
  return Object.entries(poolLabels(environment, pairId, boxId)).every(([k, v]) => labels[k] === v);
}
export function poolBackoffMs(failures: number): number {
  return (failures < 2 ? 5 : failures < 3 ? 15 : 60) * 60_000;
}

/**
 * A box that took its claim and then said nothing: no progress report, no key, no disk. A healthy
 * claim reports within seconds of delivery, so this fails the claim long before the deadline.
 */
export const POOL_CLAIM_SILENT_MS = 60_000;

/** What the console knows about one member of a claimed pair, read from its own rows. */
export type ClaimMemberFacts = {
  role: "agent" | "firewall";
  deliveredAt: Date | null;
  report: { stage: string; task?: string; rc?: number } | null;
  /** The console marked the box failed (its own `error` status). */
  errored: boolean;
  registered: boolean;
  diskReported: boolean;
  diskSealed: boolean;
  proved: boolean;
  started: boolean;
};

/** The furthest step one member reached, in words an operator can act on. */
function lastClaimStep(m: ClaimMemberFacts): string {
  // The task is the box's own text: one line, printable, short, before it reaches a log or the page.
  const task = m.report?.task?.replace(/[^\x20-\x7e]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, 160);
  if (!m.deliveredAt) return "the claim was never delivered (the box did not poll)";
  if (m.report?.stage === "failed") return `failed: ${task || "no reason given"}${typeof m.report.rc === "number" ? ` (exit ${m.report.rc})` : ""}`;
  if (m.errored) return "marked failed by the console";
  if (m.proved && m.started) return "ready";
  if (m.proved) return "completion proved, no ready report";
  if (m.started) return "ready report in, no completion proof";
  if (m.diskSealed) return "disk sealed to the recovery key, no completion proof";
  if (m.diskReported) return "disk reported, not sealed to the recovery key";
  if (m.registered) return "key registered, no disk report";
  if (m.report) return `activating (${task || m.report.stage}), key not registered`;
  return "the claim was delivered, then nothing (no progress, no key)";
}

/** Each member's last step, kept on a failed claim so the next failure names where it stopped. */
export function describeClaimProgress(members: ClaimMemberFacts[]): string {
  return members.map((m) => `${m.role}: ${lastClaimStep(m)}`).join("; ").slice(0, 1000);
}

/** The members that took the claim more than `silentMs` ago and have not reported anything since. */
export function silentClaimMembers(members: ClaimMemberFacts[], now: number, silentMs = POOL_CLAIM_SILENT_MS): ClaimMemberFacts[] {
  return members.filter((m) => m.deliveredAt && now - m.deliveredAt.getTime() > silentMs &&
    !m.report && !m.errored && !m.registered && !m.diskReported && !m.proved && !m.started);
}

/** One recent claim as the admin page lists it. `failedCode` is its `claim-failed` event's code, null if it never failed. */
export type ClaimSummary = { state: PoolState; claimedAt: Date | string | null; finishedAt: Date | string | null; error: string | null; failedCode: string | null };

/**
 * Where a claim is, as one phrase. Failure is decided by the `claim-failed` event, written in the
 * transaction that fails the claim: `error` alone is not, since the reconciler also records errors
 * of passes that do not fail a claim (a quarantine cleanup, a lease another pass held).
 */
export function claimOutcome(c: ClaimSummary): string {
  if (c.failedCode) {
    if (c.state === "retiring") return `failed (${c.failedCode}), removing the pool servers`;
    if (c.state === "fallback") return `failed (${c.failedCode}), building a new pair`;
    if (c.state === "active") return `failed (${c.failedCode}), agent built new instead`;
    return `failed (${c.failedCode})`;
  }
  const note = c.error ? ` (last error ${c.error})` : "";
  if (c.state === "claimed") return `in progress${note}`;
  const seconds = c.finishedAt && c.claimedAt ? Math.round((new Date(c.finishedAt).getTime() - new Date(c.claimedAt).getTime()) / 1000) : null;
  if (c.state === "active") return `ready${seconds === null ? "" : ` in ${seconds} s`}${note}`;
  return `${c.state}${note}`;
}
