import { ORPCError } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { authedProcedure, viaTool } from "@/lib/orpc";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { hasPermission } from "@/lib/permissions";
import {
  ResizeRefused,
  assertResizable,
  getResizeOptions,
  latestResize,
  resizeView,
  startResize,
} from "@/app/(vm)/lib/resize.server";
import { runGetAgentQuota } from "./agent-quota.server";
import { resolvePlanSlug } from "./agent-quota";
import { resizeOptionsSchema, resizeSchema, startResizeSchema, startedResizeSchema } from "./resize.schema";
import { vmIdSchema } from "@/app/(vm)/rpc/vm.schema";

/**
 * "Change size" (T-90). Three calls: what this agent could become, start one, and follow it.
 *
 * Every one of them is scoped to the caller's organisation and to `role = "openclaw"` — the
 * firewall is not resizable in v1 and the console has no control for it, so a hand-made call must
 * be refused rather than merely unrendered.
 */

/** The agent, checked against the session's organisation. Never a firewall, never another org's box. */
async function loadAgent(vmId: string, organizationId: string) {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), inArray(vm.role, ["openclaw", "gbrain"])),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  return row;
}

/** Turn a refusal into a message the browser may show; anything else keeps its own status. */
function refusal(error: unknown): never {
  if (error instanceof ResizeRefused) throw new ORPCError("PRECONDITION_FAILED", { message: error.message, cause: error });
  throw error;
}

/**
 * The dialog's whole view. Read-only, and open to every role that can see the agent: it is a
 * catalogue plus two facts about their own box, and `startResize` does its own permission check.
 */
const getResize = authedProcedure
  .input(vmIdSchema)
  .output(resizeOptionsSchema)
  .handler(async ({ input, context }) => {
    const row = await loadAgent(input.id, context.session.organizationId);
    const quota = await runGetAgentQuota(context.session.organizationId);
    return getResizeOptions({ row, plan: resolvePlanSlug(quota.plan) });
  });

/** Start one. Returns as soon as it is booked; the work is an Inngest function. */
const resizeAgent = authedProcedure
  .input(startResizeSchema)
  .output(startedResizeSchema)
  .handler(async ({ input, context }) => {
    if (!hasPermission(context.session.memberRole, "manageAgents")) {
      throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can resize agents" });
    }
    // Loaded here as well as inside `startResize` so a firewall id is a 404 rather than a refusal
    // that names a box the caller was not allowed to ask about.
    const row = await loadAgent(input.vmId, context.session.organizationId);
    try {
      assertResizable(row);
      const quota = await runGetAgentQuota(context.session.organizationId);
      const started = await startResize(
        { userId: context.session.userId, memberRole: context.session.memberRole ?? "" },
        input,
        { organizationId: context.session.organizationId, plan: resolvePlanSlug(quota.plan), noProbe: viaTool(context) },
      );
      return { resizeId: started.resizeId, size: started.toSize };
    } catch (error) {
      refusal(error);
    }
  });

/**
 * Follow the one in flight. Polled by the open dialog and by the agent page, which is how the card
 * stops saying "Resizing" without a reload.
 */
const getResizeStatus = authedProcedure
  .input(vmIdSchema)
  .output(resizeSchema.nullable())
  .handler(async ({ input, context }) => {
    await loadAgent(input.id, context.session.organizationId);
    const row = await latestResize(input.id);
    return row ? resizeView(row) : null;
  });

export const resizeRouter = { getResize, resizeAgent, getResizeStatus };
