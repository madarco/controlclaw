import { PUBLIC, catalogTool, emptyInput, project, CONSOLE } from "@/lib/tools/catalog-tool";
import {
  connectDriveInputSchema,
  addDriveFolderInputSchema,
  editDriveFolderInputSchema,
  driveFolderIdInputSchema,
  assignDriveFolderInputSchema,
} from "@/app/(drive)/lib/drive.schema";

export const tools = [
  catalogTool({
    name: "drive_status",
    surfaces: PUBLIC,
    description: "Drive status. Returns metadata only.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: true,
    call: (client, input, options) => client.drive.get(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt account accountLabel kind scope canWrite google connected driveScope folders folderId mode mounts agentName mounted active agents firewallReady firewallSupportsDrive pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "drive_connect",
    surfaces: CONSOLE,
    description:
      "Drive connect. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: connectDriveInputSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.drive.connect(input, options),
  }),
  catalogTool({
    name: "drive_add_folder",
    surfaces: PUBLIC,
    description:
      "Drive add folder. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: addDriveFolderInputSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.drive.addFolder(input, options),
  }),
  catalogTool({
    name: "drive_edit_folder",
    surfaces: PUBLIC,
    description:
      "Drive edit folder. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: editDriveFolderInputSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.drive.editFolder(input, options),
  }),
  catalogTool({
    name: "drive_remove_folder",
    surfaces: PUBLIC,
    description:
      "Drive remove folder. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: driveFolderIdInputSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.drive.removeFolder(input, options),
  }),
  catalogTool({
    name: "drive_assign",
    surfaces: PUBLIC,
    description:
      "Drive assign. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: assignDriveFolderInputSchema,
    permission: "manageIntegrations",
    readOnly: false,
    agent: { target: "vmId", self: "request", codeArea: "drive", what: "Attach one of the organization's Drive folders to an agent (attached: true) or detach it (attached: false); agent_settings lists the folder ids", title: (i, t) => (i.attached ? `Attach a Drive folder to ${t}` : `Detach a Drive folder from ${t}`) },
    call: (client, input, options) => client.drive.assign(input, options),
  }),
  catalogTool({
    name: "drive_forget",
    surfaces: PUBLIC,
    description:
      "Drive forget. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: false,
    confirm: async () => ({ effect: "Forgets the Drive connection and every folder set up with it. Agents lose those folders; setting Drive up again is done in the console." }),
    call: (client, input, options) => client.drive.forget(undefined, options),
  }),

];
