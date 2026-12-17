import { z } from "zod";
import { PUBLIC, catalogTool, consolePage, emptyInput, scrubCodes } from "@/lib/tools/catalog-tool";
import { phoneInput } from "./phone.schema";

/**
 * Phone calls through the organization's Twilio number (docs/features/phone-calls.md). Connecting
 * Twilio takes its auth token, so it is done in the console; the rest is here. A change that lets
 * more people call, or a new speech binding, needs the firewall's code (change_confirm, area "phone").
 */
type Branch = (typeof phoneInput.options)[number];
const notConnect = (o: Branch) => (o.shape.action as { value?: unknown }).value !== "connect";
export const phoneToolInput = z.discriminatedUnion(
  "action",
  phoneInput.options.filter(notConnect) as unknown as [Exclude<Branch, { shape: { action: z.ZodLiteral<"connect"> } }>, ...Exclude<Branch, { shape: { action: z.ZodLiteral<"connect"> } }>[]],
);

export const tools = [
  catalogTool({
    name: "phone_get",
    surfaces: PUBLIC,
    description: "The organization's Twilio phone: whether it is connected, its numbers, and which agent answers which number with whom it lets call, its voice and limits.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: true,
    call: (client, _input, options) => client.phone.get(undefined, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "phone_change",
    surfaces: PUBLIC,
    description:
      'Change the phone: assign a number to an agent, who may call it (callers), its voice, wake words or limits, unassign it, re-read the numbers (read), push the settings again (push), or disconnect Twilio. Letting more people call, a new speech binding or a raised limit needs the firewall\'s code: change_status with area "phone", then change_confirm. Connecting Twilio is done in the console (it takes the auth token).',
    input: phoneToolInput,
    permission: "manageIntegrations",
    readOnly: false,
    confirm: async (_client, input) =>
      input.action === "disconnect"
        ? { effect: "Disconnects Twilio: the agents stop answering calls, and connecting again means typing the auth token in the console." }
        : input.action === "unassign"
          ? { effect: "Takes the number away from its agent: calls to it are no longer answered." }
          : null,
    call: (client, input, options) => client.phone.change(input, options),
  }),
  catalogTool({
    name: "phone_page",
    surfaces: PUBLIC,
    description: "The phone's page in the console: connecting Twilio, and an agent's call history.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: true,
    call: async () => consolePage("/dashboard/integrations/phone", "Integrations → Phone (Twilio): connect it with the auth token, and read the calls."),
    select: (r) => r,
  }),
];
