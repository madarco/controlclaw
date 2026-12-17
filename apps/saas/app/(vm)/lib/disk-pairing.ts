import { ORPCError } from "@orpc/client";

/**
 * A box's disk and the partner that can open it (docs/features/disk-encryption.md, "A new agent
 * pairs its disk").
 *
 * The encrypted container is made early in provisioning. The partner that can open it after a
 * restart (the firewall, for an agent) is bound a few minutes later, by the box itself, once both
 * boxes have heard of each other. Until then the only thing that opens the disk is the owner's
 * recovery key, so a restart of the server leaves the box locked, and it does not open by itself.
 * The same is true of any agent whose disk has lost its partners later.
 *
 * The box says how many partners its disk is bound to with every disk report (`vm.diskPartners`,
 * `vm.diskSeenAt`). From that the console knows one of three things:
 *
 * - `paired`: a partner can open the disk, or the box does not say (older software), or its disk is
 *   not encrypted. Nothing is asked.
 * - `unpaired`: the box said, within the last few reports, that no partner can open its disk; or it
 *   is a new agent that is running and has not sent its first report yet (also after a person
 *   confirmed an action on it, which writes a 0 down: `disk-pairing.server.ts`).
 * - `unknown`: the last word was "no partner", and it is old. The box may have paired since and
 *   stopped reporting, or may be hung.
 *
 * Neither of the last two refuses anything for good. An action that restarts or powers off the
 * server asks first, in words, and goes on when an owner or admin confirms: an agent that hangs
 * while unpaired has to be rebootable, and a number a box reports about itself must not be a veto
 * over its own Stop.
 *
 * No server-only imports: the cards and dialogs use this too.
 */

export type PairingBox = {
  role?: string | null;
  /** `vm.provider`. A box in Docker has no encrypted disk (`hasEncryptedDisk`). Left out: taken as a box that may have one. */
  provider?: string | null;
  status?: string | null;
  diskState?: "none" | "locked" | "unlocked" | null;
  diskPartners?: number | null;
  /** When the box last said anything about its disk. */
  diskSeenAt?: Date | string | null;
  /** Behind a firewall. With `createdAt`, covers a new agent before its first disk report. */
  secured?: boolean | null;
  createdAt?: Date | string | null;
  /** The agent's name, which a person types to go on when its disk could not be opened by anything. */
  name?: string | null;
  /**
   * Whether the owner's recovery key could open this disk after a restart (`recoverableDisk`). False:
   * nothing could, and a restart loses what is on it. Left out: not looked at, and taken as true.
   */
  recoverable?: boolean | null;
  /** Which recovery key the disk's passphrase is sealed to (`recoveryKeyState`). Left out: not known. */
  recoveryKey?: RecoveryKeyState | null;
};

/**
 * Which recovery key a box's disk passphrase is sealed to, as far as the console can tell.
 *
 * A box seals the passphrase once, to the recovery key the organization had then. Replacing the
 * recovery key re-seals nothing, so an older box stays sealed to the old key. A box with newer
 * software names the key in the blob it reports (`to`, `packages/backup-envelope` `sealedTo`).
 *
 * - `current`: the blob names the organization's recovery key of today.
 * - `other`: it names a different one.
 * - `unknown`: the blob names none (older software), or the organization has no key on record.
 */
export type RecoveryKeyState = "current" | "other" | "unknown";

/** `sealedTo`: the tag in the box's blob. `current`: the tag of the organization's recovery key today. */
export function recoveryKeyState(sealedTo: string | null | undefined, current: string | null | undefined): RecoveryKeyState {
  if (!sealedTo || !current) return "unknown";
  return sealedTo === current ? "current" : "other";
}

/**
 * How a sentence names the key that opens a box's disk. "Your recovery key" only when the box said
 * it is sealed to today's key; otherwise the key of the day the box was made, which is what it was
 * sealed to and may not be the one the owner holds now.
 */
export function recoveryKeyPhrase(state: RecoveryKeyState | null | undefined, noun: "agent" | "box" = "agent"): string {
  return state === "current" ? "your recovery key" : `the recovery key you had when this ${noun} was created`;
}

