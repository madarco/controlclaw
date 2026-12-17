import { authedProcedure } from "@/lib/orpc";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import { diskStatusInput, diskUnlockInput, type DiskStatusView } from "@/app/(vm)/lib/disk.schema";
import { relayUnlock } from "@/app/(vm)/lib/disk-unlock.server";
import { runGetDiskStatus } from "@/app/(vm)/lib/disk.server";
import { hasPermission, type MemberRole } from "@/lib/permissions";

/**
 * The console's view of a box's encrypted disk, and the one action there is
 * (`docs/plans/disk-encryption.md` §6).
 *
 * Reading is open to any member: "is my agent's disk open" is status, not a secret. Unlocking needs
 * manage rights, because it is the one operation here that changes anything.
 */

const getDiskStatus = authedProcedure.input(diskStatusInput).handler(async ({ input, context }): Promise<DiskStatusView> => {
  const view = await runGetDiskStatus(context.session.organizationId, input.vmId);
  if (!view) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  return view;
});

const unlockDisk = authedProcedure.input(diskUnlockInput).handler(async ({ input, context }) => {
  // Same check as every other control that acts on a customer's box (vm.rpc.ts): the UI hides this from
  // a read-only member, and this is the same rule on the server so a hand-made call cannot get past it.
  if (!hasPermission((context.session.memberRole ?? "") as MemberRole, "manageAgents")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can unlock a disk" });
  }
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.vmId), eq(vm.organizationId, context.session.organizationId)),
    columns: { id: true, diskState: true },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  if (row.diskState === "unlocked") return { ok: true, alreadyOpen: true as const };

  const res = await relayUnlock(context.session.organizationId, row.id, input.sealed);
  if (!res.ok) throw new ORPCError("BAD_REQUEST", { message: res.error ?? "The box refused the unlock." });
  // Not written here on purpose: the box's next report is what moves `diskState`, so the console never
  // claims a box is open because we asked it to be.
  return { ok: true, alreadyOpen: false as const };
});

export const diskRouter = { getDiskStatus, unlockDisk };
