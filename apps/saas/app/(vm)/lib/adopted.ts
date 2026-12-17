import type { AdoptionEgress, AdoptionMode, AdoptedLastUpdate, AgentUpdateBlock, VmAdoption, VmAgentReach } from "@/lib/db/schema/vm";
import { NO_CHANGES, type UpdateAvailableView, type UpdateOutcomeView } from "@controlclaw/console-ui/lib/update-available";

/**
 * Boxes the console did not create (docs/plans/byoc.md). One place for the questions every caller
 * asks about them, so a page, an RPC and an MCP tool answer the same way.
 *
 * What a box can do is decided by its LEVEL, never by `provider` alone: a `full` adopted box (built
 * by our Ansible role, not built yet) will do what a created one does except what needs the
 * provider; a `limited` one runs the vm-agent in unmanaged mode.
 */

type Adoptable = { provider: string; adoption?: VmAdoption | null };

export function isAdopted(row: Adoptable): boolean {
  return row.provider === "adopted";
}

/** `null` for a created box. A row marked adopted with no record is read as limited. */
export function adoptionLevel(row: Adoptable): "limited" | "full" | null {
  if (!isAdopted(row)) return null;
  return row.adoption?.level ?? "limited";
}

/** Whether a box is a limited adopted one: unmanaged mode, so no backups, Doctor, templates or pages. */
export function isLimited(row: Adoptable): boolean {
  return adoptionLevel(row) === "limited";
}

/**
 * The release an adopted firewall runs, as the console shows it and compares updates with. A firewall
 * from 0.15.0 sends its crate's version on the beat (`0.1.0`, no release; PR 888 sends the release
 * from 0.15.1 on), so that value is not taken: the release its host last answered an update with is,
 * when that answer was a success. Null when neither says.
 */
export const NOT_A_RELEASE = "0.1.0";
/**
 * Whether the firewall reports its release itself (the beat, from 0.15.1 on). When not, the release
 * comes from an earlier update answer, which a reinstall by hand can make wrong: it is shown, but it
 * never stops an Update (`adoptedAvailable`'s `reported`).
 */
export function firewallReportsRelease(adoption: Pick<VmAdoption, "version"> | null | undefined): boolean {
  const beat = adoption?.version ? releaseVersionOf(adoption.version) : null;
  return !!beat && beat !== NOT_A_RELEASE;
}

export function firewallRelease(adoption: Pick<VmAdoption, "version" | "lastUpdate" | "answeredRelease"> | null | undefined): string | null {
  const beat = adoption?.version ? releaseVersionOf(adoption.version) : null;
  if (beat && beat !== NOT_A_RELEASE) return beat;
  if (adoption?.answeredRelease) return releaseVersionOf(adoption.answeredRelease);
  const last = adoption?.lastUpdate;
  return last && last.ok && last.version ? releaseVersionOf(last.version) : null;
}

// ---- The commands the console shows -----------------------------------------------------------
//
// Every command here is pasted into a root shell, so every part is shell-safe: the console address
// comes from its own settings, the firewall's address is a validated hostname or IPv4 address
// (`pairUrlFor`), and a placeholder is plain letters and dashes, never a quote or `<…>`.
// `adopted-commands.test.ts` runs each one through `bash -n`. Matched with PR 888 at 86146b926.

/** How ControlClaw's command line tool gets on a machine (Node.js 22 or newer). */
export const CLI_INSTALL_COMMAND = "sudo npm i -g controlclaw";

/** Stands in for the firewall's address when the console does not know it. Shell-safe on purpose. */
export const FIREWALL_ADDRESS_PLACEHOLDER = "FIREWALL-ADDRESS";

/** Joins a firewall to the console. With sudo: the update unit the console's Update uses needs root (CLI 0.15.1). */
export function installCommandFor(consoleUrl: string): string {
  return `sudo controlclaw install --console ${consoleUrl} --code -`;
}

/**
 * An agent on another machine, over WireGuard (`--mode remote`), with the code the console shows.
 * With sudo: WireGuard and the capture rules need root.
 */
export function connectCommandFor(firewall: string | null, consoleUrl: string): string {
  return `sudo controlclaw connect --mode remote --firewall ${firewall ?? `http://${FIREWALL_ADDRESS_PLACEHOLDER}:8801`} --console ${consoleUrl} --code -`;
}

