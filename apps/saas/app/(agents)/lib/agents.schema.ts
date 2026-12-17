import * as z from "zod";
import { ORG_TEMPLATE_ID, TEMPLATE_IDS } from "@/app/(templates)/lib/system-templates";
import { agentNoteSchema, timeZoneSchema } from "@/app/(templates)/lib/template-run.schema";
import { shownStartSkillsSchema } from "@/app/(skills)/lib/skill-installs.schema";

/**
 * Shared (client + server) schemas for the agents module. Kept free of server-only imports so client
 * components can use them with `zodResolver`.
 */

// The five templates the console offers, and the dev-only ones (refused in production by the
// handlers). Ids stored on older agents (`ops`, `research`) are still shown, but cannot be chosen.
export const agentTemplateEnum = z.enum(TEMPLATE_IDS);
export type AgentTemplate = z.infer<typeof agentTemplateEnum>;

export const agentChannelEnum = z.enum(["web", "telegram", "whatsapp", "slack", "email", "api"]);
export type AgentChannel = z.infer<typeof agentChannelEnum>;

/**
 * Size and location. The catalogue itself is `app/(vm)/lib/box-sizes.ts`; these enums exist so the
 * wire shape is validated and so a client component can use them without importing the catalogue's
 * `PlanSlug` dependency chain.
 */
export const boxSizeEnum = z.enum(["small", "standard", "large"]);
export const hetznerLocationEnum = z.enum(["nbg1", "fsn1", "hel1", "ash", "hil", "sin"]);
export const networkZoneEnum = z.enum(["eu-central", "us-east", "us-west", "ap-southeast"]);

/**
 * `name` is the human display name (stored on `vm_config.metadata.displayName`); `slug` becomes the
 * VM's Hetzner hostname (`vm.name`), so it is restricted to the hostname charset.
 */
/**
 * Firewall boxes are named `mitm-<8 chars>` and brains `brain-<8 chars>` (provisioning.ts); no agent
 * may take a hostname of either shape.
 */
export const RESERVED_SLUG_PREFIXES = ["mitm-", "brain-"] as const;

/** Pool names use a full 24-character cuid2, not every user name beginning with p-. */
export function isReservedAgentSlug(slug: string): boolean {
  return RESERVED_SLUG_PREFIXES.some((p) => slug.startsWith(p)) || /^p-[a-z][a-z0-9]{23}$/.test(slug);
}

export const createAgentSchema = z.object({
  name: z.string().trim().min(1, "Give your agent a name").max(63, "Name must be 63 characters or fewer"),
  slug: z
    .string()
    .trim()
    .min(1, "Pick a subdomain")
    .max(63, "Subdomain must be 63 characters or fewer")
    .regex(/^[a-z0-9][a-z0-9-]*$/, "Use lowercase letters, numbers and dashes; must start with a letter or number")
    /**
     * `mitm-` is the firewall boxes' own prefix and `brain-` the brains' (provisioning.ts). Both
     * carry a `cc-host` label (the proxy box routes to them: webhooks for a firewall, the
     * console's vm-agent route for a brain), so an agent claiming either shape would share a
     * route-map key with somebody else's box — and the loser of that ambiguity includes the ACME
     * relay on port 80. `vm_unique_agent_name` does not catch it: that index is partial to
     * `role = 'openclaw'`.
     */
    .refine((slug) => !isReservedAgentSlug(slug), {
      message: "Firewall, brain and generated pool subdomains are reserved.",
    }),
  // One of the system templates, or one of the organization's own (`org-…`), which the handler looks up.
  template: z.union([agentTemplateEnum, z.string().regex(ORG_TEMPLATE_ID)]),
  /** One line about the agent ("for Anna, sales"). The template's steps can use it. Optional. */
  note: agentNoteSchema.optional(),
  /** The browser's time zone (IANA name), for templates that schedule something. Optional; UTC without it. */
  timeZone: timeZoneSchema.optional(),
  // Required rather than `.default([])`: a zod default makes the schema's input and output types
  // diverge, which breaks `zodResolver`'s generics (see the same bug in (vm)/components/CreateVmForm).
  // Callers always send the array; an empty one is valid.
  channels: z.array(agentChannelEnum),
  /**
   * Start this agent from an existing backup (`docs/features/backups.md`). The restore happens once
   * the box is running, not here — there is no box yet — so this only records the choice.
   */
  restoreFromBackupId: z.string().min(1).optional(),
  /**
   * The skills for new agents the dialog showed, as version ids (docs/features/skills.md). Create
   * confirms exactly these: when the list is not this any more, nothing is created and the dialog
   * shows the list again. Left out: the agent starts with none of the organization's skills.
   */
  startSkills: shownStartSkillsSchema.optional(),
  /**
   * Machine size and where it runs. Both optional: the simple path sends neither and gets the
   * recommended size in the organisation's own region, which is what "Size and location" collapsed
   * means. The server re-checks the plan entitlement and the zone either way.
   */
  size: boxSizeEnum.optional(),
  location: hetznerLocationEnum.optional(),
  /**
   * A self-hosted console's Docker host to create the agent on (docs/plans/docker-provider.md),
   * instead of Hetzner. `location` does not apply then. Refused where the console does not create
   * agents in Docker (the cloud).
   */
  dockerHostId: z.string().min(1).max(64).optional(),
  /** On a Docker host: run the agent `--privileged`, for Docker inside it. Only a person turns it on. */
  dockerInside: z.boolean().optional(),
});
export type CreateAgentInput = z.infer<typeof createAgentSchema>;

