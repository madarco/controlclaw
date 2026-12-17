/**
 * What the console says about the OpenClaw process inside a running box, and what it lets you do
 * with it (T-107).
 *
 * The box's `/status` used to be read as one bit, `systemctl is-active openclaw`, and it was wrong
 * in both directions. A new agent read "OpenClaw running" as soon as the process was spawned, 12-25 s
 * before its gateway answered anything, so Open failed on an agent the console called ready. And an
 * agent whose OpenClaw crashed and was started again every few seconds (prod, 2026-09-30) flipped
 * between "running" and "stopped" on every poll.
 *
 * A vm-agent from T-107 on answers with `state`, worked out on the box from the unit, how its last
 * run ended, and whether the gateway has answered the agent's own handshake
 * (`rust/bins/vm-agent/src/platform/state.rs`). An older one does not, and its `active` is read the
 * way it always was.
 */
export type OpenClawState = "active" | "starting" | "restarting" | "crashing" | "inactive" | "unknown";

/** What `systemctl is-active` prints for a unit that is not running. Anything else is unreadable. */
const UNIT_NOT_ACTIVE: ReadonlySet<string> = new Set(["inactive", "failed", "activating", "deactivating", "reloading"]);

export function openClawStateOf(res: { active: boolean; state?: unknown; status?: unknown; gateway?: unknown }): OpenClawState {
  switch (res.state) {
    case "running":
      return "active";
    case "starting":
      return "starting";
    case "restarting":
      return "restarting";
    // systemd gave up on it, or has not yet: to the person reading the card it is the same thing.
    case "crashing":
    case "failed":
      return "crashing";
    case "stopped":
      return "inactive";
    // The box could not read its own unit (vm-agent `openclaw-state.ts`).
    case "unknown":
      return "unknown";
    default:
      // A vm-agent older than `state`, or a start/stop/restart answer: the unit's own word. A unit
      // that could not be read is unknown, not stopped, and a gateway that answered is running
      // (prod, 2026-10-08: agents that answered on Telegram read "OpenClaw stopped").
      if (res.active || res.gateway === true) return "active";
      return typeof res.status === "string" && UNIT_NOT_ACTIVE.has(res.status) ? "inactive" : "unknown";
  }
}

/** Whether Open (the web chat) can work: only once the gateway answers. */
export function openClawCanOpen(state: OpenClawState): boolean {
  // "unknown" is a box that has not answered yet, and a click is the only way to find out.
  return state === "active" || state === "unknown";
}

/** Whether the process is up or on its way up, which is when Stop rather than Start applies. */
export function openClawIsUp(state: OpenClawState): boolean {
  return state === "active" || state === "starting" || state === "restarting" || state === "crashing";
}

/** On its way somewhere: worth reading again soon. */
export function openClawIsSettling(state: OpenClawState): boolean {
  return state === "starting" || state === "restarting" || state === "crashing";
}

/** Why Open is off, for its tooltip. */
export function openClawOpenBlockedReason(state: OpenClawState): string | undefined {
  switch (state) {
    case "starting":
      return "OpenClaw is starting. Open works once it answers, within about a minute.";
    case "restarting":
      return "OpenClaw is restarting. Open works again in a few seconds.";
    case "crashing":
      return "OpenClaw keeps failing to start. Check its logs, or update the agent.";
    case "inactive":
      return "OpenClaw is stopped. Start it first.";
    default:
      return undefined;
  }
}
