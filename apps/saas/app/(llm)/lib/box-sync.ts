import type { AgentLlmBindingState, AgentLlmRole, LlmCredentialState, LlmProvider } from "@/lib/db/schema/llm";
import { bareModelRef, catalogEntry, isForAgents, normalizedModelRef } from "./llm.schema";

/**
 * Matching an agent's bindings to what its box says it runs (docs/features/llm-providers.md,
 * "When the box and the console disagree"). Pure, so the rules can be tested without a box.
 *
 * The box is the truth for what an agent answers with. The rows can fall behind it in two ways:
 * a push the box answered too late for (the firewall gave up waiting, the box went on and applied
 * it), and anything that settled the rows without the box's say. Real case, 2026-09-27: a switch to
 * ChatGPT timed out after 30 s on the firewall, the rows kept the included tokens as the main model,
 * and the box had been answering with ChatGPT all along.
 */

/**
 * How long a binding may wait for the box to show it after its change settled. `/llm/apply` runs
 * OpenClaw's CLI once per credential (up to 45 s each) and may restart the gateway, so a box that
 * did not answer the firewall in time is often still busy applying.
 */
export const LLM_CONFIRM_GRACE_MS = 3 * 60_000;

/** Heartbeat reads of one agent's box while a binding is being confirmed, at most this often. */
export const LLM_CONFIRM_READ_EVERY_MS = 20_000;

/**
 * The firewall's per-agent error for a box that never answered (`AgentTimeoutError` in
 * rust/bins/mitm-agent/src/core/agent_client.rs). Firewalls from before `timedOut` rode along in the
 * result only have the message.
 */
export function isAgentTimeout(f: { error?: unknown; timedOut?: unknown }): boolean {
  if (f.timedOut === true) return true;
  return typeof f.error === "string" && /did not answer in time/i.test(f.error);
}

/**
 * The box answered and said no (`agent 500: …`): it ran the change, OpenClaw refused it, and the
 * box still runs what it ran before. A definite outcome, unlike a timeout or a box that could not be
 * reached (a new agent before its certificate exists, T-103), which are retried instead.
 * Firewalls from before `refused` rode along only have the message, which they prefix the same way.
 */
export function isAgentRefusal(f: { error?: unknown; refused?: unknown; timedOut?: unknown }): boolean {
  if (isAgentTimeout(f)) return false;
  if (f.refused === true) return true;
  return typeof f.error === "string" && /^agent (400|500): /.test(f.error);
}

/** `openai/gpt-5.6-sol@openai:controlclaw-chatgpt` → the bare ref and our auth profile, if pinned. */
export function parseBoxModelRef(ref: string): { model: string; profileId: string | null } {
  const model = bareModelRef(ref);
  return { model, profileId: model === ref ? null : ref.slice(model.length + 1) };
}

export type SyncCredential = { id: string; provider: LlmProvider; state: LlmCredentialState };
export type SyncBinding = { id: string; credentialId: string; model: string; role: AgentLlmRole | null; state: AgentLlmBindingState };
export type BoxModelReport = { primary: string | null; fallbacks: string[] };
type Slot = { credentialId: string; model: string };

/**
 * Which of the organisation's credentials a ref on the box is. Only an `active` one, and only when
 * exactly one fits: an OpenAI key and a ChatGPT login are both OpenClaw's `openai`, so a bare ref
 * with no profile on it could be either and is left alone.
 */
export function matchBoxRef(ref: string | null | undefined, credentials: SyncCredential[]): Slot | null {
  if (!ref) return null;
  const { model, profileId } = parseBoxModelRef(ref);
  const hits = credentials.filter((c) => {
    if (c.state !== "active") return false;
    const entry = catalogEntry(c.provider);
    if (!isForAgents(entry) || !model.startsWith(`${entry.openclawProvider}/`)) return false;
    return profileId ? entry.authProfileId === profileId : true;
  });
  return hits.length === 1 ? { credentialId: hits[0].id, model } : null;
}

function sameSlot(b: SyncBinding | undefined, s: Slot | null, credentials: SyncCredential[]): boolean {
  if (!b || !s) return !b && !s;
  if (b.credentialId !== s.credentialId) return false;
  const cred = credentials.find((c) => c.id === b.credentialId);
  return !!cred && normalizedModelRef(b.model, catalogEntry(cred.provider)) === s.model;
}