/**
 * One size × location cell: the machine we will try first there, and whether Hetzner has hinted it is
 * short of them.
 *
 * `likelyShort` is a **hint, not a gate**. Hetzner's availability flag under-reports badly — it called
 * the whole cheap EU line empty while building every one of them — so the picker warns and still lets
 * the combination be chosen, and the create call is the authority. See `app/(vm)/lib/capacity.server.ts`.
 */
export const placementComboSchema = z.object({
  size: boxSizeEnum,
  location: hetznerLocationEnum,
  /** Null only when Hetzner never described this location; then there are no specs to show. */
  serverType: z.string().nullable(),
  vcpu: z.number(),
  ramGb: z.number(),
  diskGb: z.number(),
  likelyShort: z.boolean(),
});
export type PlacementCombo = z.infer<typeof placementComboSchema>;

/**
 * Everything the size/location picker needs, in one call: the catalogue filtered to what this
 * organisation's plan allows, live stock, and the zone it is already pinned to.
 */
export const placementOptionsSchema = z.object({
  sizes: z.array(
    z.object({
      id: boxSizeEnum,
      label: z.string(),
      ramGb: z.number(),
      hint: z.string(),
      /** The one we default to and mark as recommended. Exactly one is true. */
      recommended: z.boolean(),
      /** "Included" or "+$15/month" — what this size adds to the plan. */
      priceLabel: z.string(),
      /** Whole dollars per month this size adds. 0 = included. */
      addOnUsd: z.number(),
    }),
  ),
  locations: z.array(
    z.object({
      id: hetznerLocationEnum,
      city: z.string(),
      country: z.string(),
      zone: networkZoneEnum,
      /**
       * False when the org's firewall is in another zone — shown, disabled, with the reason. This is
       * the ONLY hard gate in the picker: it is a fact about the network, not a guess about stock.
       */
      allowed: z.boolean(),
      /**
       * Why a city in the org's zone cannot be picked now, when it is not the zone: a coupon offer
       * that covers other datacenters, until it ends ("Your free months cover EU datacenters. Other
       * datacenters can be picked from 9 Feb."). Absent or null: the zone's own sentence.
       */
      unavailableReason: z.string().nullable().optional(),
    }),
  ),
  combos: z.array(placementComboSchema),
  /** Set once the org has a box: every later agent is confined to this zone. */
  pinned: z
    .object({
      zone: networkZoneEnum,
      /** The box that fixed it, so the UI can name it. */
      byName: z.string(),
      byLocation: hetznerLocationEnum,
      byRole: z.enum(["mitm", "openclaw", "gbrain"]),
    })
    .nullable(),
  defaults: z.object({ size: boxSizeEnum, location: hetznerLocationEnum }),
  /** The Hetzner stock lookup failed; `available` is meaningless and the UI must not gate on it. */
  capacityUnknown: z.boolean(),
});
export type PlacementOptions = z.infer<typeof placementOptionsSchema>;

/**
 * `card_check` and `payment_due`: the free trial's card check holds the organization back (the card is
 * still being checked, or a refused trial's first invoice is unpaid; docs/features/billing.md).
 * `console_setup`: a self-hosted console is missing a setting every create needs
 * (`assertCreatePrerequisites`, docs/features/self-hosted.md); `holdMessage` names it.
 */
export const agentQuotaReasonEnum = z.enum(["ok", "quota_reached", "no_subscription", "card_check", "confirm_payment", "payment_due", "console_setup"]);
export type AgentQuotaReason = z.infer<typeof agentQuotaReasonEnum>;

export const agentQuotaSchema = z.object({
  /** Normalized plan slug, or null when the org has no resolvable subscription. */
  plan: z.string().nullable(),
  /** Human label for the footer copy ("Starter", "Team", "No plan yet"). */
  planLabel: z.string(),
  /** Agents that already count against the quota (role=openclaw, not deleting). */
  used: z.number(),
  /** Agents included in the plan; null means unlimited. */
  included: z.number().nullable(),
  /** included - used, floored at 0; null when unlimited. */
  remaining: z.number().nullable(),
  canCreate: z.boolean(),
  reason: agentQuotaReasonEnum,
  upgradeHref: z.string(),
  /** A system owner set this organization's agent allowance by hand (admin panel). */
  overridden: z.boolean(),
  /** With `card_check`, `payment_due` or `console_setup`: the sentence that says why and what to do. */
  holdMessage: z.string().nullable().optional(),
});
export type AgentQuota = z.infer<typeof agentQuotaSchema>;

/** Projection returned by `createAgent` — never the raw vm row (it holds private keys). */
export const createdAgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** `<name>.<suffix>`, with the suffix this agent was created under. */
  hostname: z.string(),
  displayName: z.string(),
  status: z.string(),
  createdAt: z.date(),
});
export type CreatedAgent = z.infer<typeof createdAgentSchema>;