/**
 * Can the owner's recovery key open this box's disk once it is locked? Two things have to be true.
 *
 * - The console holds the passphrase sealed to the recovery key (`disk_recovery_blob`): the box
 *   sealed it and said so in a report.
 * - A report of the box was accepted, which registers its unlock identity (`disk_unlock_identity`).
 *   Only a box with a registered identity can say "I am locked" afterwards, and only then does its
 *   page offer the place to paste the key.
 *
 * A new agent has neither for its first minutes. An unpaired disk that is not recoverable can be
 * opened by nothing at all.
 */
export function recoverableDisk(box: { diskRecoveryBlob?: unknown; diskUnlockIdentity?: string | null }): boolean {
  return box.diskRecoveryBlob != null && !!box.diskUnlockIdentity;
}

/**
 * - `paired`: nothing to ask.
 * - `pairing`: a new agent (its first hour) whose disk has no partner yet; it pairs within minutes.
 * - `lost`: an older agent whose disk has no partner any more.
 * - `unknown`: the last word was "no partner", and it is old.
 * - `silent`: a secured agent that is running and has never said anything about its disk, well past
 *   the time a new agent takes to report. Its server was restarted before its first report, so its
 *   disk may be locked, and a box locked that early cannot say so (`disk-pairing.server.ts`).
 */
export type Pairing = "paired" | "pairing" | "lost" | "unknown" | "silent";

/** A box reports its disk every minute. Older than this, what it said is no longer known to hold. */
export const PAIRING_FRESH_MS = 5 * 60_000;
/** An agent is new, for the wording, in its first hour: one whose disk has no partner after that has lost it. */
export const PAIRING_NEW_MS = 60 * 60_000;
/**
 * How long a new, running, secured agent may say nothing about its disk and still be taken to be
 * pairing. Provisioning takes six to eight minutes and the first report follows within the minute
 * (24 seconds on a real pair, 13 October 2026). Past this it is `silent`.
 */
export const PAIRING_UNREPORTED_MS = 15 * 60_000;
/** Agents created before this have no encrypted disk, and say nothing about one for good. */
export const DISK_ENCRYPTION_SINCE = Date.parse("2026-09-27T00:00:00Z");

/**
 * Whether a box can have an encrypted disk at all. A box in Docker never does: the console builds it
 * with `disk_encryption: false` (`docker/docker-box.ts`, `containerVars`), because the disk is the
 * owner's (docs/features/docker-agents.md). Such a box says nothing about a disk for good, and that
 * must not read as an agent locked before its first report.
 */
export function hasEncryptedDisk(box: Pick<PairingBox, "provider">): boolean {
  return box.provider !== "docker";
}

const ms = (at: Date | string | null | undefined) => (at ? new Date(at).getTime() : NaN);

/**
 * What the console knows about whether another box can open this one's disk.
 * `encryption`: whether new boxes get an encrypted disk at all (`diskEncryptionEnabled()`); where
 * they do not, a box that says nothing about a disk has none.
 */
export function pairingOf(box: PairingBox | null | undefined, opts: { now?: Date; encryption?: boolean } = {}): Pairing {
  if (!box || !hasEncryptedDisk(box)) return "paired";
  const now = (opts.now ?? new Date()).getTime();
  const age = now - ms(box.createdAt);
  if (box.diskState === "unlocked") {
    if (box.diskPartners !== 0) return "paired";
    const seen = ms(box.diskSeenAt);
    if (!(Number.isFinite(seen) && now - seen <= PAIRING_FRESH_MS)) return "unknown";
    return age >= 0 && age < PAIRING_NEW_MS ? "pairing" : "lost";
  }
  // Nothing was ever said about a disk. Only a running, secured agent made since disks are encrypted
  // has one to speak of; a 0 on record is the console's own note that a person went on with an
  // action while this agent was unpaired (`disk-pairing.server.ts`).
  if (box.diskState === "none" && opts.encryption !== false && box.secured === true && box.status === "running" && !box.diskPartners && ms(box.createdAt) >= DISK_ENCRYPTION_SINCE && age >= 0) {
    return age < PAIRING_UNREPORTED_MS ? "pairing" : "silent";
  }
  return "paired";
}

