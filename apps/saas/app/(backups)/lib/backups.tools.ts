import { PUBLIC, catalogTool, emptyInput, project, CONSOLE } from "@/lib/tools/catalog-tool";
import {
  backupNowSchema,
  restoreBackupSchema,
  setFirstRecoveryKeySchema,
  enableBackupsSchema,
} from "@/app/(backups)/lib/backups.schema";

export const tools = [
  catalogTool({
    name: "backups_list",
    surfaces: PUBLIC,
    description: "Backups list. Returns metadata only.",
    input: backupNowSchema.pick({ vmId: true }),
    permission: "viewBackups",
    readOnly: true,
    call: (client, input, options) => client.backups.forAgent(input, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt available enabled vm backups kind trigger plainBytes cipherBytes startedAt finishedAt expiresAt needsRecoveryKey pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "backups_create",
    surfaces: PUBLIC,
    description:
      "Backups create. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: backupNowSchema,
    permission: "manageBackups",
    readOnly: false,
    agent: { target: "vmId", self: "direct", peer: "request", what: "Take an encrypted backup of an agent now", title: (_i, t) => `Back up ${t} now` },
    call: (client, input, options) => client.backups.now(input, options),
  }),
  catalogTool({
    name: "backups_restore",
    surfaces: PUBLIC,
    description:
      "Restore an encrypted backup onto an agent. What the agent has now in that archive (its files, or its OpenClaw state) is replaced by the backup's copy. Call without confirm first, tell the person, then call with confirm: true. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    // Without `rewrapped` and `recoverySigningPublicKey`: both come from the recovery key the person
    // pastes in the console, and the signing key is remembered before any code is asked, so a tool
    // that took it could plant one. A restore that needs either is done in the console.
    input: restoreBackupSchema.omit({ rewrapped: true, recoverySigningPublicKey: true }),
    permission: "manageBackups",
    readOnly: false,
    confirm: async (_client, input) => ({
      effect: `Puts the backup's ${input.archiveKind} archive back on ${input.vmId ? "that agent" : "the agent it came from"}. Whatever changed there since the backup was made is lost.`,
    }),
    call: (client, input, options) => client.backups.restore(input, options),
  }),
  catalogTool({
    name: "backups_key_requirement",
    surfaces: PUBLIC,
    description: "Backups key requirement. Returns metadata only.",
    input: emptyInput,
    permission: "viewBackups",
    readOnly: true,
    call: (client, input, options) => client.backups.keyRequirement(undefined, options),
    select: (result) => project(result, "state fingerprint"),
  }),
  catalogTool({
    name: "backups_set_first_key",
    surfaces: CONSOLE,
    description:
      "Backups set first key. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: setFirstRecoveryKeySchema,
    permission: "manageBackups",
    readOnly: false,
    call: (client, input, options) => client.backups.setFirstKey(input, options),
  }),
  catalogTool({
    name: "backups_enable",
    surfaces: CONSOLE,
    description:
      "Backups enable. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: enableBackupsSchema,
    permission: "manageBackups",
    readOnly: false,
    call: (client, input, options) => client.backups.enable(input, options),
  }),

];
