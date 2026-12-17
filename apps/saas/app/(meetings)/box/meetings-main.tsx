/**
 * The agent's Meetings page as the box serves it, at `https://<handle>.<domain>/__cc/meetings` and
 * `/__cc/meetings/<id>` (rust/bins/vm-agent/src/meetings/mod.rs).
 *
 * Transcripts are what people said in a meeting, so they stay on the agent: this page reads them
 * with the session an enrolled owner browser got from Meeting controls in the console, and the
 * control plane is never on the path. Bundled with the file explorer by
 * `scripts/build-box-files.mjs`.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MeetingsBoxPage, type MeetingsSource } from "../components/box/MeetingsBoxPage";
import "../../(files)/box/box.css";

function page(): { meetingId: string | null; consoleUrl: string | null } {
  try {
    const v = JSON.parse(document.getElementById("cc-meetings")?.textContent ?? "{}") as { meetingId?: string | null; consoleUrl?: string | null };
    // Only an https link: it is put in an anchor.
    return { meetingId: typeof v.meetingId === "string" ? v.meetingId : null, consoleUrl: typeof v.consoleUrl === "string" && v.consoleUrl.startsWith("https://") ? v.consoleUrl : null };
  } catch {
    return { meetingId: null, consoleUrl: null };
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", cache: "no-store", ...init });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.status === 403 && !init?.method)
    throw new Error("Your session on this agent has expired. Press Meeting controls on this agent’s Meetings tab in your console again.");
  if (!res.ok) throw new Error(body.error ?? `The agent answered ${res.status}.`);
  return body as T;
}

const source: MeetingsSource = {
  state: () => call("/__cc/meetings/state"),
  list: (n) => call(`/__cc/meetings/list?page=${n}`),
  item: (id) => call(`/__cc/meetings/item/${encodeURIComponent(id)}`),
  command: (action, body) =>
    call(`/__cc/meetings/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  schedule: () => call("/__cc/meetings/schedule"),
  scheduleCommand: (action, id) =>
    call(`/__cc/meetings/schedule/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) }),
  orders: () => call("/__cc/meetings/instructions"),
  answer: (action, meetingId, requestId) =>
    call(`/__cc/meetings/followup/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ meetingId, requestId }) }),
  signin: (step) => call(`/__cc/meetings/signin/${step}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MeetingsBoxPage source={source} initialId={page().meetingId} consoleUrl={page().consoleUrl} />
  </StrictMode>,
);
