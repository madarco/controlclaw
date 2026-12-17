import "server-only";
import type { MeetingOrders } from "@controlclaw/meetings/archive";
import { callVmAgent } from "@/app/(vm)/lib/vm-command";
import { decryptSecret, encryptSecret } from "@/lib/secrets-crypto";

/**
 * Meeting instructions written from the console (docs/plans/console-v3.md, unit 11). They are the
 * "Standing orders: meetings" section of ControlClaw's instructions on the agent (outside its workspace). The console reads them from the
 * agent for its editor; a change rides on a meetings change to the firewall, which asks for a code
 * and then has the agent write the section. The console keeps the new text only while that change
 * waits (`agent_meetings.pending_instructions_ciphertext`).
 */

/** Why the firewall did not write them: changed on the agent since they were read, no workspace yet, nobody to send a code to, too long for the code message, characters it cannot show, or anything else. */
export type InstructionsFailure = "changed" | "waiting" | "no_code" | "too_long" | "characters" | "failed";

export type MeetingInstructionsView = {
  /** The agent and its firewall both take instructions from the console. */
  supported: boolean;
  /** The agent takes them from its firewall; `supported` false then means the firewall is older. */
  agentUpdated: boolean;
  /** What the agent has now; null when it could not be read (stopped, unreachable). */
  current: MeetingOrders | null;
  /** The text a change waiting for its code would write. */
  pending: string | null;
  failure: InstructionsFailure | null;
  /** Members see whether there are instructions, not their text (`current.text` and `pending` are empty). */
  hidden?: { exists: boolean };
};

/** What a member may see of them: whether there are any. */
export function forMember(view: MeetingInstructionsView): MeetingInstructionsView {
  const exists = !!(view.pending ?? view.current?.text ?? "").trim();
  return {
    ...view,
    current: view.current && { ...view.current, text: "", version: "" },
    pending: view.pending === null ? null : "",
    hidden: { exists },
  };
}

/** How long the editor waits for the agent's answer on each refresh. */
const READ_TIMEOUT_MS = 3_000;

export function sealInstructions(value: { text: string; version: string }): string {
  return JSON.stringify(encryptSecret(JSON.stringify(value)));
}

/** The kept instructions and the version they replace, or null. */
export function openPendingInstructions(sealed: string | null): { text: string; version: string } | null {
  if (!sealed) return null;
  try {
    const value = JSON.parse(decryptSecret(JSON.parse(sealed))) as { text?: unknown; version?: unknown };
    return typeof value.text === "string" && typeof value.version === "string" ? { text: value.text, version: value.version } : null;
  } catch (error) {
    console.error("[meetings] the pending instructions could not be read", { error: (error as Error).message });
    return null;
  }
}

function parseOrders(value: unknown): MeetingOrders | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.text !== "string" || typeof v.version !== "string") return null;
  return { text: v.text, version: v.version, changedOutside: v.changedOutside === true, ...(v.waiting === true ? { waiting: true } : {}) };
}

export async function instructionsView(
  box: Parameters<typeof callVmAgent>[0] & { status: string },
  { supported, agentUpdated }: { supported: boolean; agentUpdated: boolean },
  pendingSealed: string | null,
  failure: InstructionsFailure | null,
): Promise<MeetingInstructionsView> {
  if (!supported) return { supported, agentUpdated, current: null, pending: null, failure: null };
  let current: MeetingOrders | null = null;
  if (box.status === "running") {
    try {
      current = parseOrders(await callVmAgent(box, "/meetings/instructions", "GET", READ_TIMEOUT_MS));
    } catch (error) {
      console.warn("[meetings] instructions read failed", { vmId: box.id, error: (error as Error).message.slice(0, 200) });
    }
  }
  return { supported, agentUpdated, current, pending: openPendingInstructions(pendingSealed)?.text ?? null, failure };
}