export type BoxSync =
  /** The rows already say what the box runs, or the box runs something we cannot name. */
  | { kind: "none" }
  /** A binding is still on its way to the box. Leave everything as it is for now. */
  | { kind: "wait" }
  /** Past the grace period and the box still does not show these bindings: it did not take them. */
  | { kind: "not_taken"; bindingIds: string[] }
  /**
   * Make the rows say what the box runs. `primary` and a `secondary` with `onBox` are held and
   * `active`; a `secondary` without it is one the box has a fallback for that we cannot name, so
   * it keeps its slot and its state. `drop` are the live bindings the box does not have. `moved` is
   * false when only a state is confirmed, which is not news; true when a slot or a model changed,
   * which goes on the Activity page.
   */
  | { kind: "sync"; primary: Slot; secondary: (Slot & { onBox: boolean }) | null; drop: string[]; moved: boolean };

/**
 * What to do with an agent's bindings, given what its box just reported.
 *
 * - A `pending` binding the box does not show yet is waited for until `LLM_CONFIRM_GRACE_MS` after
 *   its change settled (`settledAt`), then reported as not taken. Nothing moves meanwhile: the box
 *   has not caught up, so what it says is not the arrangement anybody chose.
 * - A `failed` binding the box does not show is left for the console to show: waited for while the
 *   control plane is still re-sending it (`retrying`), and not overwritten after that either, since
 *   it is a choice somebody made that did not land, and hiding it would hide the failure.
 * - Otherwise the box wins, but only when its main model is one of the organisation's active
 *   credentials. Its fallback takes the second slot when we can name it; a fallback we cannot name
 *   leaves the second slot as it was; no fallback on the box means none in the rows either.
 */
export function planBoxSync(input: {
  report: BoxModelReport;
  bindings: SyncBinding[];
  credentials: SyncCredential[];
  settledAt: Date | null;
  retrying: boolean;
  now: Date;
}): BoxSync {
  const { report, credentials, now } = input;
  const live = input.bindings.filter((b) => b.state !== "removed");
  const onBox = [report.primary, ...report.fallbacks].map((r) => matchBoxRef(r, credentials)).filter((s): s is Slot => !!s);
  const shown = (b: SyncBinding) => onBox.some((s) => sameSlot(b, s, credentials));

  const unconfirmed = live.filter((b) => b.state === "pending" && !shown(b));
  if (unconfirmed.length) {
    const since = input.settledAt?.getTime() ?? 0;
    if (now.getTime() - since < LLM_CONFIRM_GRACE_MS) return { kind: "wait" };
    return { kind: "not_taken", bindingIds: unconfirmed.map((b) => b.id) };
  }
  if (live.some((b) => b.state === "failed" && !shown(b))) return input.retrying ? { kind: "wait" } : { kind: "none" };

  const primary = matchBoxRef(report.primary, credentials);
  if (!primary) return { kind: "none" };
  const oldPrimary = live.find((b) => b.role === "primary");
  const oldSecondary = live.find((b) => b.role === "secondary");
  const named = matchBoxRef(report.fallbacks[0], credentials);
  let secondary: (Slot & { onBox: boolean }) | null = null;
  if (named && named.credentialId !== primary.credentialId) secondary = { ...named, onBox: true };
  else if (!named && report.fallbacks.length && oldSecondary && oldSecondary.credentialId !== primary.credentialId) {
    secondary = { credentialId: oldSecondary.credentialId, model: oldSecondary.model, onBox: false };
  }

  // A fallback we could not name is the old one kept where it was: that slot did not move.
  const moved = !sameSlot(oldPrimary, primary, credentials) || (secondary?.onBox !== false && !sameSlot(oldSecondary, secondary, credentials));
  const keep = new Set([primary.credentialId, secondary?.credentialId]);
  const drop = live.filter((b) => !keep.has(b.credentialId)).map((b) => b.id);
  const held = (s: Slot | null) => (s ? live.find((b) => b.credentialId === s.credentialId) : undefined);
  const confirmed = held(primary)?.state === "active" && (!secondary?.onBox || held(secondary)?.state === "active");
  if (!moved && !drop.length && confirmed) return { kind: "none" };
  return { kind: "sync", primary, secondary, drop, moved };
}