/**
 * An OpenClaw on the firewall's own machine (byoc.md, "Where the agent can be"). It never pairs with
 * a code from the console: the firewall refuses a loopback agent address (`agent_listen`), which is
 * what such a machine would send. A firewall in Docker pairs it by itself, with no code, and the
 * console adds it like any agent the firewall paired (Add them past the plan's included agents). One
 * installed with `install.sh` cannot pair it at all (PR 888).
 */
export type AgentHereView = { supported: boolean; line: string; commands: string[] };

const HERE_DOCKER =
  "Run this on the firewall's machine. It connects the OpenClaw already there, or installs a new one next to the firewall when there is none. The firewall pairs it by itself, with no code, and it appears on your Agents page. Past your plan's included agents, the Agents page asks you to Add them.";
const HERE_SCRIPT =
  "Your firewall was installed with install.sh, and an OpenClaw on that same machine cannot pair with it: from its own machine the firewall never sees an agent's address. Run OpenClaw on another machine.";
const HERE_UNKNOWN =
  "Your firewall has not said yet how it is installed, so the console cannot tell what works on its machine: beside a firewall installed with install.sh an OpenClaw cannot pair at all. Run OpenClaw on another machine, or come back once the firewall has checked in.";

/**
 * An OpenClaw on the firewall's own machine: `up --all` connects the one there (or installs one), and
 * `--console` makes it report to the console with an update unit. Without it the agent can never be
 * updated from the console (F1). The firewall joined this console already, so no code is asked.
 */
export function agentHereCommand(consoleUrl: string): string {
  return `sudo controlclaw up --all --console ${consoleUrl}`;
}

export function agentHereView(install: "docker" | "host" | null | undefined, consoleUrl: string): AgentHereView {
  // A command without the console's address would make an agent the console cannot update (F1).
  if (install === "docker") return { supported: true, line: HERE_DOCKER, commands: consoleUrl ? [agentHereCommand(consoleUrl)] : [] };
  // Not known: no commands, since the wrong ones could start a second firewall beside an install.sh one.
  return { supported: false, line: install === "host" ? HERE_SCRIPT : HERE_UNKNOWN, commands: [] };
}

/** The label of a "New agent" button: an organization running its own firewall adds agents it runs (byoc.md). */
export function newAgentLabel(adopted: boolean): string {
  return adopted ? "Add an agent you run" : "New agent";
}

/** The one line a hidden provider action carries (power, resize, snapshots, hard reboot, delete the server). */
export const NOT_FOR_ADOPTED =
  "Not available for a machine you run: ControlClaw cannot power, resize or snapshot it.";

/** What a limited adopted agent lacks, and why: shown once on its card and its pages. */
export const LIMITED_LINE =
  "Limited: this agent runs ControlClaw's agent next to an OpenClaw installed another way, so backups, Doctor, templates and its own pages are not available.";

/** Why Update is off on an adopted firewall: its host has no update unit (the beat's `adopted.updater`). */
export const ADOPTED_NO_UPDATER_LINE =
  "Updates are off: this machine has no update unit, so its firewall cannot update itself. Run controlclaw install on the machine again: it sets the unit up.";

/**
 * Why Update is off on a machine the organization runs while its firewall is on a release that cannot
 * send a confirmation code for it (Rust 1.10.0 and before, no `adopted_update_code`).
 */
export const ADOPTED_UPDATE_NEEDS_FIREWALL_LINE =
  "Updates are off until your firewall is updated on its machine: its release cannot ask you for a confirmation code, and an update needs one. The steps are in the docs under Machines you run.";

/** Update on an agent its firewall no longer lists as paired (F3): the firewall would refuse it. */
export const ADOPTED_UNPAIRED_UPDATE_LINE = "Updates are off: the firewall no longer has this agent paired. Remove it, or pair its machine again.";

/** Update on a machine the organization runs after paid time ended: the firewall takes no changes then. */
export const ADOPTED_UPDATE_UNPAID_LINE = "Your plan's paid time has ended, so your firewall takes no changes. Updates work again once the plan is paid.";

/** Whether the organization's firewall sends a code for an update of a machine it runs. */
export function adoptedUpdateCode(firewall: { updateState?: { adoptedUpdateCode?: boolean } | null } | null | undefined): boolean {
  return firewall?.updateState?.adoptedUpdateCode === true;
}

