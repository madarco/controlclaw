import "server-only";
import { and, eq } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { getVmScreenThumb, VmAgentHttpError } from "@/app/(vm)/lib/vm-command";
import { ScreenThumbCache, SCREEN_THUMB_MAX_BYTES, type ScreenThumbView } from "./screen-thumb";

/**
 * The agent's screen picture, read from the agent with the console's token and handed to the
 * browser as a data URL from the console's own origin, so it shows in every browser. Shown to
 * whoever can see the agent in the console. Never stored and never logged: the only copy is the
 * in-memory cache below, for at most 15 s.
 */

/** The read's budget: the agent captures in well under a second, and a slow one must not pile reads up. */
const SCREEN_THUMB_TIMEOUT_MS = 8_000;

const cache = new ScreenThumbCache();

export async function agentScreenThumb(organizationId: string, vmId: string): Promise<ScreenThumbView> {
  const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")) });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  if (agent.status !== "running") {
    cache.drop(agent.id);
    return { state: "none" };
  }
  // Keyed by agent only, after the organization check above: the picture is the same for everyone who may see it.
  return cache.get(agent.id, async () => {
    try {
      const { jpeg, capturedAt } = await getVmScreenThumb(agent, SCREEN_THUMB_TIMEOUT_MS, SCREEN_THUMB_MAX_BYTES);
      if (jpeg.length === 0) return { state: "none" };
      return { state: "ok", src: `data:image/jpeg;base64,${jpeg.toString("base64")}`, capturedAt };
    } catch (err) {
      // An old agent (404), or no screen or no capture tools (503): the card draws its tile. Anything
      // else (slow, unreachable) is not kept, and the card keeps the picture it has.
      if (err instanceof VmAgentHttpError && (err.status === 404 || err.status === 503)) return { state: "none" };
      return { state: "error" };
    }
  });
}
