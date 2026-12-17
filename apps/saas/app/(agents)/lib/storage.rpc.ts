import { authedProcedure } from "@/lib/orpc";
import { growStorageSchema, storageVmSchema } from "./storage.schema";
import { runGetStorage, runGrowStorage } from "./storage.server";

/**
 * "Add storage" on an agent: the sizes, read from the agent, and one call that makes its own
 * storage larger. Both are scoped to the caller's organization and to agents (`storage.server.ts`).
 */
const get = authedProcedure.input(storageVmSchema).handler(({ input, context }) =>
  runGetStorage(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole ?? "" }, input.vmId),
);

const grow = authedProcedure.input(growStorageSchema).handler(({ input, context }) =>
  runGrowStorage(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole ?? "" }, input),
);

export const storageRouter = { get, grow };
