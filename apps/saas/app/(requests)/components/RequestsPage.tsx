import { getSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { vm } from "@/lib/db/schema/vm";
import { user } from "@/lib/db/schema/auth";
import { desc, eq } from "drizzle-orm";
import { hasPermission } from "@/lib/permissions";
import { RequestsQueue } from "./RequestsQueue";
import { pendingWhere, serializePermissionRequest, shownVmId } from "../lib/requests.rpc";
import { personName } from "@/lib/person-name";
import { firewallKeepsAutoApprove } from "@/app/(mitm)/lib/auto-approve.server";

export default async function RequestsPage() {
  const session = await getSession();

  const rows = await db
    .select({
      pr: permissionRequest,
      vmName: vm.name,
      actorName: user.name,
      actorEmail: user.email,
    })
    .from(permissionRequest)
    .leftJoin(vm, eq(vm.id, shownVmId))
    .leftJoin(user, eq(user.id, permissionRequest.actorUserId))
    .where(pendingWhere(session.organizationId))
    .orderBy(desc(permissionRequest.createdAt));

  const autoOnFirewall = await firewallKeepsAutoApprove(session.organizationId);
  const initial = rows.map(({ pr, vmName, actorName, actorEmail }) =>
    serializePermissionRequest(pr, vmName, personName(actorName, actorEmail), session.memberRole),
  );

  return (
    <div className="mx-auto max-w-[920px] px-6 pt-[30px] pb-24 md:px-9">
      {/* Decided here, from the server session: the client session is not loaded yet while the
          page hydrates, so deciding it there rendered a different button set (hydration error). */}
      <RequestsQueue
        initial={initial}
        autoOnFirewall={autoOnFirewall}
        canAlwaysAllow={
          hasPermission(session.memberRole, "resolvePermissionRequest") && hasPermission(session.memberRole, "manageSecurityRules")
        }
      />
    </div>
  );
}
