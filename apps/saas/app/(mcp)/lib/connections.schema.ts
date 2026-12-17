import { z } from "zod";

export const disconnectInputSchema = z.object({ consentId: z.string().min(1) });
/**
 * The procedure's input. The console's Connected apps list a person's connections in every
 * organization, so it disconnects any of their own; `apps_disconnect` sets `organizationOnly`, so an
 * app connected to one organization cannot end the person's connections to another.
 */
export const disconnectCallSchema = disconnectInputSchema.extend({ organizationOnly: z.literal(true).optional() });
export const setCodesInConsoleInputSchema = z.object({ enabled: z.boolean() });

/** One connected MCP client: one person, one client, one organization. */
export type McpConnection = {
  id: string;
  clientName: string | null;
  /** The host of a CIMD client id (`claude.ai`), or null for a dynamically registered client. */
  verifiedHost: string | null;
  organizationId: string;
  organizationName: string;
  userId: string;
  userName: string;
  userEmail: string;
  scopes: string[];
  connectedAt: string;
  lastUsedAt: string | null;
};

/** What the Apps section of the Devices page shows. */
export type ConnectedAppsView = {
  /** The URL a person adds to their MCP client. */
  serverUrl: string;
  /** The viewer's own connections, in every organization. */
  mine: McpConnection[];
  /** Everyone's connections to the active organization; null when the role may not see them. */
  organization: McpConnection[] | null;
  organizationName: string;
  userId: string;
  /** The "codes only in the console" switch; null when the role may not change it. */
  codesInConsole: boolean | null;
};
