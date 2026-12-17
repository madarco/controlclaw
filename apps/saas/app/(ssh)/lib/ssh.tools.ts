import { PUBLIC, catalogTool, scrubCodes } from "@/lib/tools/catalog-tool";
import { sshGrantIdSchema, sshVmSchema } from "./ssh.schema";

/**
 * Support access: letting a ControlClaw engineer onto a box (docs/features/shell-access.md).
 * Opening it stays in the console, where a person reads what it lets in; reading and closing are here.
 */
export const tools = [
  catalogTool({
    name: "support_access_get",
    surfaces: PUBLIC,
    description: "Whether ControlClaw support can reach an agent's box now: the open window, when it closes, and past windows. Never a key. Opening one is done in the console.",
    input: sshVmSchema,
    permission: "viewShellAccess",
    readOnly: true,
    call: (client, input, options) => client.ssh.get(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "support_access_close",
    surfaces: PUBLIC,
    description: "Close a support access window now: the engineer's key is removed from the box.",
    input: sshGrantIdSchema,
    permission: "manageShellAccess",
    readOnly: false,
    call: (client, input, options) => client.ssh.close(input, options),
    select: (r) => scrubCodes(r),
  }),
];
