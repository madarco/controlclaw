"use client";

import type { AgentResourcesView } from "../lib/health.schema";
import { useLatestResources } from "../lib/resources-store";

/**
 * Uptime in the Machine section (docs/plans/agent-stats.md, step 5): how long the server has been
 * up, and how long OpenClaw has when it started later. From the reading the Home tab's meters
 * already take (`AgentResourceMeters`), so it asks the agent nothing of its own.
 */
export function AgentUptime({ vmId, view: fixed, now }: { vmId: string; view?: AgentResourcesView | null; now?: Date }) {
  const read = useLatestResources(vmId);
  return <span data-testid="agent-uptime">{uptimeText(fixed === undefined ? read : fixed, now ?? new Date())}</span>;
}

/** OpenClaw starting this long after the server is a restart worth naming. */
const OPENCLAW_RESTART_GAP_MS = 5 * 60_000;

/** "2 days 4 h", "2 days 4 h · OpenClaw 11 min" after a restart, "… · OpenClaw stopped" when the agent says so, or "–". */
export function uptimeText(view: AgentResourcesView | null, now: Date): string {
  if (!view || view.state !== "ok" || !view.uptime?.bootedAt) return "–";
  const booted = Date.parse(view.uptime.bootedAt);
  const server = span(now.getTime() - booted);
  const since = view.uptime.openclawSince ? Date.parse(view.uptime.openclawSince) : null;
  if (since === null) return view.uptime.openclawStopped ? `${server} · OpenClaw stopped` : server;
  return since - booted > OPENCLAW_RESTART_GAP_MS ? `${server} · OpenClaw ${span(now.getTime() - since)}` : server;
}

/** "45s", "12 min", "5 h 3 min", "2 days 4 h". */
export function span(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  const days = d === 1 ? "1 day" : `${d} days`;
  return h % 24 ? `${days} ${h % 24} h` : days;
}
