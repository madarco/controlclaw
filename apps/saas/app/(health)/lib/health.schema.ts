import { z } from "zod";

/**
 * The health check on an agent's Doctor tab (docs/plans/health-check.md,
 * docs/features/health-check.md). Every line is plain words and a tone; every fix is one of the
 * actions the console already has, with the rules it already has.
 */

export type HealthTone = "ok" | "warn" | "err" | "neutral";

export type HealthFix =
  | { kind: "start-agent" }
  | { kind: "restart-agent" }
  | { kind: "turn-on-agent" }
  | { kind: "restart-firewall" }
  | { kind: "firewall-page" }
  | { kind: "firewall-logs" }
  | { kind: "update" }
  | { kind: "doctor" }
  | { kind: "logs" }
  | { kind: "channels" }
  | { kind: "model" }
  | { kind: "kill-switch" }
  /** Opens "Add storage": the agent's own storage is nearly full. */
  | { kind: "add-storage" }
  /** A console page, for a line from the problems list (docs/features/problems.md). */
  | { kind: "link"; label: string; href: string }
  | { kind: "support" };

export type HealthLine = {
  id: string;
  tone: HealthTone;
  title: string;
  detail: string | null;
  fixes: HealthFix[];
};

export type AgentHealthView = {
  vmId: string;
  agentName: string;
  lines: HealthLine[];
  /** The worst tone among the lines. */
  overall: HealthTone;
  canManage: boolean;
  checkedAt: string;
};

/**
 * The CPU, memory and disk meters on an agent's Home tab (docs/plans/agent-resource-meters.md),
 * read live from the agent and stored nowhere. `off`: the server is not running, so it was not
 * asked. `old`: its software has no health summary. A meter that is null had no usable number.
 */
export type AgentResourcesView =
  | {
      state: "ok";
      /**
       * `wait` says why there is no number: `update`, the agent's software is from before CPU use
       * was measured; `measuring`, the agent has not taken its second reading yet; `unavailable`,
       * the agent cannot read its CPU counters.
       */
      cpu: { usedPct: number | null; cores: number | null; wait: "update" | "measuring" | "unavailable" | null };
      memory: { usedPct: number; totalBytes: number | null } | null;
      /** `volume`: the server's disk or the agent's own storage (the encrypted container), whichever is fuller; null from an older agent. */
      disk: { usedPct: number; freeBytes: number | null; totalBytes: number | null; volume: "system" | "data" | null } | null;
      /**
       * Uptime in the Machine section, ISO on the console's clock: when the server booted, and
       * since when OpenClaw has been running. Null when the agent did not say (older software) or,
       * for OpenClaw, while it is not running.
       */
      uptime?: { bootedAt: string | null; openclawSince: string | null; openclawStopped?: boolean };
      checkedAt: string;
    }
  | { state: "off" | "unreachable" | "old" };

export const HEALTH_STEPS = [
  "firewall",
  "firewall-agent",
  "console-agent",
  "openclaw",
  "patches",
  "model",
  "channels",
  "system",
  "update",
  "network",
] as const;
export type HealthStepId = (typeof HEALTH_STEPS)[number];

export const HEALTH_STEP_TITLES: Record<HealthStepId, string> = {
  firewall: "Firewall is reporting in",
  "firewall-agent": "Firewall reaches the agent",
  "console-agent": "Agent’s management service answers",
  openclaw: "OpenClaw is running",
  patches: "Patches and add-ons match this OpenClaw version",
  model: "The model answers",
  channels: "Channels are connected",
  system: "Disk, memory and clock",
  update: "Software is up to date",
  network: "DNS and web access through the firewall",
};

/** Steps that cannot run when an earlier one failed, and which one. */
export const HEALTH_STEP_NEEDS: Partial<Record<HealthStepId, HealthStepId>> = {
  "firewall-agent": "firewall",
  openclaw: "console-agent",
  patches: "console-agent",
  model: "openclaw",
  channels: "console-agent",
  system: "console-agent",
  update: "console-agent",
  network: "console-agent",
};

export type HealthStepResult = {
  step: HealthStepId;
  /** `pending`: the firewall has the request but has not answered yet; ask again with `commandId`. */
  status: "ok" | "warn" | "fail" | "skipped" | "pending";
  title: string;
  detail: string | null;
  fixes: HealthFix[];
  commandId?: string;
};

export const healthVmSchema = z.object({ vmId: z.string().min(1).max(100) });
export const healthStepSchema = z.object({
  vmId: z.string().min(1).max(100),
  step: z.enum(HEALTH_STEPS),
  /** For `firewall-agent`: the probe already queued, to read back. */
  commandId: z.string().min(1).max(100).optional(),
});