/**
 * `v0.15.0` or `0.15.0` as `0.15.0`; null for anything the host's update unit would refuse
 * (`requestedVersion` in packages/cli: `major.minor.patch`, six digits at most each). The firewall
 * checks the same (`adopted_update.rs`, `release_version`).
 */
export function releaseVersionOf(raw: string): string | null {
  const v = raw.trim().replace(/^v/, "");
  return /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v) ? v : null;
}

/** Below zero when `a` is older than `b`, zero when the same, above zero when newer. Null when either is not a release. */
export function compareReleases(a: string, b: string): number | null {
  const x = releaseVersionOf(a);
  const y = releaseVersionOf(b);
  if (!x || !y) return null;
  const xs = x.split(".").map(Number);
  const ys = y.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (xs[i] !== ys[i]) return xs[i]! - ys[i]!;
  return 0;
}

/**
 * Whether Update on a machine the organization runs would install anything: the newest release
 * (`adoptedReleaseVersion`) against the one the machine reports. Never offers a release older than,
 * or the same as, the installed one. A machine that has not said which release it runs (an agent
 * before its first update) is `unknown`, with a line saying so: Update stays, since its update unit
 * refuses an older release and answers "Already on" for the same one, and that answer is shown.
 */
export function adoptedAvailable(newest: string | null, installed: string | null | undefined, { reported = true }: { reported?: boolean } = {}): UpdateAvailableView {
  const from = installed ? releaseVersionOf(installed) : null;
  const base = { commit: null, shortCommit: null, date: null, changes: NO_CHANGES, fromVersion: from, toVersion: null };
  if (!newest) {
    return { ...base, state: "unknown", reason: "The newest release could not be read from GitHub just now. Try again in a few minutes." };
  }
  if (!from) {
    // Not "available": nothing says it is behind. Update is still offered, and the answer is shown.
    return {
      ...base,
      state: "unknown",
      toVersion: newest,
      reason: `This machine has not said which release it runs yet. Update asks it for ${newest}: if it has it already, it says so and installs nothing.`,
    };
  }
  const order = compareReleases(newest, from);
  if (order !== null && order <= 0) {
    // Known only from an earlier update's answer: not proof enough to take Update away.
    if (!reported) {
      return {
        ...base,
        state: "unknown",
        toVersion: newest,
        reason: `The last update said this machine runs ${from}, the newest release; the machine does not report it itself. Update asks it for ${newest}: if it has it already, it says so and installs nothing.`,
      };
    }
    return { ...base, state: "current", reason: null };
  }
  return { ...base, state: "available", reason: null, toVersion: newest };
}

/** The refusal for an Update when the machine runs the newest release already (or a newer one). */
export function alreadyCurrentLine(what: "firewall" | "agent", installed: string): string {
  return `${what === "firewall" ? "Your firewall" : "This agent"} is on ${installed}, the newest release. There is nothing to update.`;
}

/**
 * The marker on that refusal (`data.confirm`), so an MCP caller is told why in a fixed sentence
 * (`lib/tools/errors.ts`), not the generic "Could not complete this action" (F10).
 */
export const ALREADY_CURRENT_MARK = "adopted-already-current";
export const ALREADY_CURRENT_TOOL_MESSAGE = "It is on the newest release already: there is nothing to update.";

/**
 * The machine's last answer to an update, as the Firewall page and an agent's Software section show
 * it. "Already on" is the host's own answer when the release was installed already
 * (packages/cli `update`): nothing was installed, and the line says so.
 */
export type AdoptedUpdateOutcome = UpdateOutcomeView;

/** The most of a machine's reason the console keeps and shows (the firewall sends at most 500, PR 888). */
export const UPDATE_REASON_MAX = 500;

/**
 * A reason a machine sent, as display text: one line, no control characters, capped. A machine is
 * not trusted, so this is never parsed into a decision beyond the "Already on" fallback below.
 */
export function updateReason(raw: unknown): string | null {
  return plainText(raw, UPDATE_REASON_MAX);
}

/**
 * A machine's text as display text: one line, no control, bidi or zero-width characters, at most
 * `max` characters. For every string a machine you run sends that the console shows (a reason, the
 * id of a new pairing, a machine's name: review finding 10).
 */
