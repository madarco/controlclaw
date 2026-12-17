import { z } from "zod";
import { PUBLIC, catalogTool } from "@/lib/tools/catalog-tool";
import { problemSettingsUpdateSchema, problemsListSchema } from "./problems.schema";

/** The problems list and its daily email (docs/features/problems.md): metadata only, as the console shows it. */
export const tools = [
  catalogTool({
    name: "problems_list",
    surfaces: PUBLIC,
    description:
      "What is wrong with the organization's agents now, worst first: a refused model key, no credit, a channel or sign-in that stopped working, the firewall down, a full disk, a scheduled job failing. Each has the agent (or none, for the organization), a plain sentence, when it started, and a console path to fix it. Pass vmId for one agent's problems and the organization's own.",
    input: problemsListSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.problems.list(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "problems_email_settings",
    surfaces: PUBLIC,
    description: "Whether owners and admins are emailed about new problems (at most once a day), and when the last email went out.",
    input: z.object({}),
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.problems.settings(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "problems_email_settings_update",
    surfaces: PUBLIC,
    description: "Turn the daily problems email to owners and admins on or off. Owners and admins.",
    input: problemSettingsUpdateSchema,
    permission: "manageAgents",
    call: (client, input, options) => client.problems.updateSettings(input, options),
    select: (r) => r,
  }),
];
