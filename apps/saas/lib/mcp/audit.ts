import "server-only";
import { eq, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";

export type McpCallStatus = "started" | "succeeded" | "failed" | "blocked";

/**
 * One `agent_activity` row per MCP tool call (`docs/plans/controlplane-mcp.md` §10): who, through
 * which client, which tool, how it ended and how long it took. Never the arguments or the result.
 * Written by the control plane itself, so it is not part of the box ingest's `SOURCES_BY_ROLE`.
 * Best effort: a failed write is logged and does not fail the call.
 */
export async function recordMcpCall(input: {
  organizationId: string;
  /** The agent, for agent calls; null for a person's client. */
  vmId: string | null;
  principal: string;
  actorName: string | null;
  clientId?: string | null;
  clientName?: string | null;
  tool: string;
  status: McpCallStatus;
  durationMs: number;
  errorCode?: string | null;
}): Promise<string | null> {
  const id = cuid();
  const via = input.clientName ?? (input.vmId ? null : "an MCP client");
  try {
    await db.insert(agentActivity).values({
      id,
      organizationId: input.organizationId,
      vmId: input.vmId,
      source: "mcp_call",
      status: input.status,
      occurredAt: new Date(),
      summary: [input.tool, [input.actorName, via && `via ${via}`].filter(Boolean).join(" ")].filter(Boolean).join(" · "),
      detail: {
        principal: input.principal,
        actor: input.actorName,
        clientId: input.clientId ?? null,
        client: input.clientName ?? null,
        tool: input.tool,
        durationMs: input.durationMs,
        ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      },
      dedupeKey: `mcp:${id}`,
    });
    return id;
  } catch (error) {
    console.error("recordMcpCall failed", { tool: input.tool, error });
    return null;
  }
}

/**
 * Settles a call recorded as `started`: written before the call runs, so calls sent together count
 * against the rate limit at once rather than only after each one finishes.
 */
export async function finishMcpCall(
  id: string | null,
  input: {
    status: Exclude<McpCallStatus, "started">;
    durationMs: number;
    errorCode?: string | null;
    /** A tool that waits for `confirm: true` answered with what it would do, and changed nothing. */
    preview?: boolean;
  },
): Promise<void> {
  if (!id) return;
  try {
    await db
      .update(agentActivity)
      .set({
        status: input.status,
        ...(input.preview ? { summary: sql`${agentActivity.summary} || ' · preview only, nothing changed'` } : {}),
        detail: sql`${agentActivity.detail} || ${JSON.stringify({ durationMs: input.durationMs, ...(input.errorCode ? { errorCode: input.errorCode } : {}), ...(input.preview ? { preview: true } : {}) })}::jsonb`,
      })
      .where(eq(agentActivity.id, id));
  } catch (error) {
    console.error("finishMcpCall failed", error);
  }
}
