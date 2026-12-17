import { PUBLIC, catalogTool, emptyInput, project } from "@/lib/tools/catalog-tool";
import {
  listPermissionRequestsInputSchema,
  resolvePermissionRequestInputSchema,
  approveAlwaysInputSchema,
} from "@/app/(requests)/lib/requests.schema";

export const tools = [
  catalogTool({
    name: "requests_list",
    surfaces: PUBLIC,
    description: "Requests list. Returns metadata only.",
    input: listPermissionRequestsInputSchema,
    permission: "viewRequests",
    readOnly: true,
    call: (client, input, options) =>
      client.requests.listPermissionRequests(input, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt kind title rule expiresAt resolvedAt",
      ),
  }),
  catalogTool({
    name: "requests_pending_summary",
    surfaces: PUBLIC,
    description: "How many permission requests are waiting, and the newest few: kind, title, agent and when. What the console's bell shows.",
    input: emptyInput,
    permission: "viewRequests",
    readOnly: true,
    call: (client, _input, options) => client.requests.pendingSummary(undefined, options),
    select: (result) => project(result, "count items id kind title vmId vmName status createdAt expiresAt"),
  }),
  catalogTool({
    name: "requests_resolve",
    surfaces: PUBLIC,
    description:
      "Approve or deny a waiting permission request. A request in which an agent asks for new agents, for a template to be applied, or for a skill or shared notes to be installed or removed, can be denied here but not approved: a person approves it on Permission requests in the console.",
    input: resolvePermissionRequestInputSchema,
    permission: "resolvePermissionRequest",
    readOnly: false,
    call: (client, input, options) =>
      client.requests.resolvePermissionRequest(input, options),
  }),
  catalogTool({
    name: "requests_approve_always",
    surfaces: PUBLIC,
    description:
      "Approve a permission request and add a standing rule on the Security rules page, so the same request from the same agent is approved from now on without asking. Call without confirm first, tell the person, then call with confirm: true. Where the firewall keeps the Auto approve rules, the rule needs the code the firewall sends the person: the result then has status \"awaiting_code\" and a changeId; ask them for the code, call change_confirm with area \"auto\", then approve the request with requests_resolve.",
    input: approveAlwaysInputSchema,
    permission: "resolvePermissionRequest",
    readOnly: false,
    confirm: async () => ({
      effect: "Approves this request and adds an allow rule for it: every later request with the same title from the same agent is approved without asking anyone. The rule stays until someone removes it under Security rules.",
    }),
    call: async (client, input, options) => {
      try {
        return await client.requests.approveAlways(input, options);
      } catch (e) {
        // A firewall that keeps the rules: the rule goes to it first, and waits for its code.
        if (!(e instanceof Error) || !/needs its code/.test(e.message)) throw e;
      }
      const { changeId } = await client.requests.alwaysAllowRule(input, options);
      for (let i = 0; i < 25; i++) {
        const s = await client.autoApprove.status({ changeId }, options);
        if (s.status === "applied") return client.requests.resolvePermissionRequest({ id: input.id, decision: "approved" }, options);
        if (s.status === "awaiting_code") return { changeId, status: "awaiting_code", sentVia: s.sentVia };
        if (s.ok === false || ["failed", "expired", "cancelled"].includes(s.status)) throw new Error(s.message ?? "The firewall did not add the rule.");
        await new Promise((r) => setTimeout(r, 1000));
      }
      return { changeId, status: "queued" };
    },
  }),

];
