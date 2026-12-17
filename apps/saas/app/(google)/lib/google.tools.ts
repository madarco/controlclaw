import { PUBLIC, catalogTool, emptyInput, project, CONSOLE } from "@/lib/tools/catalog-tool";
import {
  connectGoogleInputSchema,
  grantGoogleInputSchema,
  setGoogleServicesInputSchema,
} from "@/app/(google)/lib/google.schema";

export const tools = [
  catalogTool({
    name: "google_status",
    surfaces: PUBLIC,
    description: "Google status. Returns metadata only.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: true,
    call: (client, input, options) => client.google.get(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt account accountLabel services scopes gmailScope driveScope audience agents granted firewallReady firewallSupportsGoogle pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "google_connect",
    surfaces: CONSOLE,
    description:
      "Google connect. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: connectGoogleInputSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.google.connect(input, options),
  }),
  catalogTool({
    name: "google_grant",
    surfaces: PUBLIC,
    description:
      "Google grant. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: grantGoogleInputSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.google.grant(input, options),
  }),
  catalogTool({
    name: "google_set_services",
    surfaces: PUBLIC,
    description:
      "Google set services. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: setGoogleServicesInputSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.google.setServices(input, options),
  }),
  catalogTool({
    name: "google_forget",
    surfaces: PUBLIC,
    description:
      "Google forget. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: false,
    confirm: async () => ({ effect: "Forgets the Google account. Agents lose Gmail, Calendar, Drive and the rest at once, and signing in again is done in the console." }),
    call: (client, input, options) => client.google.forget(undefined, options),
  }),

];