export function plainText(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  // Control characters become spaces; bidi overrides and zero-width characters go (REVIEW-890 #7).
  const line = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    // ZWJ and ZWNJ (U+200C, U+200D) stay: Persian, Indic scripts and emoji need them.
    .replace(/[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** `data.outcome` as sent, or null for anything else (an older firewall sends none). */
export function updateOutcomeOf(raw: unknown): AdoptedLastUpdate["outcome"] | null {
  return raw === "installed" || raw === "current" || raw === "failed" ? raw : null;
}

/**
 * What the update did: the machine's `outcome` when it said, else from `ok` and its "Already on"
 * message, as the firewall itself does for an update unit from controlclaw 0.15.0 (PR 888,
 * `update_outcome`). A failure is a failure whatever the outcome says.
 */
export function outcomeOf(last: Pick<AdoptedLastUpdate, "ok" | "message" | "outcome">): "installed" | "current" | "failed" {
  if (!last.ok) return "failed";
  if (last.outcome === "current" || last.outcome === "installed") return last.outcome;
  return last.message && /^already on\b/i.test(last.message.trim()) ? "current" : "installed";
}

export function adoptedUpdateOutcome(last: AdoptedLastUpdate | null | undefined): AdoptedUpdateOutcome | null {
  if (!last) return null;
  const version = last.version ? releaseVersionOf(last.version) : null;
  const message = updateReason(last.message);
  const outcome = outcomeOf(last);
  if (outcome !== "failed") {
    if (outcome === "current") {
      return { tone: "info", text: `${version ? `Already on ${version}` : "Already on that release"}: the machine had it, so nothing was installed.`, at: last.at };
    }
    return { tone: "ok", text: version ? `Updated to ${version}.` : "Updated.", at: last.at };
  }
  const head = version ? `The update to ${version} failed` : "The update failed";
  // The machine's text is always marked as its own (REVIEW-890 #7). The host's sentence often starts
  // with the same words ("The update to 0.14.0 failed. Its log …"): those are not said twice.
  const same = message ? new RegExp(`^${head.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s.:,;-])[\\s.:,;-]*`, "i").exec(message) : null;
  const rest = message && same ? message.slice(same[0].length) : message;
  // Only the machine's repeat of our own words: nothing of its text is lost.
  if (message && same && !rest) return { tone: "bad", text: `${head}. The machine said: ${message}`, at: last.at };
  // An update unit from controlclaw 0.15.0 says only where its log is ("Its log on the machine says
  // why: journalctl …"): said as a pointer to that log, not as the machine's reason (F11).
  const log = rest ? /^its log on the machine says why:\s*(.+)$/i.exec(rest) : null;
  if (log) return { tone: "bad", text: `${head}. The machine did not say why; its log does: ${log[1]}`, at: last.at };
  return { tone: "bad", text: rest ? `${head}. The machine said: ${rest}` : `${head}.`, at: last.at };
}

/**
 * The outcome a machine-you-run's Software line shows: the machine's last answer, or the last change
 * when it failed later with a reason of its own (F2). Such a change never reached the unit, so no
 * answer comes for it: refused by the agent's vm-agent ("agent 409: …", relayed by the firewall), by
 * the firewall, or by the console (too many wrong codes). Said with who refused it.
 */
export function adoptedOutcomeWithChange(
  last: AdoptedLastUpdate | null | undefined,
  change: { status: string; error: string | null; summary: string; createdAt: Date } | null | undefined,
): AdoptedUpdateOutcome | null {
  const failed = change?.status === "failed" && change.error ? change : null;
  if (!failed || (last && Date.parse(last.at) >= failed.createdAt.getTime())) return adoptedUpdateOutcome(last);
  const version = /^Update to (\d+\.\d+\.\d+)\b/.exec(failed.summary)?.[1] ?? null;
  const head = version ? `The update to ${version} failed` : "The update failed";
  const agent = /^agent \d{3}:\s*/i.exec(failed.error!);
  const reason = updateReason(agent ? failed.error!.slice(agent[0].length) : failed.error) ?? "no reason was given";
  return { tone: "bad", text: agent ? `${head}. The agent said: ${reason}` : `${head}: ${reason}`, at: failed.createdAt.toISOString() };
}

/**
 * What an adopted agent's `/status` says about its software (`install.version`, `update`), as a patch
 * for its `adoption` record; null when nothing changed. Display only, like every version a box sends.
 * The update unit's answer gives the release: a successful one names the release the machine is on.
 */
export function agentStatusPatch(prev: VmAdoption | null | undefined, data: Record<string, unknown>, now: Date): Partial<VmAdoption> | null {
  const patch: Partial<VmAdoption> = {};
  const install = data.install as { version?: unknown } | null | undefined;
  const openclaw = typeof install?.version === "string" ? install.version.trim().slice(0, 64) : "";
  if (openclaw && openclaw !== prev?.openclaw) patch.openclaw = openclaw;
  const update = data.update as { version?: unknown; ok?: unknown; message?: unknown } | null | undefined;
  if (update && typeof update === "object") {
    const version = typeof update.version === "string" ? releaseVersionOf(update.version) : null;
    const ok = update.ok === true;
    const message = updateReason(update.message);
    const outcome = updateOutcomeOf((update as { outcome?: unknown }).outcome);
    const last = prev?.lastUpdate;
    if (!last || last.version !== version || last.ok !== ok || last.message !== message || (last.outcome ?? null) !== outcome) {
      patch.lastUpdate = { version, ok, message, at: now.toISOString(), ...(outcome ? { outcome } : {}) };
    }
    if (ok && version && version !== prev?.version) patch.version = version;
  }
  // Whether Update can reach it (F1): its own word first, then what its last update answered.
  const block = statusUpdateBlock(prev?.updateBlocked ?? null, data, patch.lastUpdate ?? null);
  if (block !== (prev?.updateBlocked ?? null)) patch.updateBlocked = block;
  return Object.keys(patch).length ? patch : null;
}

/**
 * What a refusal's text says about the update unit, or null: "no update unit" (the vm-agent's 409,
 * through the firewall) or "release is not known" (the unit's answer). Display only, like every text
 * a machine sends: it only picks which help line the page shows.
 */
export function updateBlockOf(message: string | null | undefined): AgentUpdateBlock | null {
  if (!message) return null;
  if (/no update unit/i.test(message)) return "no-unit";
  if (/release is not known/i.test(message)) return "not-recorded";
  return null;
}

/**
 * The block after a `/status`: `adopted: false` (no console in its config) and `updater: false` (a
 * vm-agent from after 0.15.1) say it; `updater: true` and an update that went through clear it; a
 * failed update's text can say it too. `release_recorded: true` (0.15.2 on) clears "not-recorded":
 * on the newest release no update can go through to clear it (review N3). Anything else keeps what
 * was known.
 */
function statusUpdateBlock(prev: AgentUpdateBlock | null, data: Record<string, unknown>, last: AdoptedLastUpdate | null): AgentUpdateBlock | null {
  if (data.adopted === false) return "not-reporting";
  if (data.updater === false) return "no-unit";
  // The mark the unit reads is there now: an older "release is not known" answer is out of date.
  if (data.release_recorded === true && (prev === "not-recorded" || (prev === null && updateBlockOf(last?.message) === "not-recorded"))) return null;
  if (last) {
    if (last.ok) return null;
    const said = updateBlockOf(last.message);
    if (said) return said;
  }
  if (data.updater === true && prev !== "not-recorded") return null;
  // It reports to the console now: the unit comes with that (connect --console as root).
  if (data.adopted === true && prev === "not-reporting") return null;
  return prev;
}

/**
 * The one command that lets the console update an agent that is blocked (F1), on that agent's machine.
 * `connect --console` on a machine connected already sets up the console's part and the update unit,
 * and records the vm-agent's release (controlclaw 0.15.2 and later: 0.15.1 left it unrecorded).
 */
export function agentUpdateFixCommand(consoleUrl: string): string {
  return `sudo controlclaw connect --console ${consoleUrl}`;
}

/** The controlclaw release whose `connect --console` records the vm-agent's release (`learnVmAgentRelease`). */
export const AGENT_FIX_CLI = "0.15.2";

const BLOCK_LINE: Record<AgentUpdateBlock, string> = {
  "not-reporting": "Updates from the console cannot reach this agent: it was connected without --console, so it has no update unit.",
  "no-unit": "Updates from the console cannot reach this agent: its machine has no update unit.",
  "not-recorded": "Updates from the console are refused on this agent: its machine does not know which release of ControlClaw's agent runs there.",
};

/** Why Update cannot reach an agent, and the command on its machine that fixes it; null when nothing blocks it. */
export function agentUpdateFix(block: AgentUpdateBlock | null | undefined, consoleUrl: string | null): { line: string; command: string | null; note: string } | null {
  if (!block) return null;
  return {
    line: BLOCK_LINE[block],
    command: consoleUrl ? agentUpdateFixCommand(consoleUrl) : null,
    note: `Run it on the agent's machine with controlclaw ${AGENT_FIX_CLI} or newer (sudo npm i -g controlclaw first), then press Update again. Nothing is paired again: the agent keeps its name, channels and settings.`,
  };
}

/** The line for an agent its firewall no longer lists as paired (F3). */
export function unpairedLine(raw: string | null | undefined, how: "address" | "only-new" | null | undefined): string {
  // The firewall's id for the new pairing: its text, so shown as plain text.
  const replacedBy = plainText(raw, 64);
  if (!replacedBy) return "The firewall no longer has this agent paired: it was disconnected on its machine. Remove it, or pair its machine again.";
  // Not at its address: the only agent paired since, which may be another machine's (review N4). A row
  // marked before `replacedHow` was kept says neither, so it is worded as a guess too.
  if (how !== "address") {
    return `The firewall no longer has this agent paired: it was disconnected on its machine. One agent was paired since (${replacedBy}): if that is this machine paired again, remove this one, and the new agent takes its place within a minute. Its channels can be moved to it.`;
  }
  return `Its machine paired again, as a new agent (${replacedBy}), and the firewall no longer knows this one. Remove this one: the new agent takes its place within a minute, and its channels can be moved to it.`;
}

/** On an adopted agent's Skills tab: why installing from the directory is off. */
export const ADOPTED_SKILLS_LINE =
  "Installing a skill from the directory needs ControlClaw's template runner, which an agent you run does not have. Its skills are listed, and can be switched off or removed.";

/** The pairing mode's egress guarantee (byoc.md §4). Never claims more than the mode gives. */
export function egressOfMode(mode: AdoptionMode | undefined | null): AdoptionEgress | null {
  if (mode === "docker") return "docker-network";
  if (mode === "host" || mode === "remote") return "capture";
  if (mode === "proxy") return "proxy-only";
  return null;
}

/** One line per agent on what stops it going around the firewall. `null` mode: a created box at Hetzner. */
export function egressLine(row: Adoptable): string {
  if (!isAdopted(row)) return "Enforced by the cloud firewall: this agent can only reach your firewall.";
  const egress = row.adoption?.egress ?? egressOfMode(row.adoption?.mode);
  switch (egress) {
    case "docker-network":
      return "Enforced by Docker: OpenClaw's container has no network but the firewall's. Anyone with root or Docker access on the host can change that.";
    case "capture":
      return "Enforced on the machine itself: capture rules send its traffic to the firewall. Anyone with root on the machine can remove them. To close this, let the machine reach only the firewall at your provider.";
    case "proxy-only":
      return "Not enforced: only OpenClaw's own requests use the firewall. Commands it runs can reach the internet directly.";
    default:
      return "Not known yet: this agent has not finished pairing with your firewall.";
  }
}

/** How strong that line is, for its colour. */
export function egressTone(row: Adoptable): "ok" | "warn" | "bad" {
  if (!isAdopted(row)) return "ok";
  const egress = row.adoption?.egress ?? egressOfMode(row.adoption?.mode);
  if (egress === "docker-network" || egress === "capture") return "warn";
  return "bad";
}

/**
 * An adopted agent as the console's pages see it: never the raw `adoption` record, which holds the
 * pairing code's ciphertext while it waits.
 */
export type AdoptedAgentView = {
  level: "limited" | "full";
  mode: AdoptionMode | null;
  egressLine: string;
  egressTone: "ok" | "warn" | "bad";
  /** Waiting for the pairing code to be used on the machine. */
  pairing: boolean;
  agentAddr: string | null;
  /** Why its firewall cannot call it, when it cannot (`agents_reach`). */
  unreachable: string | null;
  /** Why the console's Update cannot reach it, and the command that fixes it (F1). */
  updates: { line: string; command: string | null; note: string } | null;
  /** The firewall no longer lists it as paired (F3): why, and the new id its machine paired as. */
  /** `sure`: the replacement was found at the row's own address; otherwise it is a guess (review N4). */
  unpaired: { line: string; replacedBy: string | null; sure: boolean } | null;
};

const REACH_ERROR: Record<string, string> = {
  timeout: "it does not answer",
  refused: "nothing listens there",
  dns: "the name does not resolve",
  tls: "the connection was refused",
  service_down: "its agent is not running",
  error: "the call failed",
};

/** The one line for an agent its firewall cannot call (byoc.md §3). */
export function unreachableLine(agentAddr: string | null, reach: VmAgentReach | null | undefined): string | null {
  if (!reach || reach.ok) return null;
  const since = reach.downSince ?? reach.at;
  const when = since ? new Date(since).toISOString().slice(11, 16) + " UTC" : null;
  const why = reach.error ? REACH_ERROR[reach.error] ?? "the call failed" : "the call failed";
  return `Your firewall cannot reach this agent${agentAddr ? ` at ${agentAddr}` : ""}${when ? ` since ${when}` : ""}: ${why}.`;
}

export function adoptedAgentView(
  row: { provider: string; status: string; adoption?: VmAdoption | null; agentAddr?: string | null },
  reach?: VmAgentReach | null,
  consoleUrl: string | null = null,
): AdoptedAgentView | null {
  if (!isAdopted(row)) return null;
  const unpaired = row.status !== "creating" && row.adoption?.unpairedAt ? { line: unpairedLine(row.adoption.replacedBy, row.adoption.replacedHow), replacedBy: plainText(row.adoption.replacedBy, 64), sure: row.adoption.replacedHow === "address" } : null;
  return {
    updates: unpaired || row.status === "creating" ? null : agentUpdateFix(row.adoption?.updateBlocked, consoleUrl),
    unpaired,
    level: adoptionLevel(row) ?? "limited",
    mode: row.adoption?.mode ?? null,
    egressLine: egressLine(row),
    egressTone: egressTone(row),
    pairing: row.status === "creating",
    agentAddr: row.agentAddr ?? null,
    unreachable: row.status === "creating" ? null : unreachableLine(row.agentAddr ?? null, reach),
  };
}

/**
 * An address with a port, for a URL: an IPv6 address goes in brackets, an IPv4-mapped one
 * (`::ffff:203.0.113.5`) as its IPv4 address.
 */
export function hostForUrl(host: string): string {
  const h = host.trim().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d{1,3}(\.\d{1,3}){3})$/i.exec(h);
  if (mapped) return mapped[1]!;
  return h.includes(":") ? `[${h}]` : h;
}

/**
 * Where `controlclaw connect` reaches the firewall's pairing endpoint (`:8801`): the pages address,
 * else the address its adoption request came from. Null when neither is known.
 */
export function pairUrlFor(pagesAddress: string | null | undefined, seenFrom: string | null | undefined): string | null {
  const host = pagesAddress || seenFrom;
  return host ? `http://${hostForUrl(host)}:8801` : null;
}

/**
 * `ip:port` or `[ipv6]:port` → its host and port; null when it is not one. The host comes back
 * without brackets.
 */
export function splitHostPort(addr: string): { host: string; port: number } | null {
  const m = /^\[([0-9a-f:.]+)\]:(\d{1,5})$/i.exec(addr.trim()) ?? /^([^:\[\]]+):(\d{1,5})$/.exec(addr.trim());
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1]!, port } : null;
}

/** A pages address: a hostname or an IPv4 address, no port, no scheme (`vm_hostname` on the firewall). */
export function validPagesAddress(name: string): boolean {
  const n = name.trim();
  return n.length > 0 && n.length <= 253 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(n);
}

/**
 * Where the firewall calls a paired agent: the `agent_listen` it paired with, else its address on
 * port 3100, as the firewall itself does (`cc_local::pairing::AGENT_PORT`). A WireGuard agent sends
 * no listen address, since it learns its tunnel address only from the pairing's answer.
 */
export function pairedAddr(p: { agent_addr?: string | null; private_ip?: string | null }): string | null {
  if (p.agent_addr) return p.agent_addr;
  return p.private_ip ? `${p.private_ip}:3100` : null;
}

/**
 * What an adopted firewall is still handed while its organization is stopped for billing (byoc.md
 * §12): the calls that stop and start its agents. It keeps its last rules and takes no changes.
 */
export const ADOPTED_UNPAID_ACTIONS = ["agent.call"] as const;
