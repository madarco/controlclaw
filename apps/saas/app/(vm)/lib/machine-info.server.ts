import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { machineInfo, type MachineInfo, type MachineSource } from "./machine-info";

type MachineRow = Omit<MachineSource, "dockerHost"> & { organizationId: string; dockerHostId: string | null };

/** The machine facts for one vm row, with its Docker host (in the same organization) read for a box in Docker. */
export async function machineInfoFor(row: MachineRow): Promise<MachineInfo> {
  const [host] =
    row.provider === "docker" && row.dockerHostId
      ? await db
          .select({ name: dockerHost.name, lastCheck: dockerHost.lastCheck })
          .from(dockerHost)
          .where(and(eq(dockerHost.id, row.dockerHostId), eq(dockerHost.organizationId, row.organizationId)))
          .limit(1)
      : [];
  return machineInfo({ ...row, dockerHost: host ?? null });
}
