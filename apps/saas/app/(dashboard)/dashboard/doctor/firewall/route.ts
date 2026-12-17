import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { getSession } from "@/lib/auth";
import { runDoctorStartOnFirewall } from "@/app/(doctor)/lib/doctor.server";
import { doctorFirewallEntry } from "@/app/(doctor)/lib/doctor-firewall-entry";

/**
 * `GET /dashboard/doctor/firewall?vm=<id>`: opens Doctor's own page on the firewall for that agent
 * (or the firewall itself). The links on the agent box and the firewall's pages come here, because
 * only the console can sign the firewall's intent. See `doctor-firewall-entry.ts`.
 *
 * A GET that signs a 60-second intent is safe to follow from anywhere: the intent only opens the
 * firewall's page, in a browser the firewall already enrolled, and starting a repair still takes
 * the confirmation code.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const location = await doctorFirewallEntry(new URL(request.url).searchParams.get("vm"), {
    session: async () => {
      try {
        const s = await getSession();
        return { organizationId: s.organizationId, userId: s.userId, memberRole: s.memberRole, email: s.user?.email ?? null };
      } catch {
        return null;
      }
    },
    findTarget: (organizationId, vmId) =>
      db.query.vm.findFirst({
        where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), inArray(vm.role, ["openclaw", "mitm"])),
        columns: { id: true, role: true },
      }).then((row) => row ?? null),
    firewallOf: (organizationId) =>
      db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")), columns: { id: true, role: true } }).then((row) => row ?? null),
    open: (s, vmId) => runDoctorStartOnFirewall(s.organizationId, { userId: s.userId, memberRole: s.memberRole, email: s.email }, vmId),
  });
  // The firewall's URL carries the intent in its fragment; no Referer is needed on the way.
  return new Response(null, { status: 303, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
