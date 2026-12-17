import { maskTwilioAccountSids } from "@/lib/firewall/phone-activity";
import { z } from "zod";
import { parseSpeechPolicy, parseWakePolicy } from "@controlclaw/meetings";
import { PHONE_SETUP_ERRORS } from "@controlclaw/phone";
const phoneSpeech = z
  .object({
    provider: z.enum(["gateway", "openai", "codex"]),
    credentialId: z.string().min(1).max(100),
    model: z.string().min(1).max(100),
    maxMinutes: z.literal(5),
  })
  .strict()
  .refine((value) => {
    try {
      return !!parseSpeechPolicy(value);
    } catch {
      return false;
    }
  }, "Choose a supported speech provider and model");
/** Wake words (gpt-live plan, D4), shared with the Meetings settings. */
export const wakeSchema = z
  .object({ enabled: z.boolean(), words: z.array(z.string().max(64)).min(1).max(5) })
  .strict()
  .superRefine((value, ctx) => {
    try {
      parseWakePolicy(value);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
    }
  });
const e164 = z.string().regex(/^\+[1-9]\d{6,14}$/);
const sid = z.string().regex(/^AC[0-9a-f]{32}$/i);
export const phoneSummary = z.object({
  realtimeSupported: z.boolean().optional(),
  // Accept old firewalls during rollout, but expose only the masked display copy.
  accountSid: z
    .union([sid, z.string().regex(/^AC…[0-9a-f]{4}$/i)])
    .transform(maskTwilioAccountSids)
    .nullable(),
  accountType: z.enum(["Trial", "Full"]).nullable(),
  status: z.enum(["connected", "disconnected"]),
  numbers: z
    .array(
      z.object({
        sid: z.string().regex(/^PN[0-9a-f]{32}$/i),
        number: e164,
        voice: z.boolean(),
        blockedRouting: z.boolean(),
      }),
    )
    .max(1000),
  assignment: z
    .object({
      vmId: z.string().max(100),
      numberSid: z.string().regex(/^PN[0-9a-f]{32}$/i),
      number: e164,
      status: z.enum(["pending", "active", "setup_failed"]),
      setupError: z.enum(PHONE_SETUP_ERRORS).optional().catch(undefined),
      allowFrom: z.array(e164).max(50),
      allowAll: z.boolean(),
      speech: phoneSpeech.nullable().optional(),
      wake: wakeSchema.optional().catch(undefined),
      maxDurationSeconds: z.number().int().min(60).max(3600).optional(),
      maxConcurrentCalls: z.number().int().min(1).max(5).optional(),
    })
    .nullable(),
  cleanupPending: z.boolean(),
});
export type PhoneSummary = z.infer<typeof phoneSummary>;
export const emptyPhone: PhoneSummary = {
  accountSid: null,
  accountType: null,
  status: "disconnected",
  numbers: [],
  assignment: null,
  cleanupPending: false,
};
export const phoneInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("connect"),
    accountSid: sid,
    authToken: z.string().regex(/^[0-9a-f]{32}$/i),
  }),
  z.object({
    action: z.literal("assign"),
    numberSid: z.string().regex(/^PN[0-9a-f]{32}$/i),
    vmId: z.string().min(1).max(100),
    speech: phoneSpeech.nullable().optional(),
    wake: wakeSchema.optional(),
    maxDurationSeconds: z.number().int().min(60).max(3600).optional(),
    maxConcurrentCalls: z.number().int().min(1).max(5).optional(),
    allowFrom: z.array(e164).max(50),
    allowAll: z.boolean(),
  }),
  // Wake words alone: not access, so the firewall applies it without a code.
  z.object({ action: z.literal("wake"), wake: wakeSchema }),
  z.object({
    action: z.literal("callers"),
    allowFrom: z.array(e164).max(50),
    allowAll: z.boolean(),
  }),
  // Speech, wake words and limits of the assigned number in one save (T-phonevoice). The firewall
  // asks for a code only for a new speech binding or a raised limit.
  z.object({
    action: z.literal("voice"),
    speech: phoneSpeech.nullable(),
    wake: wakeSchema.optional(),
    maxDurationSeconds: z.number().int().min(60).max(3600),
    maxConcurrentCalls: z.number().int().min(1).max(5),
  }),
  z.object({
    action: z.literal("limits"),
    maxDurationSeconds: z.number().int().min(60).max(3600),
    maxConcurrentCalls: z.number().int().min(1).max(5),
  }),
  z.object({ action: z.enum(["read", "push", "unassign", "disconnect"]) }),
]);
/** The firewall command for a console action: changes go through `phone.propose`, which decides on a code. */
export function phoneCommand(action: z.infer<typeof phoneInput>["action"]): string {
  return `phone.${(["connect", "assign", "callers", "limits", "wake", "voice"] as const).some((a) => a === action) ? "propose" : action}`;
}
/**
 * Whether the assigned number's voice settings can change in place: the agent replaces wake names
 * on apply and the firewall takes the combined `voice` change. Otherwise the speech model still
 * needs Unassign and Assign.
 */
