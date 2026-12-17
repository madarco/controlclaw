import { authedProcedure } from "@/lib/orpc";
import { runSetBrainCapture, runSetBrainModel } from "./brain-settings.server";
import { brainCaptureInput, brainModelInput, brainChangeInput, brainClientChangeInput, brainClientRemoveInput, brainClientRequestInput, brainCommandInput, brainConfirmInput, brainConnectInput, brainCreateInput, brainDeleteInput, brainDisconnectInput, brainOverviewInput, brainTrialChargeInput } from "./brain.schema";
import { runBrainOverview } from "./brain-stats.server";
import { runBrainCommand, runBrainTrialCharge, runCreateBrain, runDeleteBrain, runGetBrain, runHardRebootBrain, runOpenBrain, runOpenBrainPages } from "./brain.server";
import { runChangeBrainClient, runRemoveBrainClient, runRequestBrainClient } from "./brain-clients.server";
import { runCancelBrainChange, runConfirmBrainChange, runConnectAgent, runDisconnectAgent, runGetBrainChange } from "./brain-connections.server";

/** The Brain page's RPC (docs/plans/gbrain.md §11). Thin: the rules are in `brain.server.ts`. */

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({
  userId: session.userId,
  memberRole: session.memberRole ?? "",
});

const get = authedProcedure.handler(async ({ context }) =>
  runGetBrain(context.session.organizationId, context.session.memberRole ?? ""),
);

const create = authedProcedure.input(brainCreateInput).handler(async ({ input, context }) =>
  runCreateBrain(context.session.organizationId, actorOf(context.session), input),
);

/** During the free trial: what adding the brain charges today (the confirmation dialog). Null outside the trial. */
const trialCharge = authedProcedure.input(brainTrialChargeInput).handler(async ({ input, context }) =>
  runBrainTrialCharge(context.session.organizationId, actorOf(context.session), input),
);

const command = authedProcedure.input(brainCommandInput).handler(async ({ input, context }) =>
  runBrainCommand(context.session.organizationId, actorOf(context.session), input.action),
);

const remove = authedProcedure.input(brainDeleteInput).handler(async ({ input, context }) =>
  runDeleteBrain(context.session.organizationId, actorOf(context.session), input),
);

const connect = authedProcedure.input(brainConnectInput).handler(async ({ input, context }) =>
  runConnectAgent(context.session.organizationId, actorOf(context.session), input),
);

const disconnect = authedProcedure.input(brainDisconnectInput).handler(async ({ input, context }) =>
  runDisconnectAgent(context.session.organizationId, actorOf(context.session), input),
);

const change = authedProcedure.input(brainChangeInput).handler(async ({ input, context }) =>
  runGetBrainChange(context.session.organizationId, input.changeId),
);

const confirm = authedProcedure.input(brainConfirmInput).handler(async ({ input, context }) =>
  runConfirmBrainChange(context.session.organizationId, actorOf(context.session), input),
);

const cancel = authedProcedure.input(brainChangeInput).handler(async ({ input, context }) =>
  runCancelBrainChange(context.session.organizationId, actorOf(context.session), input),
);

const open = authedProcedure.handler(async ({ context }) => runOpenBrain(context.session.organizationId, { ...actorOf(context.session), email: context.user.email ?? null }));

/** The brain's own pages (Pages, Lately, Ask, Import, Export), served by the brain: a one-time link. */
const openPages = authedProcedure.handler(async ({ context }) =>
  runOpenBrainPages(context.session.organizationId, { ...actorOf(context.session), email: context.user.email ?? null }),
);

/** Reboot the brain's server at Hetzner (Hard reboot, beside Restart). */
const hardReboot = authedProcedure.handler(async ({ context }) => runHardRebootBrain(context.session.organizationId, actorOf(context.session)));

/** The Overview and Agents tabs: counts and type names only (docs/plans/brain-overview-charts.md). */
const overview = authedProcedure.input(brainOverviewInput).handler(async ({ input, context }) =>
  runBrainOverview(context.session.organizationId, { timeZone: input.timeZone }),
);

/** "Save what it learns automatically" for one agent, and the brain's model (T-217). No code. */
const setCapture = authedProcedure.input(brainCaptureInput).handler(async ({ input, context }) =>
  runSetBrainCapture(context.session.organizationId, actorOf(context.session), input),
);

const setModel = authedProcedure.input(brainModelInput).handler(async ({ input, context }) =>
  runSetBrainModel(context.session.organizationId, actorOf(context.session), input),
);

/** Outside AI apps (T-219): a person approves an app's sign-in on the Connect page; any member may ask. */
const clientRequest = authedProcedure.input(brainClientRequestInput).handler(async ({ input, context }) =>
  runRequestBrainClient(context.session.organizationId, { ...actorOf(context.session), name: context.user.name ?? null }, input),
);

const clientChange = authedProcedure.input(brainClientChangeInput).handler(async ({ input, context }) =>
  runChangeBrainClient(context.session.organizationId, actorOf(context.session), input),
);

const clientRemove = authedProcedure.input(brainClientRemoveInput).handler(async ({ input, context }) =>
  runRemoveBrainClient(context.session.organizationId, actorOf(context.session), input),
);

export const brainRouter = { get, overview, create, trialCharge, command, hardReboot, delete: remove, open, openPages, connect, disconnect, change, confirm, cancel, clientRequest, clientChange, clientRemove, setCapture, setModel };
