import { z } from "zod";
import { AUTO_JOIN_MAX_PER_DAY } from "@controlclaw/meetings";
import { MEETING_ORDERS_MAX } from "@controlclaw/meetings/archive";
import { wakeSchema } from "@/app/(phone)/lib/phone.schema";

/** The inputs of an agent's meetings settings: shared by the procedures and the tools. */
export const meetingsVmInput = z.object({ vmId: z.string().min(1).max(100) }).strict();
export const meetingsPolicyInput = z
  .object({
    enabled: z.boolean(),
    platforms: z.tuple([z.literal("google-meet")]),
    defaultMode: z.enum(["transcript", "bidi"]),
    invokers: z.literal("owner-browser"),
    speech: z.object({provider: z.enum(["gateway", "openai", "codex"]), credentialId: z.string().min(1).max(100), model: z.string().max(100), maxMinutes: z.number().int().min(5).max(60)}).strict().nullable(),
    wake: wakeSchema.optional(),
    autoJoin: z.object({ enabled: z.boolean(), mode: z.enum(["transcript", "bidi"]), email: z.boolean(), calendar: z.enum(["off", "invited", "all"]), maxPerDay: z.number().int().min(1).max(AUTO_JOIN_MAX_PER_DAY) }).strict().optional(),
    followUp: z.object({ enabled: z.boolean() }).strict().optional(),
    always: z.boolean().optional(),
    reminders: z.boolean().optional(),
    fullAgent: z.object({ enabled: z.boolean() }).strict().optional(),
    present: z.boolean().optional(),
    consultModel: z.string().max(200).optional(),
  })
  .strict();

/** New meeting instructions, with the version they replace: the firewall asks for a code before the agent writes them. */
export const meetingsInstructionsInput = z.object({ text: z.string().max(MEETING_ORDERS_MAX), version: z.string().min(1).max(200) }).strict();
/** A meetings code: what the firewall sends, digits only. */
export const meetingsCodeInput = z.string().trim().regex(/^\d{4,12}$/);