export function phoneVoiceEditSupported(
  features: readonly string[] | null | undefined,
  firewallAccess: { phoneVoiceEdit?: boolean } | null | undefined,
): boolean {
  return firewallAccess?.phoneVoiceEdit === true && !!features?.includes("phone_voice_edit");
}
export const phoneChangeId = z.object({ changeId: z.string().min(1).max(100) });
export const phoneConfirm = phoneChangeId.extend({
  code: z.string().regex(/^\d{6}$/),
});
export function phoneError(code: unknown): string {
  const messages: Record<string, string> = {
    routing_cleanup_failed:
      "Twilio routing cleanup didn’t finish. Keep the firewall running and retry disconnecting.",
    speech_unavailable:
      "The selected speech provider is unavailable. Check its credentials and credit, then retry.",
    invalid_credentials:
      "Twilio refused those credentials. Check the Account SID and Auth Token.",
    account_mismatch:
      "This organization already uses a different Twilio account.",
    account_already_assigned:
      "Unassign the current agent first. Phone supports one agent per Twilio account.",
    number_routing_conflict:
      "Detach the Voice Application or SIP trunk in Twilio before assigning this number.",
    routing_changed:
      "The number’s routing changed in Twilio. Unassign and start again.",
    needs_token: "Your firewall needs its Twilio token again.",
    agent_restarting:
      "Your agent is restarting or temporarily unavailable. Wait for it to reconnect, then retry. Your approved channel is still saved.",
    code_delivery_failed:
      "The confirmation code couldn’t be delivered. If your agent is restarting, wait for it to reconnect and retry. Otherwise check its approved channel.",
    channels_unavailable:
      "Your firewall can’t read its approved channels. Resolve that before connecting Phone.",
    rate_limited: "Twilio is limiting requests. Try again shortly.",
    request_uncertain: "Twilio didn’t answer. Refresh before retrying.",
    invalid_code: "That code is incorrect.",
    expired: "That code expired. Start the change again.",
  };
  return (
    messages[String(code)] ??
    "Phone setup didn’t finish. Check your agent and firewall, then retry."
  );
}

/**
 * Where Phone stands, in one line. The Integrations card and the top of the Phone page both show
 * it, so the two cannot disagree.
 */
export function phoneStatusLine(view: {
  summary: Pick<PhoneSummary, "accountSid" | "assignment">;
  needsToken: boolean;
  agents: { id: string; name: string }[];
}): { text: string; tone: "allow" | "ask" | "block" | "muted" } {
  if (view.needsToken) return { text: "Enter the Twilio token again", tone: "block" };
  if (!view.summary.accountSid) return { text: "Not set up", tone: "muted" };
  const a = view.summary.assignment;
  if (!a) return { text: "Connected, no number assigned", tone: "allow" };
  if (a.status === "setup_failed") return { text: `${a.number}: setup failed`, tone: "block" };
  if (a.status === "pending") return { text: `Setting up ${a.number}`, tone: "ask" };
  const agent = view.agents.find((v) => v.id === a.vmId)?.name;
  return { text: agent ? `${a.number} on ${agent}` : a.number, tone: "allow" };
}
