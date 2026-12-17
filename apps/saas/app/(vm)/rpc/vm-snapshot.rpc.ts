import { ORPCError } from "@orpc/server";
import { publicProcedure } from "@/lib/orpc";
import { auth } from "@/lib/auth";
import { getSystemRoleOf } from "@/lib/system-role.server";
import type { SystemRole } from "@/lib/system-role";
import {
  createSnapshotSchema,
  deleteSnapshotSchema,
  listSnapshotsSchema,
  orphanSnapshotsSchema,
  restoreSnapshotSchema,
} from "../lib/snapshots.schema";
import {
  findOrphanSnapshots,
  listSnapshots,
  runCreateSnapshot,
  runDeleteSnapshot,
  runRestoreSnapshot,
} from "../lib/snapshots.server";

/**
 * The snapshot API, for the system admin panel only. Customers never see it.
 *
 * Not `authedProcedure`: that resolves a role from the caller's membership in their *active
 * organization*, and an operator acting on some customer's box is not a member of it. The system role
 * is the only thing that matters here, and it is read from the database on every call — a revoke has
 * to take effect on the next click, not when the five-minute session cookie cache runs out.
 *
 * `owner` may take, delete and restore. `admin` may only read.
 */
const sysadminProcedure = publicProcedure.use(async ({ context, next }) => {
  const session = await auth.api.getSession({ headers: context.headers });
  if (!session?.user) throw new ORPCError("UNAUTHORIZED");
  const role = await getSystemRoleOf(session.user.id);
  // Same posture as the /admin pages: no system role means the panel does not exist.
  if (!role) throw new ORPCError("NOT_FOUND", { message: "Not found" });
  return next({ context: { actor: { userId: session.user.id, role: role satisfies SystemRole } } });
});

const list = sysadminProcedure
  .input(listSnapshotsSchema)
  .handler(({ input, context }) => listSnapshots(context.actor.role, input));

const create = sysadminProcedure
  .input(createSnapshotSchema)
  .handler(({ input, context }) => runCreateSnapshot(context.actor, input));

const remove = sysadminProcedure
  .input(deleteSnapshotSchema)
  .handler(({ input, context }) => runDeleteSnapshot(context.actor, input));

const restore = sysadminProcedure
  .input(restoreSnapshotSchema)
  .handler(({ input, context }) => runRestoreSnapshot(context.actor, input));

/** Owner-only because it calls the provider, not because it changes anything. */
const orphans = sysadminProcedure
  .input(orphanSnapshotsSchema)
  .handler(({ input, context }) => findOrphanSnapshots(context.actor, input));

export const vmSnapshotRouter = { list, create, remove, restore, orphans };
