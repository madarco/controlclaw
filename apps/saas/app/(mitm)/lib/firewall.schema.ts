import { templateChecksBeatSchema } from "@/app/(templates)/lib/template-check.schema";
import { phoneSummary } from "@/app/(phone)/lib/phone.schema";
import { agentmailSummary } from "@/app/(agentmail)/lib/agentmail.schema";
import { z } from "zod";
import type { FirewallUsage } from "@/app/(metering)/lib/metering.schema";
import { boxSoftwareSchema } from "@/app/(vm)/lib/software.schema";
import type {
  FirewallAdoptedView,
  FirewallBoxView as SharedFirewallBoxView,
  FirewallPendingCommandView,
  FirewallProvisionView,
  FirewallServerProbe,
  FirewallView as SharedFirewallView,
  ServerRecovery,
} from "@controlclaw/console-ui/lib/firewall-view";
import { firewallStateSchema, type FirewallState } from "./firewall-state.schema";

export { firewallStateSchema };
export type { FirewallState };
export type { FirewallAdoptedView, FirewallPendingCommandView, FirewallProvisionView, FirewallServerProbe, ServerRecovery };

/** What the console can ask the proxy service to do. */
export const firewallActionSchema = z.enum(["start", "stop", "restart"]);
export type FirewallAction = z.infer<typeof firewallActionSchema>;
/** The service commands; everything else in the queue is a channel (`channels.*`) or model (`llm.*`) command. */
export const SERVICE_ACTIONS = firewallActionSchema.options;

/** What the mitm box reports about `controlclaw-mitmproxy` on each heartbeat. */
export const proxyServiceStatusSchema = z.enum(["active", "inactive", "failed"]);
export type ProxyServiceStatus = z.infer<typeof proxyServiceStatusSchema>;

/** How long a Hetzner probe result is reused before asking again (per box). */
export const FIREWALL_PROBE_TTL_MS = 30_000;

export const firewallCommandInputSchema = z.object({
  action: firewallActionSchema,
});

/** A box is "reachable" when it has heartbeated within this window (6 missed 5s beats). */
export const FIREWALL_REACHABLE_MS = 30_000;
/** A command the box has not finished within this window is considered lost; a new one may replace it. */
export const FIREWALL_COMMAND_STALE_MS = 2 * 60_000;

/** How long a provisioning box may go without a progress report before it counts as stalled. */
export const FIREWALL_PROVISION_STALL_MS = 10 * 60_000;

/** The box as the console sees it: the shared view's, plus its public address and the box's decrypt errors. */
export type FirewallBoxView = Omit<SharedFirewallBoxView, "unreadableStores"> & {
  ipv4: string | null;
  unreadableStores: UnreadableStore[];
};

/** The firewall as the console sees it: the shared view's, plus this month's usage. */
export type FirewallView = Omit<SharedFirewallView, "box"> & {
  box: FirewallBoxView | null;
  usage: FirewallUsage;
};

// ---- Box side (POST /api/vm-agent/firewall) ----

/**
 * How a command went. `status` is the proxy service state for service commands and a
 * channel outcome (`applied`, `awaiting_code`, ...) for channel commands; `data` carries the
 * channel details (where the code went, attempts left, the box status).
 */
