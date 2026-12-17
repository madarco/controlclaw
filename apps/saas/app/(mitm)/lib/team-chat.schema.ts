import { z } from "zod";
import type { TeamChatAgentStatus, TeamChatState } from "@/lib/db/schema/mitm";
import type { AgentUpdateChangeView } from "@/app/(agents)/lib/agent-update.schema";

/** Team chat (docs/features/team-chat.md): the console's side of ClickClack on the firewall. */

export const teamChatChangeSchema = z.object({ changeId: z.string().min(1).max(64) });
export const teamChatConfirmSchema = teamChatChangeSchema.extend({
  code: z.string().trim().min(4).max(16),
});

/** The provisional summary, until the firewall's own line replaces it. */
export const TEAM_CHAT_SUMMARY = "Turn on Team chat";

export type TeamChatAgentView = {
  vmId: string;
  name: string;
  status: TeamChatAgentStatus;
  error: string | null;
  at: string;
};

export type TeamChatView = {
  /** What an owner or admin asked for. */
  desired: boolean;
  /** What the firewall says it is doing. */
  state: TeamChatState;
  message: string | null;
  /** The org's agents the firewall reports, with their names. Agents it does not know yet are left out. */
  agents: TeamChatAgentView[];
  hasFirewall: boolean;
  /** The firewall reports the `team_chat` feature. */
  supported: boolean;
  /** The firewall has reported in recently. */
  reachable: boolean;
  /** Owners and admins: may turn it on or off. */
  canManage: boolean;
  /** A code is waiting (from our change row or the firewall's beat). */
  codePending: boolean;
  /** The change waiting for a code, for the code dialog. Owners and admins only. */
  pending: AgentUpdateChangeView | null;
};

/** One line for the state, as the person reads it. Pure, shared by the card and the page. */
export function teamChatStatusLine(v: Pick<TeamChatView, "desired" | "state" | "message" | "supported" | "hasFirewall" | "codePending">): {
  tone: "neutral" | "ok" | "warn" | "err";
  text: string;
} {
  if (!v.hasFirewall) return { tone: "neutral", text: "Team chat runs on your firewall. Create an agent first." };
  if (v.codePending) return { tone: "warn", text: "Waiting for the code your firewall sent." };
  if (!v.desired) {
    if (!v.supported) return { tone: "neutral", text: "Update your firewall to use Team chat." };
    return v.state === "stopping" ? { tone: "neutral", text: "Turning off…" } : { tone: "neutral", text: "Team chat is off." };
  }
  if (v.state === "failed") return { tone: "err", text: v.message ? `Team chat failed: ${v.message}` : "Team chat failed to start." };
  if (v.state === "running") return { tone: "ok", text: "Team chat is running." };
  if (v.state === "off") return { tone: "warn", text: "Your firewall hasn’t started Team chat yet." };
  if (v.state === "stopping") return { tone: "neutral", text: "Turning off…" };
  return { tone: "warn", text: "Team chat is starting." };
}

export const TEAM_CHAT_AGENT_LABEL: Record<TeamChatAgentStatus, string> = {
  connecting: "Connecting",
  connected: "Connected",
  failed: "Failed",
  removing: "Removing",
};

/** The stored row, as far as the view needs it. */
export type TeamChatRowLike = {
  desired: boolean;
  state: TeamChatState;
  message: string | null;
  pending: { changeId: string; expiresAt: string } | null;
  agents: Array<{ vmId: string; status: TeamChatAgentStatus; error: string | null; at: string }>;
};

/**
 * The view, from what is stored. Pure, for tests. An agent the firewall reports that is not one of
 * this org's agents is dropped; a beat's `pending` counts only until its `expiresAt`.
 */
export function buildTeamChatView(input: {
  row: TeamChatRowLike | null;
  firewall: { access: { teamChat?: boolean } | null; lastSeenAt: Date | null } | null;
  names: Map<string, string>;
  canManage: boolean;
  pending: AgentUpdateChangeView | null;
  reachableMs: number;
  now: Date;
}): TeamChatView {
  const { row, firewall, names, now } = input;
  const beatPending = !!row?.pending && Date.parse(row.pending.expiresAt) > now.getTime();
  const pending = input.canManage ? input.pending : null;
  return {
    desired: row?.desired ?? false,
    state: row?.state ?? "off",
    message: row?.message ?? null,
    agents: (row?.agents ?? []).flatMap((a) => {
      const name = names.get(a.vmId);
      return name === undefined ? [] : [{ vmId: a.vmId, name, status: a.status, error: a.error, at: a.at }];
    }),
    hasFirewall: !!firewall,
    supported: firewall?.access?.teamChat === true,
    reachable: !!firewall?.lastSeenAt && now.getTime() - firewall.lastSeenAt.getTime() <= input.reachableMs,
    canManage: input.canManage,
    codePending: input.pending?.status === "awaiting_code" || beatPending,
    pending,
  };
}

/** The pill tone for an agent's place in Team chat. `null` is an agent the firewall has not reported yet. */
export function teamChatAgentTone(status: TeamChatAgentStatus | null): "allow" | "ask" | "block" | "muted" {
  if (status === "connected") return "allow";
  if (status === "failed") return "block";
  if (status === "removing") return "muted";
  return "ask";
}