/** "Pairing its disk" on a card: a running new agent the console knows to be unpaired right now. */
export function diskPairing(box: PairingBox | null | undefined, opts: { now?: Date; encryption?: boolean } = {}): boolean {
  return !!box && box.status === "running" && pairingOf(box, opts) === "pairing";
}

/** What an agent's card says about its disk besides "Disk locked": nothing, pairing, no longer paired, or maybe locked. */
export function diskCardNote(box: PairingBox | null | undefined, opts: { now?: Date; encryption?: boolean } = {}): "pairing" | "lost" | "silent" | null {
  if (!box || box.status !== "running" || (box.role != null && box.role !== "openclaw")) return null;
  const pairing = pairingOf(box, opts);
  return pairing === "pairing" || pairing === "lost" || pairing === "silent" ? pairing : null;
}

/** The disk is locked and had no partner when it was last open: no other box will open it, only the recovery key. */
export function diskLockedUnpaired(box: Pick<PairingBox, "diskState" | "diskPartners"> | null | undefined): boolean {
  return box?.diskState === "locked" && box.diskPartners === 0;
}

/** The marker an action's refusal carries, so a dialog can ask and send the action again with the confirmation. */
export const UNPAIRED_CONFIRM = "disk-unpaired";
/** The same, when nothing could open the disk afterwards: the dialog asks for the agent's name to be typed. */
export const UNRECOVERABLE_CONFIRM = "disk-unrecoverable";
/** A new agent whose disk nothing can open yet: refused for now, with no way to go on. */
export const UNRECOVERABLE_WAIT = "disk-unrecoverable-wait";

/** For how long after an agent is created that refusal stands: the time pairing and the first reports take. */
export const UNRECOVERABLE_WAIT_MS = 15 * 60_000;

/** Why a restart is refused outright in a new agent's first minutes. */
export const UNRECOVERABLE_WAIT_MESSAGE =
  "This agent’s disk can’t be opened by anything yet. Your firewall doesn’t hold its key, and no recovery key can open it either. If its server is restarted or powered off now, everything on this agent is lost. A new agent is past this within a few minutes of being created. Wait, or delete the agent.";
/** What a person is told before they go on with an agent whose disk nothing could open afterwards. */
export const UNRECOVERABLE_WARNING =
  "This agent’s disk can’t be opened by anything. Your firewall doesn’t hold its key, and no recovery key can open it. If you go on, its server restarts with a locked disk, and everything on this agent is lost. Type the agent’s name to go on. Deleting the agent is the other way out.";
/**
 * The same question for an agent that never said anything about its disk and did not answer when
 * asked whether it is locked. Which of the two it is, is not known, and the words say so: they must
 * not claim more than the agent's own Encrypted disk section does.
 */
export const SILENT_WARNING =
  "This agent has said nothing about its disk since it was created. It also didn’t answer when asked whether its disk is locked. If the disk is locked already, a restart changes nothing and nothing on it is lost. If it is still open, nothing could open it again afterwards. Your firewall doesn’t hold its key, and no recovery key can open it. Everything on this agent would be lost. Type the agent’s name to go on.";

/** The dialog's heading for the two questions about an agent that never reported, in place of the usual one. */
export const SAYS_LOCKED_TITLE = "This agent says its disk is locked";
export const SILENT_TITLE = "Everything on this agent could be lost";

/** Before a restart of an agent that answered that its disk is locked: if so, nothing more can be lost by it. */
export function lockedAlreadyWarning(opts: { recoverable?: boolean | null; recoveryKey?: RecoveryKeyState | null } = {}): string {
  // "Answered": the console has only the box's word for it, from a box whose identity it never pinned.
  const lead = "This agent answered that its disk is locked already. Its server restarted before the disk was paired with your firewall. If so, restarting it again changes nothing on the disk, and nothing on it is lost.";
  return opts.recoverable === false
    ? `${lead} Nothing here can open it yet: see the agent’s Encrypted disk section.`
    : `${lead} Open it with ${recoveryKeyPhrase(opts.recoveryKey)} in the agent’s Encrypted disk section.`;
}

