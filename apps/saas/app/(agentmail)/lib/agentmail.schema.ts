import { z } from "zod";
const vmId = z.string().min(1).max(100);
const username = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
const humanEmail = z.email().max(254);
export const agentmailSenders = z
  .array(humanEmail)
  .max(50)
  .transform((emails) => [...new Set(emails)]);
export function defaultAgentMailSenders(
  ownerEmail: string,
  signedInEmail?: string,
) {
  return agentmailSenders.parse([
    ownerEmail,
    ...(signedInEmail ? [signedInEmail] : []),
  ]);
}
const inboxId = z.string().regex(/^[a-zA-Z0-9._+-]+@agentmail\.to$/);
export const agentmailInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("signup"), vmId, username, humanEmail }),
  z.object({ action: z.literal("create"), vmId, username }),
  z.object({
    action: z.literal("claim"),
    otpCode: z.string().regex(/^\d{4,10}$/),
  }),
  z.object({ action: z.literal("check") }),
  z.object({ action: z.literal("read") }),
  z.object({
    action: z.literal("import"),
    apiKey: z.string().startsWith("am_").max(512),
    humanEmail,
  }),
  z.object({ action: z.literal("attach"), vmId, inboxId }),
  z.object({ action: z.literal("forget"), vmId }),
  z.object({ action: z.literal("push"), vmId }),
  z.object({
    action: z.literal("senders"),
    inboxId,
    allowedSenders: agentmailSenders,
  }),
  z.object({ action: z.literal("delete"), inboxId, confirmAddress: inboxId }),
]);
export type AgentMailInput = z.infer<typeof agentmailInput>;
/** The actions a person does in the console: the AgentMail API key, and the code AgentMail emails them. */
const CONSOLE_ACTIONS = ["claim", "import"] as const;
type ConsoleAction = (typeof CONSOLE_ACTIONS)[number];
type Branch = (typeof agentmailInput.options)[number];
const isConsoleBranch = (o: Branch) => (CONSOLE_ACTIONS as readonly string[]).includes(o.shape.action.value);
export const agentmailToolInput = z.discriminatedUnion(
  "action",
  agentmailInput.options.filter((o) => !isConsoleBranch(o)) as unknown as [Exclude<Branch, { shape: { action: z.ZodLiteral<ConsoleAction> } }>, ...Exclude<Branch, { shape: { action: z.ZodLiteral<ConsoleAction> } }>[]],
);
export const agentmailConsoleInput = z.discriminatedUnion(
  "action",
  agentmailInput.options.filter(isConsoleBranch) as unknown as [Extract<Branch, { shape: { action: z.ZodLiteral<ConsoleAction> } }>, ...Extract<Branch, { shape: { action: z.ZodLiteral<ConsoleAction> } }>[]],
);
export const agentmailSummary = z.object({
  orgId: z.string().nullable(),
  humanEmail: humanEmail.nullable(),
  authType: z.string().nullable(),
  status: z.enum([
    "disconnected",
    "signup_uncertain",
    "awaiting_claim",
    "active",
  ]),
  limits: z.record(z.string(), z.number()),
  inboxes: z.array(
    z.object({
      inboxId,
      vmId: vmId.nullable(),
      allowedSenders: agentmailSenders.optional(),
      status: z.enum([
        "unassigned",
        "awaiting_claim",
        "pending",
        "active",
        "needs_key",
        "setup_failed",
      ]),
    }),
  ),
});
export function agentmailSlug(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 55) || "my-agent"
  );
}
// The error texts and the card's status line are shared with the firewall's own panel.
export { MAIL_ERRORS, agentmailError, agentMailStatusLine } from "@controlclaw/console-ui/lib/agentmail-words";
