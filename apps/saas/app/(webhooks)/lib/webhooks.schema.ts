import { z } from "zod";

/**
 * Shapes shared between the console and the server for inbound webhooks
 * (docs/plans/webhooks.md). Kept out of the `.rpc.ts` file so client components can import them.
 */

/**
 * The port range a delivery may be forwarded to on an agent box (§3.4). Stated here so the
 * console's picker cannot offer anything else, but this is the *third* place it is enforced: the
 * firewall refuses a proposal outside it before a code is minted, and the vm-agent refuses the
 * delivery itself. Neither trusts this one, because this one is control-plane code.
 */
export const HOOK_PORT_MIN = 8700;
export const HOOK_PORT_MAX = 8799;

/** Mirrors the ingress's own ceilings (`rust/bins/mitm-agent/src/core/ingress.rs`). */
export const HOOK_MAX_BODY_BYTES = 1024 * 1024;
export const HOOK_DEFAULT_BODY_BYTES = 256 * 1024;
export const HOOK_MAX_PER_MINUTE = 180;
export const HOOK_DEFAULT_PER_MINUTE = 60;

/** `gog gmail watch serve` binds here; offered as the default when registering a Gmail push. */
export const GMAIL_WATCH_PORT = 8788;
export const GMAIL_WATCH_PATH = "/__cc/gmail-pubsub";
export const GOOGLE_OIDC_ISSUER = "https://accounts.google.com";

export const hmacCheckSchema = z.object({
  kind: z.literal("hmac"),
  header: z.string().trim().min(1).max(64).default("x-cc-signature"),
  algo: z.enum(["sha256", "sha1"]).default("sha256"),
  encoding: z.enum(["hex", "base64"]).default("hex"),
  prefix: z.string().max(16).optional(),
  /**
   * Optional replay protection. An HMAC over the body alone verifies the same captured bytes
   * forever, so a provider that ships a timestamp should have it bound into what is signed.
   */
  timestampHeader: z.string().trim().max(64).optional(),
  signedFormat: z.string().max(64).optional(),
  maxAgeS: z.number().int().positive().max(3600).optional(),
});

export const oidcCheckSchema = z.object({
  kind: z.literal("oidc"),
  issuer: z.string().url(),
  /** Required and exact. Left to be derived it would be one proxy hop from accepting anything. */
  audience: z.string().url(),
  subjectEmail: z.string().email().optional(),
});

export const webhookCheckSchema = z.discriminatedUnion("kind", [hmacCheckSchema, oidcCheckSchema]);
export type WebhookCheckInput = z.infer<typeof webhookCheckSchema>;

export const registerWebhookSchema = z.object({
  name: z.string().trim().min(1, "Give this webhook a name").max(120),
  targetVmId: z.string().min(1, "Pick the agent this delivers to"),
  targetPort: z
    .number()
    .int()
    .min(HOOK_PORT_MIN, `A delivery may only reach ports ${HOOK_PORT_MIN}–${HOOK_PORT_MAX}`)
    .max(HOOK_PORT_MAX, `A delivery may only reach ports ${HOOK_PORT_MIN}–${HOOK_PORT_MAX}`)
    .default(GMAIL_WATCH_PORT),
  targetPath: z.string().trim().startsWith("/", "A path starts with /").max(512).default("/"),
  /**
   * At least one. A registration with no checks is a public endpoint into the organization, which
   * §2.2 says does not get made; refused here as well as on the firewall so the console can say
   * why rather than showing a firewall refusal.
   */
  checks: z.array(webhookCheckSchema).min(1, "A webhook needs at least one way to check a delivery"),
  maxBodyBytes: z.number().int().positive().max(HOOK_MAX_BODY_BYTES).default(HOOK_DEFAULT_BODY_BYTES),
  perMinute: z.number().int().positive().max(HOOK_MAX_PER_MINUTE).default(HOOK_DEFAULT_PER_MINUTE),
  /**
   * Gmail push only: the Pub/Sub topic the firewall points the Gmail watch at
   * (docs/plans/email-rules.md §2.3). Same shape the firewall checks.
   */
  gmailTopic: z
    .string()
    .trim()
    .regex(/^projects\/[a-z0-9-]{4,30}\/topics\/[A-Za-z0-9._~%+-]{3,255}$/, "Use projects/<project>/topics/<topic>")
    .optional(),
});
export type RegisterWebhookInput = z.infer<typeof registerWebhookSchema>;

