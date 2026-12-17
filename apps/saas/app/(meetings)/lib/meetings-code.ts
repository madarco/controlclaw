import { autoJoinWidens, fullAgentWidens, presentWidens, type MeetingPolicy } from "@controlclaw/meetings";

/**
 * Whether saving `next` makes the firewall ask for a confirmation code, so the save bar can say so
 * before anyone presses Save. The same rule as the firewall's `meetings.propose`
 * (rust/bins/mitm-agent/src/channels/meetings.rs): turning meetings off never needs one; otherwise none only
 * while meetings are on, stay on the same voice and nothing widens (joining by itself, Full agent,
 * presenting). An organization with no chat for codes yet gets none either, which the console
 * cannot see: it says a code is needed.
 */
export function meetingsChangeNeedsCode(applied: MeetingPolicy | null, next: MeetingPolicy): boolean {
  if (!next.enabled) return false;
  if (!applied?.enabled) return true;
  if (JSON.stringify(applied.speech ?? null) !== JSON.stringify(next.speech ?? null)) return true;
  return autoJoinWidens(applied.autoJoin, next.autoJoin) || fullAgentWidens(applied.fullAgent, next.fullAgent) || presentWidens(applied.present, next.present);
}

/**
 * The save bar on the Meetings tab: whether it shows, and what it says. It shows while there is
 * something to save: an edit, a change on its way, saved settings the firewall has not approved
 * (`out_of_sync`), or a change whose code expired or was cancelled, which the code dialog tells the
 * person to save again for a new code. Null: no bar.
 */
export function meetingsSaveBar(state: string, dirty: boolean, busy: boolean, needsCode: boolean): { text: string; spinning: boolean; canSave: boolean } | null {
  const code = needsCode ? " · needs a confirmation code" : "";
  if (busy || state === "queued") return { text: "Waiting for firewall…", spinning: true, canSave: false };
  if (state === "awaiting_code") return { text: "Waiting for your confirmation code…", spinning: false, canSave: false };
  if (dirty) return { text: `Unsaved changes${code}`, spinning: false, canSave: true };
  if (state === "expired" || state === "cancelled")
    return { text: `The last change was not confirmed. Save again${needsCode ? " for a new code" : ""}.`, spinning: false, canSave: true };
  if (state === "out_of_sync") return { text: `Your saved settings are not the approved ones yet${code}`, spinning: false, canSave: true };
  return null;
}

/**
 * The change a code for new meeting instructions confirms: the first line of the firewall's message
 * (`instructionsCodeParts` in rust/bins/mitm-agent/src/channels/meetings.rs), word for word. `withSettings`: the
 * same code also confirms a meetings change that needs one.
 */
export function instructionsCodeSummary(hostname: string, withSettings: boolean): string {
  return `Confirm new meeting instructions for ${hostname}${withSettings ? ", and a change to its meetings" : ""}`;
}
