/**
 * The agent's phone call history as a page the box serves itself, at
 * `https://<handle>.<domain>/__cc/phone` (rust/bins/vm-agent/src/phone/page.rs).
 *
 * Transcripts are what callers said, so they stay on the agent: this page reads them with the
 * session an enrolled browser got from a firewall-checked Open, and the control plane is never on
 * the path. Bundled with the file explorer by `scripts/build-box-files.mjs`.
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PhoneCallHistory, type PhoneHistorySource } from "../components/PhoneCallHistory";
import { BoxPageBody } from "../../(agents)/components/box-kit/box-kit";
import "../../(files)/box/box.css";

function page(): { agentName: string; canDelete: boolean } {
  try {
    const v = JSON.parse(document.getElementById("cc-phone")?.textContent ?? "{}") as { agentName?: string; canDelete?: boolean };
    return { agentName: v.agentName || "Agent", canDelete: v.canDelete === true };
  } catch {
    return { agentName: "Agent", canDelete: false };
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `The agent answered ${res.status}.`);
  return body as T;
}

const source: PhoneHistorySource = {
  list: () => call("/__cc/phone/calls"),
  detail: (id) => call(`/__cc/phone/calls/${encodeURIComponent(id)}`),
  remove: (target) => call("/__cc/phone/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(target) }),
};

const { agentName, canDelete } = page();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BoxPageBody>
      <PhoneCallHistory source={source} canDelete={canDelete} agentName={agentName} />
    </BoxPageBody>
  </StrictMode>,
);
