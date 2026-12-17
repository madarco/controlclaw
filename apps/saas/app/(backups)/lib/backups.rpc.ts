import { authedProcedure } from "@/lib/orpc";
import {
  backupChangeIdSchema,
  backupNowSchema,
  backupScheduleSchema,
  confirmBackupChangeSchema,
  downloadBackupSchema,
  enableBackupsSchema,
  restoreBackupSchema,
  restoreFirewallSchema,
  setFirstRecoveryKeySchema,
} from "./backups.schema";
import { recordSignupStep } from "@/lib/admin/server";
import {
  runBackupFirewallNow,
  runBackupNow,
  runCancelBackupChange,
  runConfirmRecoveryKey,
  runConfirmBackupChange,
  runDownloadUrl,
  runEnableBackups,
  runGetAgentBackups,
  runGetBackupChange,
  runGetBackupSettings,
  runGetRecoveryKeyRequirement,
  runListBackupChoices,
  runRestoreBackup,
  runRestoreFirewall,
  runSetFirstRecoveryKey,
  runSetSchedule,
} from "./backups.server";

/** `orpc.backups.*`. One organisation, one firewall, so nothing here takes a box id but the agent. */
const actorOf = (session: { userId: string; memberRole?: string | null }) => ({
  userId: session.userId,
  memberRole: session.memberRole ?? "",
});

const settings = authedProcedure.handler(({ context }) => runGetBackupSettings(context.session.organizationId, actorOf(context.session)));

const forAgent = authedProcedure.input(backupNowSchema.pick({ vmId: true })).handler(({ input, context }) =>
  runGetAgentBackups(context.session.organizationId, actorOf(context.session), input.vmId),
);

const choices = authedProcedure.handler(({ context }) => runListBackupChoices(context.session.organizationId, actorOf(context.session)));

const enable = authedProcedure.input(enableBackupsSchema).handler(({ input, context }) =>
  runEnableBackups(context.session.organizationId, actorOf(context.session), input.recoveryPublicKey, input.recoverySigningPublicKey),
);

/** Confirm the key already on record with a code, so the firewall moves the boxes' disk seals to it. */
const confirmKey = authedProcedure.handler(({ context }) => runConfirmRecoveryKey(context.session.organizationId, actorOf(context.session)));

/** What the org has to do about its recovery key before its next agent. Onboarding and the create-agent dialog read it. */
const keyRequirement = authedProcedure.handler(({ context }) =>
  runGetRecoveryKeyRequirement(context.session.organizationId, actorOf(context.session)),
);

/**
 * The org's first recovery key, before it has a firewall: the one change to the key that does not
 * go through the firewall, because there is none yet. Both public halves, never the secret.
 */
const setFirstKey = authedProcedure.input(setFirstRecoveryKeySchema).handler(async ({ input, context }) => {
  const result = await runSetFirstRecoveryKey(context.session.organizationId, actorOf(context.session), input);
  // The funnel's onboarding step (docs/features/signup-funnel.md). Never throws.
  await recordSignupStep("recovery_key_saved", { userId: context.session.userId, organizationId: context.session.organizationId });
  return result;
});

const setSchedule = authedProcedure.input(backupScheduleSchema).handler(({ input, context }) =>
  runSetSchedule(context.session.organizationId, actorOf(context.session), input),
);

const now = authedProcedure.input(backupNowSchema).handler(({ input, context }) =>
  runBackupNow(context.session.organizationId, actorOf(context.session), input.vmId, input.kinds),
);

const firewallNow = authedProcedure.handler(({ context }) => runBackupFirewallNow(context.session.organizationId, actorOf(context.session)));

const restore = authedProcedure.input(restoreBackupSchema).handler(({ input, context }) =>
  runRestoreBackup(context.session.organizationId, actorOf(context.session), input),
);

/**
 * Put the whole firewall back from one of its own backups. Owners only, and the typed word is
 * checked on the server too — the page's copy of it is a courtesy, not the gate.
 */
const restoreFirewall = authedProcedure.input(restoreFirewallSchema).handler(({ input, context }) =>
  runRestoreFirewall(context.session.organizationId, actorOf(context.session), input),
);

const getChange = authedProcedure.input(backupChangeIdSchema).handler(({ input, context }) =>
  runGetBackupChange(context.session.organizationId, actorOf(context.session), input.changeId),
);

const confirm = authedProcedure.input(confirmBackupChangeSchema).handler(({ input, context }) =>
  runConfirmBackupChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code),
);

const cancel = authedProcedure.input(backupChangeIdSchema).handler(({ input, context }) =>
  runCancelBackupChange(context.session.organizationId, actorOf(context.session), input.changeId),
);

const download = authedProcedure.input(downloadBackupSchema).handler(({ input, context }) =>
  runDownloadUrl(context.session.organizationId, actorOf(context.session), input.backupId, input.archiveKind),
);

export const backupsRouter = { settings, forAgent, choices, enable, confirmKey, keyRequirement, setFirstKey, setSchedule, now, firewallNow, restore, restoreFirewall, getChange, confirm, cancel, download };
