import { authedProcedure } from "@/lib/orpc";
import {
  addDriveFolderInputSchema,
  assignDriveFolderInputSchema,
  confirmDriveChangeInputSchema,
  connectDriveInputSchema,
  driveChangeIdInputSchema,
  driveFolderIdInputSchema,
  editDriveFolderInputSchema,
} from "./drive.schema";
import {
  runAddDriveFolder,
  runAssignDriveFolder,
  runCancelDriveChange,
  runConfirmDriveChange,
  runConnectDrive,
  runEditDriveFolder,
  runForgetDrive,
  runGetDrive,
  runGetDriveChange,
  runRefreshDriveMounts,
  runRemoveDriveFolder,
} from "./drive.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const get = authedProcedure.handler(async ({ context }) => runGetDrive(context.session.organizationId, context.session.memberRole ?? ""));

/** One change, polled by the hook that follows it from proposal to outcome. */
const getChange = authedProcedure
  .input(driveChangeIdInputSchema)
  .handler(async ({ input, context }) => runGetDriveChange(context.session.organizationId, input.changeId));

/**
 * Ask the boxes for their mount health and write it down. A read, so anyone who can see the page can
 * run it: it changes nothing about the folders, and a member looking at a stale row is worse than a
 * member causing one loopback call per agent.
 */
const refreshMounts = authedProcedure.handler(async ({ context }) => runRefreshDriveMounts(context.session.organizationId));

const connect = authedProcedure
  .input(connectDriveInputSchema)
  .handler(async ({ input, context }) => runConnectDrive(context.session.organizationId, actorOf(context.session), input));

const forget = authedProcedure.handler(async ({ context }) => runForgetDrive(context.session.organizationId, actorOf(context.session)));

const addFolder = authedProcedure
  .input(addDriveFolderInputSchema)
  .handler(async ({ input, context }) => runAddDriveFolder(context.session.organizationId, actorOf(context.session), input));

const editFolder = authedProcedure
  .input(editDriveFolderInputSchema)
  .handler(async ({ input, context }) => runEditDriveFolder(context.session.organizationId, actorOf(context.session), input));

const removeFolder = authedProcedure
  .input(driveFolderIdInputSchema)
  .handler(async ({ input, context }) => runRemoveDriveFolder(context.session.organizationId, actorOf(context.session), input.folderRowId));

const assign = authedProcedure
  .input(assignDriveFolderInputSchema)
  .handler(async ({ input, context }) => runAssignDriveFolder(context.session.organizationId, actorOf(context.session), input));

const confirmChange = authedProcedure
  .input(confirmDriveChangeInputSchema)
  .handler(async ({ input, context }) => runConfirmDriveChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code));

const cancelChange = authedProcedure
  .input(driveChangeIdInputSchema)
  .handler(async ({ input, context }) => runCancelDriveChange(context.session.organizationId, actorOf(context.session), input.changeId));

export const driveRouter = { get, getChange, refreshMounts, connect, forget, addFolder, editFolder, removeFolder, assign, confirmChange, cancelChange };