/** What a person is told before an action that restarts or powers off the server of an agent whose disk is not known to be paired. */
export function unpairedWarning(pairing: Exclude<Pairing, "paired">, recoveryKey?: RecoveryKeyState | null): string {
  const key = recoveryKeyPhrase(recoveryKey);
  const locked = `If you go on, it comes back locked and only ${key} opens it.`;
  if (pairing === "pairing") return `This agent’s disk is not paired with your firewall yet. ${locked} A new agent pairs within a few minutes of being created.`;
  if (pairing === "lost") return `This agent’s disk is no longer paired with your firewall. ${locked} Check that your firewall is running on the Firewall page: the agent pairs again by itself when it is.`;
  if (pairing === "silent") return `This agent has said nothing about its disk since it was created. Most likely its server restarted before the disk was paired, and the disk is locked. Its disk may not open again without ${key}.`;
  return `This agent last said that its disk is not paired with your firewall, and it has not reported since. If it is still not paired and you go on, it comes back locked and only ${key} opens it.`;
}

/**
 * What a tool (the MCP server, WebMCP) answers in place of the warning. One fixed sentence: a tool
 * result never carries the server's own message (`lib/tools/errors.ts`), and a connected app must
 * not be the one to say "go on" for a person. Going on is done on the agent's page.
 */
/** The same for an agent whose disk nothing could open afterwards. */
export const UNRECOVERABLE_TOOL_MESSAGE =
  "This agent's disk cannot be opened by anything yet, so stopping, restarting or resizing its server now would lose everything on it. It was not done. See the agent's page in the console.";
export const UNPAIRED_TOOL_MESSAGE =
  "This agent's disk is not paired with the firewall, so stopping, restarting or resizing its server now would leave it locked, with only the recovery key the owner had when the agent was created to open it. It was not done. It can be forced only on the agent's page in the console.";

/**
 * For an action that restarts or powers off an agent's server. Agents only: see the doc for the
 * firewall and the brain.
 *
 * - Paired: goes on.
 * - Not known to be paired, and the recovery key could open the disk afterwards: throws the warning
 *   with the marker a dialog asks by, and goes on when the caller confirmed.
 * - Not known to be paired, and nothing could open the disk afterwards (`recoverable: false`): in
 *   the agent's first quarter of an hour it is refused, since waiting is all it takes; after that it
 *   goes on only when the caller confirmed AND typed the agent's name, so that an agent that is
 *   truly stuck can still be dealt with, by someone who was told it loses everything.
 * - `silent`, and the box was asked (`opts.probe`, `disk-pairing.server.ts`): the words follow its
 *   answer, and the agent's name is typed in every case. One that answered that it is locked is
 *   told a restart then loses nothing more, but its answer is not authenticated, so it is not
 *   enough to drop the name. One that did not answer is told it is not known.
 */
export function assertPairedOrConfirmed(
  box: PairingBox,
  confirmed: boolean | undefined,
  opts: { now?: Date; encryption?: boolean; confirmName?: string | null; probe?: SilentProbe | null } = {},
): void {
  if (box.role != null && box.role !== "openclaw") return;
  const pairing = pairingOf(box, opts);
  if (pairing === "paired") return;
  const named = confirmed === true && !!box.name && (opts.confirmName ?? "").trim() === box.name;
  if (pairing === "silent" && opts.probe === "locked") {
    // The name is typed here too: "locked" is the word of a box whose identity was never pinned.
    if (named) return;
    throw new ORPCError("PRECONDITION_FAILED", { message: `${lockedAlreadyWarning(box)} Type the agent’s name to go on.`, data: { confirm: UNRECOVERABLE_CONFIRM, pairing, title: SAYS_LOCKED_TITLE } });
  }
  if (box.recoverable !== false) {
    if (confirmed === true) return;
    throw new ORPCError("PRECONDITION_FAILED", { message: unpairedWarning(pairing, box.recoveryKey), data: { confirm: UNPAIRED_CONFIRM, pairing } });
  }
  const age = (opts.now ?? new Date()).getTime() - ms(box.createdAt);
  if (age >= 0 && age < UNRECOVERABLE_WAIT_MS) {
    throw new ORPCError("PRECONDITION_FAILED", { message: UNRECOVERABLE_WAIT_MESSAGE, data: { confirm: UNRECOVERABLE_WAIT, pairing } });
  }
  if (named) return;
  const unknown = pairing === "silent" && opts.probe === "no-answer";
  throw new ORPCError("PRECONDITION_FAILED", { message: unknown ? SILENT_WARNING : UNRECOVERABLE_WARNING, data: { confirm: UNRECOVERABLE_CONFIRM, pairing, ...(unknown ? { title: SILENT_TITLE } : {}) } });
}

