import { z } from "zod";

/** One open problem as the console, the email and the MCP tools show it (docs/features/problems.md). */
export type ProblemView = {
  id: string;
  kind: string;
  /** The agent, or null for the firewall or the organization. */
  vmId: string | null;
  agentName: string | null;
  severity: "warn" | "err";
  /** One plain sentence. */
  text: string;
  /** Where to fix it, a console path; null when there is nothing to do on our side. */
  fix: { label: string; href: string } | null;
  firstSeenAt: string;
  lastSeenAt: string;
  openedAt: string;
};

export const problemsListSchema = z.object({
  /** Only this agent's problems, and the organization's own (the firewall, the included AI). */
  vmId: z.string().min(1).max(64).optional(),
});

export const problemSettingsUpdateSchema = z.object({
  /** Email owners and admins about new problems, at most once a day. */
  emails: z.boolean(),
});

export type ProblemSettingsView = { emails: boolean; lastEmailAt: string | null };