export const retargetWebhookSchema = z.object({
  id: z.string().min(1),
  targetVmId: z.string().min(1),
  targetPort: z.number().int().min(HOOK_PORT_MIN).max(HOOK_PORT_MAX),
  targetPath: z.string().trim().startsWith("/").max(512),
});

export const reverifyWebhookSchema = z.object({
  id: z.string().min(1),
  checks: z.array(webhookCheckSchema).min(1),
});

export const webhookIdSchema = z.object({ id: z.string().min(1) });
export const webhookChangeIdSchema = z.object({ changeId: z.string().min(1) });
export const setWebhookEnabledSchema = z.object({ id: z.string().min(1), enabled: z.boolean() });
export const confirmWebhookSchema = z.object({ changeId: z.string().min(1), code: z.string().trim().min(4).max(10) });

export type WebhookReadinessView = "ready" | "needs_setup" | "unknown";

export const webhookViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The public URL a provider posts to. Built from the firewall's hostname. */
  url: z.string().nullable(),
  targetVmId: z.string().nullable(),
  targetAgentName: z.string().nullable(),
  targetPort: z.number(),
  targetPath: z.string(),
  checks: z.array(z.enum(["hmac", "oidc"])),
  maxBodyBytes: z.number(),
  perMinute: z.number(),
  enabled: z.boolean(),
  readiness: z.enum(["ready", "needs_setup", "unknown"]),
  /** Counts off the Activity rows, so the card can say what is actually happening. */
  deliveredToday: z.number(),
  refusedToday: z.number(),
  lastDeliveryAt: z.string().nullable(),
  lastRefusalReason: z.string().nullable(),
  createdAt: z.string(),
});
export type WebhookView = z.infer<typeof webhookViewSchema>;

/**
 * Whether a registration is the Gmail push one, which is how the Google setup page finds it among
 * everything else an organization has registered. Matched on where it delivers rather than on its
 * name, which is the customer's to choose.
 */
export function isGmailPush(hook: Pick<WebhookView, "targetPort" | "targetPath" | "checks">): boolean {
  return hook.targetPort === GMAIL_WATCH_PORT && hook.targetPath === GMAIL_WATCH_PATH && hook.checks.includes("oidc");
}

export const webhookChangeViewSchema = z.object({
  id: z.string(),
  kind: z.enum(["register", "retarget", "reverify", "forget"]),
  summary: z.string(),
  status: z.enum(["queued", "code_sent", "applied", "failed", "expired", "cancelled"]),
  tofu: z.boolean(),
  sentVia: z.string().nullable(),
  attemptsLeft: z.number().nullable(),
  expiresAt: z.string().nullable(),
  error: z.string().nullable(),
  /**
   * Shown exactly once, on the change that created the webhook: the URL to give the provider and,
   * for an HMAC check, the secret. Neither is ever readable again from this side, because neither
   * is stored here.
   */
  revealUrl: z.string().nullable(),
  revealSecret: z.string().nullable(),
  createdAt: z.string(),
  /** The firewall never picked the command up. `useFirewallChange` shows this as "not confirmed". */
  stuck: z.boolean(),
});
export type WebhookChangeView = z.infer<typeof webhookChangeViewSchema>;

export const listWebhooksOutputSchema = z.object({
  hooks: z.array(webhookViewSchema),
  change: webhookChangeViewSchema.nullable(),
  /** Null when the organization has no firewall yet, which is what the empty state explains. */
  firewallHostname: z.string().nullable(),
  agents: z.array(z.object({ id: z.string(), name: z.string(), hostname: z.string() })),
});
export type ListWebhooksOutput = z.infer<typeof listWebhooksOutputSchema>;