/**
 * What a `silent` agent said when it was asked whether its disk is locked: that it is, that it is
 * open (newer software keeps answering once the disk is open), or nothing. Not asked (a tool call,
 * or the name was already typed): left out, and the question is the general one.
 */
export type SilentProbe = "locked" | "open" | "no-answer";

/** Throws a warning a dialog asks by, unless the caller already confirmed. For the cases that are not `assertPairedOrConfirmed`'s. */
export function askUnpaired(message: string, confirmed: boolean | undefined): void {
  if (confirmed !== true) throw new ORPCError("PRECONDITION_FAILED", { message, data: { confirm: UNPAIRED_CONFIRM } });
}

/** What a sentence says opens a disk no other box can open: the recovery key, or nothing. */
type Way = { recoverable?: boolean | null; recoveryKey?: RecoveryKeyState | null };
const comesBack = (way: Way) => (way.recoverable === false ? "the agent comes back locked. Nothing can open it, and its data is lost" : `the agent comes back locked and only ${recoveryKeyPhrase(way.recoveryKey)} opens it`);

/** Before a snapshot is taken of an agent whose disk is not known to be paired. */
export function unpairedSnapshotWarning(way: Way = {}): string {
  return `This agent’s disk is not paired with your firewall. A snapshot taken now holds a disk no other box can open. If you restore it, ${comesBack(way)}. With “stop first”, this agent also comes back locked now.`;
}
/** Before a snapshot is restored that was taken while the disk had no partner. `way` is read off the agent as it is now. */
export function unpairedRestoreWarning(way: Way = {}): string {
  return `This snapshot was taken while the agent’s disk was not paired with its firewall. If you restore it, ${comesBack(way)}.`;
}

/** What the "Disk not paired" badge says on hover, by whether the recovery key could open the disk. */
export function lostBadgeTitle(recoverable: boolean | null | undefined): string {
  return recoverable === false
    ? "No other box holds the key to this agent’s disk any more, and no recovery key can open it yet. Don’t restart its server. Check that your firewall is running."
    : `No other box holds the key to this agent’s disk any more. After a restart only ${recoveryKeyPhrase(null)} would open it. Check that your firewall is running.`;
}

/** The warning of a refusal thrown by `assertPairedOrConfirmed`, as it arrives in the browser; null for any other error. */
export function unpairedPrompt(error: unknown): string | null {
  const e = error as { message?: unknown; data?: { confirm?: unknown } } | null;
  return e && e.data?.confirm === UNPAIRED_CONFIRM && typeof e.message === "string" ? e.message : null;
}

/** The same for the stronger question, the one answered by typing the agent's name. */
export function unrecoverablePrompt(error: unknown): string | null {
  const e = error as { message?: unknown; data?: { confirm?: unknown } } | null;
  return e && e.data?.confirm === UNRECOVERABLE_CONFIRM && typeof e.message === "string" ? e.message : null;
}

/** The heading a refusal names for its question, when it is not the usual one. Only the two this file knows. */
export function promptTitle(error: unknown): string | null {
  const title = (error as { data?: { title?: unknown } } | null)?.data?.title;
  return title === SAYS_LOCKED_TITLE || title === SILENT_TITLE ? title : null;
}
