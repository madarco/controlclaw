import type { VmStopReason } from "@/lib/db/schema/vm";
import { writeToSupport } from "@/lib/sign-in-refusals";

/**
 * Why a box is stopped, in the words the console shows (docs/features/stop-reasons.md). Pure: the
 * agent card, the list, the Home tab, the firewall page and the admin panel all read it from here.
 */

/** What the console offers next to the words. */
export type StopAction = "start" | "billing" | "doctor" | "support" | null;

export type StopLine = {
  /** Short, for a status pill: "Stopped by Jordan, 14 Nov". */
  label: string;
  /** One sentence for a page with room: what happened and what to do. */
  detail: string;
  /** A stop nobody asked for: the card reads as needing help. */
  unexpected: boolean;
  action: StopAction;
};

/** "14 Nov", in the reader's time zone; the year only when it is not this year's. */
export function stopDay(at: string, now: Date = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** The person's first name, or the whole name when it is one word; never an email's domain. */
function who(r: VmStopReason): string {
  const name = r.by?.name?.trim();
  if (!name) return "someone";
  if (name.includes("@")) return name.slice(0, name.indexOf("@"));
  return name.split(/\s+/)[0]!;
}

/**
 * The line for a box that is stopped, or null when there is nothing to say: no reason recorded (a
 * box stopped before reasons existed reads plain "Stopped"). `role` words the firewall's own lines.
 * `support` is the address to write to (`lib/support-address.ts`); without it that sentence is left out.
 */
export function stopLine(r: VmStopReason | null | undefined, opts: { role?: "openclaw" | "mitm" | "gbrain"; now?: Date; support?: string | null } = {}): StopLine | null {
  if (!r) return null;
  const day = stopDay(r.at, opts.now);
  const on = day ? `, ${day}` : "";
  const what = opts.role === "mitm" ? "The firewall" : r.layer === "openclaw" ? "OpenClaw" : "The agent";
  const note = r.note?.trim() ? ` Note: “${r.note.trim()}”` : "";
  switch (r.kind) {
    case "person":
      return { label: `Stopped by ${who(r)}${on}`, detail: `${what} was stopped by ${r.by?.name?.trim() || "someone in your organization"}${on}.${note}`, unexpected: false, action: "start" };
    case "agent":
      return { label: `Stopped itself${on}`, detail: `The agent stopped its own OpenClaw${on}.`, unexpected: false, action: "start" };
    case "admin":
      return { label: `Stopped by ControlClaw${on}`, detail: `${what} was stopped by ControlClaw support${on}.${writeToSupport(opts.support, " to ask why")}`, unexpected: false, action: "support" };
    case "plan_ended":
      return { label: "Stopped: the plan ended", detail: `${what} was stopped because the plan ended${on}. Nothing was deleted; paying starts it again.`, unexpected: false, action: "billing" };
    case "suspended":
      return { label: "Stopped: organization suspended", detail: `${what} was stopped because the organization is suspended.${writeToSupport(opts.support)}`, unexpected: false, action: "support" };
    case "banned":
      return { label: "Stopped: organization banned", detail: `${what} was stopped because the organization was banned.`, unexpected: false, action: "support" };
    case "snapshot":
      return { label: "Stopped for a snapshot", detail: `${what} is stopped while ControlClaw takes a snapshot of it. It starts again when the snapshot is done.`, unexpected: false, action: null };
    case "doctor":
      return { label: "Running OpenClaw doctor", detail: "OpenClaw is stopped while OpenClaw doctor runs. It starts again when doctor ends.", unexpected: false, action: null };
    case "unexpected": {
      const how =
        r.how === "provider"
          ? "Its server was powered off at Hetzner, not from ControlClaw"
          : "Its server shut down by itself: from inside the server, or after a crash";
      const next = opts.role === "mitm" ? "Power it on, or Hard reboot it, then read its Logs." : "Start it, then open Doctor if it stops again.";
      return { label: "Stopped unexpectedly", detail: `${what} stopped unexpectedly${on}. ${how}. ${next}`, unexpected: true, action: opts.role === "mitm" ? "start" : "doctor" };
    }
  }
}

/** Reasons a person or a rule chose: nothing for Doctor to repair. */
export function stoppedOnPurpose(r: VmStopReason | null | undefined): boolean {
  return !!r && r.kind !== "unexpected";
}
