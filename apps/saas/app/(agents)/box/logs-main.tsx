/**
 * The agent's log as a page the box serves itself, at `https://<handle>.<domain>/__cc/logs`
 * (docs/plans/browser-enrollment.md §7 and §9, step 1).
 *
 * Why the box serves it. OpenClaw's log can carry message text and tool arguments, and reading it
 * through the console means the control plane reads it with its own key. Served from here, it is
 * read with this browser's session on the box, which only a firewall-checked Open gives out.
 *
 * The `AgentLogs` viewer (also on `/demo/logs`), bundled with the file explorer by
 * `scripts/build-box-files.mjs`. The vm-agent serves it inside the box's shared
 * header and sidebar (`rust/bins/vm-agent/src/boxside/access.rs`).
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AgentLogsBoxPage } from "../components/AgentLogs";
import type { LogSource, VmLogLine, VmLogsResponse, VmServiceState } from "../lib/agent-logs";
import "../../(files)/box/box.css";

/** Same-origin reads with this box's session cookie. */
const source: LogSource = {
  snapshot: async (lines) => {
    const res = await fetch(`/__cc/logs/snapshot?lines=${lines}`, { credentials: "same-origin" });
    if (!res.ok) throw new Error(res.status === 401 ? "Your session on this agent has expired. Open Logs again from your ControlClaw console." : `Could not load the log (error ${res.status}). Reload the page to try again.`);
    return (await res.json()) as VmLogsResponse;
  },
  stream: (onEvent) => {
    const es = new EventSource("/__cc/logs/stream", { withCredentials: true });
    es.onmessage = (ev) => {
      try {
        onEvent({ type: "line", line: JSON.parse(ev.data) as VmLogLine });
      } catch {
        // malformed frame: skip
      }
    };
    es.addEventListener("service", (ev) => {
      try {
        onEvent({ type: "service", service: JSON.parse((ev as MessageEvent).data) as VmServiceState });
      } catch {
        // skip
      }
    });
    es.addEventListener("end", (ev) => {
      let reason = "ended";
      try {
        reason = (JSON.parse((ev as MessageEvent).data) as { reason?: string }).reason ?? reason;
      } catch {
        // keep default
      }
      onEvent({ type: "end", reason });
    });
    es.onerror = () => onEvent({ type: "error" });
    return () => es.close();
  },
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AgentLogsBoxPage source={source} />
  </StrictMode>,
);