export const firewallCommandResultSchema = z.object({
  command_id: z.string().max(64),
  ok: z.boolean(),
  status: z.string().max(64),
  message: z.string().max(2048).default(""),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type FirewallCommandResultInput = z.infer<typeof firewallCommandResultSchema>;

/** How far a firewall self-update has got, as the box reports it on each beat. */
export const firewallUpdateProgressSchema = z.object({
  reboot: z.boolean().optional(),
  phase: z.enum(["idle", "resolving", "installing", "running", "done", "failed"]),
  detail: z.string().max(500).nullable().default(null),
  ref: z.string().max(64).nullable().default(null),
  at: z.string().max(40).nullable().default(null),
});

/**
 * The firewall's backup keys, as it reports them (`docs/features/backups.md`). All public halves:
 * the private one never leaves that box, which is the whole design. The fingerprints are what let an
 * owner check they are wrapping a data key to their own firewall.
 */
export const firewallBackupStateSchema = z.object({
  publicKey: z.string().max(64),
  fingerprint: z.string().max(64),
  recovery: z
    .object({
      fingerprint: z.string().max(64),
      tofu: z.boolean(),
      setAt: z.string().max(40),
      /**
       * `recoveryKeyFingerprint` over BOTH halves of the recovery key this box was given — the
       * string it prints on its serial console and the one `npx @controlclaw/recover` prints. Null
       * on a key set before the offline path existed, which is how the console knows to say that
       * the CLI cannot talk to this firewall yet.
       */
      control: z.string().max(64).nullable().default(null),
    })
    .nullable()
    .default(null),
  /**
   * The `/recovery/*` routes: whether this box is serving them, and the self-signed certificate it
   * serves them with, so the console can hand the owner a command with `--fingerprint` already in
   * it. Absent on an agent build older than the feature.
   */
  recoveryRoutes: z
    .object({ enabled: z.boolean(), port: z.number().int().min(1).max(65535), certFingerprint: z.string().max(200).nullable().default(null) })
    .nullable()
    .default(null),
});

/**
 * What this firewall actually HOLDS: connection and credential ids, with nothing secret in them.
 * Used in exactly one place — reconciling the console's rows after a firewall has been put back
 * from its own backup, where the box's word is the only truth about which tokens and keys survived
 * the swap. Everything else reads the console's own tables, and should keep doing so.
 *
 * **Each section is optional, and absent is not empty.** Absent means the box could not vouch for
 * the whole of that list — its store would not load, or the list is over the cap and truncating it
 * would read as a deletion — and the reconcile must leave those rows alone. Empty means "I hold
 * none of these", which the reconcile acts on. `firewallInventory()` on the box is the other half
 * of this rule; the caps here and there are the same number on purpose.
 */
export const firewallInventorySchema = z.object({
  channels: z.array(z.object({ id: z.string().max(64), type: z.string().max(32), assignedVmId: z.string().max(64).nullable().default(null) })).max(50).optional(),
  credentials: z
    // `failed`: the firewall holds it but it needs a new sign-in or key (rust `channels/mod.rs`).
    .array(z.object({ id: z.string().max(64), provider: z.string().max(32), failed: z.boolean().optional() }))
    .max(50)
    .optional(),
  /**
   * Which inbound webhook registrations this firewall can actually serve
   * (docs/plans/webhooks.md §5.2b). `ready: false` is a rebuilt box that no longer holds the
   * secret: its deliveries answer 503 and the console must stop showing the webhook as healthy.
   */
  webhooks: z.array(z.object({ id: z.string().max(64), ready: z.boolean() })).max(100).optional(),
});
export type FirewallInventory = z.infer<typeof firewallInventorySchema>;

/** What the firewall says about its residential exit (apps/saas/docs/features/residential-exit.md). */
export const residentialBeatSchema = z.object({
  configured: z.boolean(),
  provider: z.string().max(40).nullish(),
  sticky: z.boolean().optional(),
  hint: z.string().max(128).nullish(),
  cap_bytes: z.number().int().nonnegative().nullish(),
  last_check: z
    .object({
      at: z.number().int(),
      ok: z.boolean(),
      exit_ip: z.string().max(45).nullable(),
      error: z.string().max(200).nullable(),
    })
    .nullish(),
  usage: z.object({ month: z.string().max(7), bytes_in: z.number().int().nonnegative(), bytes_out: z.number().int().nonnegative() }).optional(),
});

/**
 * A store this firewall could not decrypt (T-53).
 *
 * The stores are sealed under the box key; one that will not open now starts EMPTY instead of
 * taking its feature down, so from the control plane's side "holds nothing" and "could not read
 * it" look identical — and the difference is a firewall that needs rebuilding versus one nobody has
 * set up yet. This is what tells them apart, and it is the only thing that does.
 *
 * The `error` is the box's own decrypt message, not anything out of the store.
 */
export const unreadableStoreSchema = z.object({
  store: z.string().max(40),
  error: z.string().max(200),
  at: z.string().max(40),
});
export type UnreadableStore = z.infer<typeof unreadableStoreSchema>;

/**
 * Who this firewall will send a confirmation code to, and who its agents say OpenClaw will talk to
 * but nobody has confirmed (T-83). Mirrored into `vm.codeRecipients` on every beat.
 *
 * `approved: []` is meaningful and is always sent: an organization that cannot confirm anything is
 * exactly what the Firewall page has to be able to show. `allowed` is absent until the firewall has
 * managed to read an agent box, which is NOT the same as there being nobody to add — so the two
 * cases must stay distinguishable here, in the column and in the view.
 *
 * The caps match `AGENT_ALLOWED_CAP` on the firewall. A list at the cap is truncated rather than
 * dropped, unlike `inventory`: nothing is reconciled from this, so a short suggestion list costs a
 * scroll and not a deletion.
 */
export const codeTapSchema = z.object({
  changeId: z.string().max(64),
  number: z.string().regex(/^\d{2}$/),
  state: z.enum(["open", "approved", "refused", "cancelled"]),
  expiresAt: z.string().max(40),
  code: z.string().regex(/^\d{6}$/).optional(),
});

const codeRecipientSchema = z.object({
  connectionId: z.string().max(64),
  type: z.string().max(32),
  connectionLabel: z.string().max(120).nullable().default(null),
  senderId: z.string().max(128),
  senderLabel: z.string().max(120).nullable().default(null),
  at: z.string().max(40).nullable().default(null),
  vmId: z.string().max(64).nullable().default(null),
  agentName: z.string().max(120).nullable().default(null),
});

export const firewallCodeRecipientsSchema = z.object({
  // The recipients get a larger cap than the suggestions, and both match the firewall's own
  // (`APPROVED_CAP` / `AGENT_ALLOWED_CAP`). Truncating this list would hide people the console is
  // the only way to remove, which is worse than a long card.
  approved: z.array(codeRecipientSchema).max(200),
  allowed: z.array(codeRecipientSchema).max(50).optional(),
  allowedError: z.object({ busy: z.boolean(), message: z.string().max(300) }).optional(),
  // Codes out with Telegram buttons (docs/plans/channel-approval-buttons.md): the number the code
  // dialog shows, and the change's code once the right number was tapped. `.catch` so a malformed
  // list costs the buttons, not the recipients card.
  taps: z.array(codeTapSchema).max(50).optional().catch(undefined),
});
export type FirewallCodeRecipients = z.infer<typeof firewallCodeRecipientsSchema>;

/**
 * The emergency stop as the firewall has it (T-92). Capped like every other list on the beat: a
 * longer one is dropped rather than truncated, because a truncated list would read as "these
 * agents are not stopped" and send a redundant stop for the rest.
 */
export const killBeatSchema = z.object({
  org: z.object({ at: z.string().max(40) }).nullable().optional(),
  agents: z
    .array(z.object({ vmId: z.string().max(64), name: z.string().max(200), source: z.enum(["org", "agent"]), at: z.string().max(40) }))
    .max(50)
    .optional(),
});
export type KillBeat = z.infer<typeof killBeatSchema>;

/**
 * The firewall's `access` section (browser-enrollment.md): the browsers it signs in, and the mode
 * it is in. Capped at the 200 the firewall sends; a longer list is dropped rather than truncated,
 * because a truncated one would read as "these browsers were removed".
 */
export const accessBeatSchema = z.object({
  origin: z.string().max(300).nullable(),
  freeWindow: z.boolean(),
  pending: z.object({ vmId: z.string().max(64), expiresAt: z.string().max(40) }).nullable(),
  devices: z
    .array(
      z.object({
        deviceId: z.string().max(64),
        userId: z.string().max(64),
        email: z.string().max(200).nullable(),
        label: z.string().max(100),
        // "migration" comes from a firewall still on PR 5; it means enrolled without a code, as "tofu" does.
        via: z.preprocess((v) => (v === "migration" ? "tofu" : v), z.enum(["code", "tofu"])),
        createdAt: z.string().max(40),
        lastUsedAt: z.string().max(40),
        listed: z.boolean(),
      }),
    )
    .max(200),
  deviceCount: z.number().int().nonnegative(),
});
export type AccessBeat = z.infer<typeof accessBeatSchema>;

/**
 * Team chat as the firewall runs it (docs/features/team-chat.md). Metadata only: no message text,
 * no member list, no tokens. Unknown keys are stripped, so nothing the schema does not name is
 * stored. A list over 200 agents fails the section, which the beat then drops.
 */
export const teamChatBeatSchema = z.object({
  enabled: z.boolean(),
  state: z.enum(["off", "starting", "running", "stopping", "failed"]),
  message: z.string().max(300).nullable(),
  pending: z.object({ changeId: z.string().max(64), expiresAt: z.string().max(40) }).nullable(),
  agents: z
    .array(
      z.object({
        vmId: z.string().max(64),
        status: z.enum(["connecting", "connected", "failed", "removing"]),
        error: z.string().max(300).nullable(),
        at: z.string().max(40),
      }),
    )
    .max(200),
  /** The firewall ships `teamchat_stats` records (team-chat-overview-charts.md). */
  stats: z.boolean().optional(),
});
export type TeamChatBeat = z.infer<typeof teamChatBeatSchema>;

// When the firewall last reached each agent (mitm-agent health.ts; docs/plans/health-check.md).
export const agentsReachBeatSchema = z
  .array(
    z.object({
      vm_id: z.string().max(64),
      ok: z.boolean(),
      at: z.number().int().nonnegative(),
      last_ok_at: z.number().int().nonnegative().nullable(),
      // When the current run of failures began; absent from a firewall before it was added.
      down_since: z.number().int().nonnegative().nullable().optional(),
      error: z.enum(["timeout", "refused", "dns", "tls", "service_down", "error"]).nullable(),
      ms: z.number().nonnegative(),
    }),
  )
  .max(100);

/**
 * `disk_reseal`: the firewall moving every box's sealed disk passphrase to its recovery key
 * (rust/bins/mitm-agent/src/core/disk_reseal.rs). Names of keys and states of boxes. Shown, never acted
 * on: which key a box is sealed to is read off the box's own blob.
 */
const diskResealStateSchema = z.enum(["done", "off", "locked", "update", "failed", "none"]);
export const diskResealBeatSchema = z.object({
  confirmed: z.boolean(),
  target: z.string().regex(/^sha256:[0-9a-f]{16}$/).nullable().default(null),
  fingerprint: z.string().max(64).nullable().default(null),
  self: z.object({ state: diskResealStateSchema, message: z.string().max(300).optional(), moved: z.boolean().optional() }).nullable().default(null),
  agents: z
    .array(
      z.object({
        vmId: z.string().max(64),
        state: diskResealStateSchema,
        message: z.string().max(300).optional(),
        moved: z.boolean().optional(),
        /** The firewall stopped waiting for this agent; it is not sealed. */
        dropped: z.enum(["deleted", "silent", "refused"]).optional(),
        at: z.number(),
      }),
    )
    .max(500)
    .default([]),
});

/**
 * `agents_paired`: every agent in an adopted firewall's `local.db`, on every beat; empty when none
 * (from 0.15.2: before, an empty list was left out). A row the list leaves out is unpaired
 * (`markUnpairedAgents`); a beat without the list (the store could not be read) says nothing.
 */
export const adoptedPairedSchema = z
  .array(
    z.object({
      vm_id: z.string().min(1).max(64),
      public_key: z.string().max(2000),
      agent_addr: z.string().max(64).nullish(),
      private_ip: z.string().max(64).nullish(),
      mode: z.enum(["docker", "host", "remote", "proxy"]).nullish(),
      wg_public_key: z.string().max(64).nullish(),
      paired_at: z.number().nullish(),
      // The name it paired with (the code's, else the machine's own `--name`).
      name: z.string().max(64).nullish(),
      // `console`: paired with a code the console asked for, under its row id. `firewall`: paired
      // with a code made on the firewall itself (`up --all --console`, or before it joined), under
      // pairing's own `agent_<hex>` id. Absent from a firewall older than the field: `console`.
      origin: z.enum(["console", "firewall"]).nullish(),
    }),
  )
  .max(200);

/** `adopted`: how an adopted firewall runs, every beat. */
export const adoptedBeatSchema = z.object({
  version: z.string().max(64).nullish(),
  install: z.enum(["docker", "host"]).nullish(),
  updater: z.boolean().nullish(),
});

/** `import`: a standalone firewall's rules, sent until a beat is answered after `adopt`. */
export const adoptedImportSchema = z.object({
  rules: z
    .array(
      z
        .object({
          name: z.string().min(1).max(200),
          match_domain: z.string().min(1).max(253),
          match_path: z.string().max(2000).nullish(),
          match_method: z.string().max(16).nullish(),
          match_port: z.number().int().min(1).max(65535).nullish(),
          effect: z.enum(["allow", "block", "require_permission", "tunnel"]),
          priority: z.number().int().nullish(),
          ai_review: z.boolean().nullish(),
          ai_policy: z.string().max(4000).nullish(),
        })
        // Unknown fields are dropped: only these are imported (`importRuleFields`).
        .strip(),
    )
    .max(1000),
  ai: z.unknown().nullish(),
});

export const firewallHeartbeatSchema = z.object({
  auto_update: z.object({ confirmedAt: z.string().datetime().nullable() }).optional(),
  proxy: proxyServiceStatusSchema,
  // What this box is running (app/(vm)/lib/software.schema.ts). Sent on every beat; written only
  // when it changed. Absent from an agent build older than the feature.
  //
  // `.catch` because this is the firewall's ONLY control channel and the rest of the beat matters
  // far more than a version string: the route 400s on any validation failure, so without it a box
  // that sent a malformed `software` would stop updating `lastSeenAt` and stop being handed
  // commands — the console would read "not reporting" and the Start/Stop buttons would go dead
  // over a cosmetic field. A bad value is dropped and the box shows its last known version, which
  // is what `/ready` already does (`parseBoxSoftware` returns null). The 64-char cap is enforced
  // on the box too, but independently, and this package is headed for a rewrite in Rust.
  software: boxSoftwareSchema.optional().catch(undefined),
  agent_version: z.string().max(64).optional(),
  uptime_s: z.number().int().nonnegative().optional(),
  // Older agents send one `result`; current ones send `results`.
  result: firewallCommandResultSchema.optional(),
  results: z.array(firewallCommandResultSchema).max(20).optional(),
  // What the firewall can do (`included_ai`: it can hold the plan's included AI tokens;
  // `self_update`: it was provisioned with an update pin and can re-provision itself) and the
  // included-tokens credential it holds, null when it has none (docs/features/included-ai-tokens.md).
  agentmail: agentmailSummary.optional(),
  phone: phoneSummary.optional(),
  // Never a reason to refuse the beat: the route 400s on any validation failure, and the firewall sent
  // exactly 64 words by release 1.12.0, so one more (`tailnet_serve`) cost a firewall its control
  // channel when this was `.max(64)`. Now the first 256 words of up to 64 characters are kept and the
  // rest dropped; anything that is not a list of words reads as none, like `software` above.
  features: z
    .array(z.unknown())
    .transform((a) => a.filter((f): f is string => typeof f === "string" && f.length > 0 && f.length <= 64).slice(0, 256))
    .optional()
    .catch(undefined),
  // How many Auto approve rules the firewall keeps on, and how many ask (absent on older ones).
  // `version`: which list it holds, higher after every change (the console's copy follows it).
  auto_approve: z.object({ rules: z.number().int().nonnegative(), ask: z.number().int().nonnegative(), version: z.number().int().nonnegative().optional() }).optional().catch(undefined),
  included_ai: z.string().max(64).nullable().optional(),
  // The only path a self-update's progress can take: nothing can call in to this box.
  update: firewallUpdateProgressSchema.optional(),
  // Backups: this firewall's backup public key, and whether it holds a recovery key.
  backup: firewallBackupStateSchema.optional(),
  /** Absent on a firewall older than the feature, or one with no recovery key. A bad one is dropped, not the beat. */
  disk_reseal: diskResealBeatSchema.optional().catch(undefined),
  // What it holds, for the post-restore reconcile. `.catch` for the same reason `software` has it:
  // this is the box's only control channel and a malformed extra must not fail the whole beat.
  inventory: firewallInventorySchema.optional().catch(undefined),
  // The residential exit: whether one is set up, what the last reachability check saw (including
  // the address the world sees) and this month's bytes. Reported, never authoritative — the
  // console displays it and decides nothing from it. `.catch` for the same reason as above.
  residential: residentialBeatSchema.optional().catch(undefined),
  // Encrypted stores this box could not read (T-53). Absent means the box said nothing, which is
  // what every agent build before the feature does — NOT "all of them are fine", so it must never
  // clear what the box said last. `.catch` for the same reason as the fields above: this is the
  // box's only control channel and a malformed extra must not fail the whole beat.
  stores: z.array(unreadableStoreSchema).max(20).optional().catch(undefined),
  // Who gets confirmation codes, and who the agents allowed but nobody confirmed (T-83). Absent
  // from a firewall build older than the feature, and from one whose channel store would not open —
  // which must leave the column alone rather than clear it. `.catch` for the same reason as the
  // fields above: this is the box's only control channel and a malformed extra must not fail the
  // whole beat.
  code_recipients: firewallCodeRecipientsSchema.optional().catch(undefined),
  // What the firewall says it is holding under an emergency stop (T-92,
  // docs/features/kill-switch.md). The control plane compares it with its own rows and re-sends a
  // stop the firewall has forgotten — which is what a rebuild, or a restore from a backup taken
  // before the stop, looks like from here. Absent from a firewall build older than the feature,
  // which must read as "said nothing" rather than "nothing is stopped". `.catch` for the same
  // reason as the fields above.
  kill: killBeatSchema.optional().catch(undefined),
  // The browsers this firewall signs in, and whether it is in the free window
  // (browser-enrollment.md). Absent from a firewall older than PR 1 of that plan. `.catch` for the
  // same reason as the fields above.
  access: accessBeatSchema.optional().catch(undefined),
  // Team chat (ClickClack on the firewall). Absent from a firewall older than the feature. `.catch`
  // for the same reason as the fields above.
  team_chat: teamChatBeatSchema.optional().catch(undefined),
  // Each agent's latest test after a template was applied: a state, a verdict and findings by name
  // (template-check.schema.ts). A field that does not fit drops the whole report, not the beat.
  template_checks: templateChecksBeatSchema.optional().catch(undefined),
  // When the firewall last reached each agent (health check). Absent from a firewall older than
  // the feature, and until its first round of reads. `.catch` for the same reason as the fields above.
  agents_reach: agentsReachBeatSchema.optional().catch(undefined),
  // Agents the control plane now names at another address than the one the firewall pinned the
  // first time it saw them (mitm-agent index.ts `movedAgents`). It should be nobody; shown on the
  // agent's health check when it is somebody. Absent from a firewall older than the field.
  agents_moved: z
    .array(z.object({ vm_id: z.string().max(64), pinned: z.string().max(253), now: z.string().max(253) }))
    .max(50)
    .optional()
    .catch(undefined),
  // Agents whose Doctor key is installed, so the console offers Doctor when their vm-agent is down.
  // Absent from a firewall older than the feature. `.catch` for the same reason as the fields above.
  doctor_keys: z.array(z.string().max(64)).max(100).optional().catch(undefined),
  // An adopted firewall (docs/plans/byoc.md, control-plane-contract.md "Adopted firewalls"). Each
  // `.catch`es to undefined like the fields above: a field the console cannot read is dropped, never
  // the beat.
  agents_paired: adoptedPairedSchema.optional().catch(undefined),
  adopted: adoptedBeatSchema.optional().catch(undefined),
  import: adoptedImportSchema.optional().catch(undefined),
});
export type FirewallHeartbeat = z.infer<typeof firewallHeartbeatSchema>;

export type FirewallHeartbeatResponse = {
  command: { id: string; action: string; payload: Record<string, unknown> } | null;
};
