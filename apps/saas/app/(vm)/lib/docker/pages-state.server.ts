import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { pagesProblemOf } from "./docker-hosts.types";

/**
 * Why a Docker box's pages cannot open now: its host's front proxy could not take its port (the
 * host's check and every sync of the proxy keep this, `front-proxy.server.ts`). Null for a box on
 * no Docker host, and when they can.
 */
export async function dockerPagesProblem(box: { provider?: string | null; dockerHostId?: string | null }): Promise<string | null> {
  if (box.provider !== "docker" || !box.dockerHostId) return null;
  const [host] = await db.select({ lastCheck: dockerHost.lastCheck }).from(dockerHost).where(eq(dockerHost.id, box.dockerHostId)).limit(1);
  return pagesProblemOf(host?.lastCheck ?? null);
}
