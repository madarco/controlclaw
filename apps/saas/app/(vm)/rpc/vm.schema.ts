import * as z from "zod";

export const deleteVmSchema = z.object({
  id: z.string().min(1),
});

/**
 * What an idle firewall costs its organisation for a day. A cx23 in Hetzner's EU regions is about
 * €4/month; a dollar a day is the round number the console quotes, deliberately a little over so
 * nobody is surprised. It is quoted, not charged: **metering idle firewall days is a follow-up**,
 * and until that ships a kept firewall is free in fact and $1/day in the copy.
 *
 * Here rather than next to the teardown that uses it because the destroy dialog is a client
 * component and `provisioning.ts` is server-only.
 */
export const IDLE_FIREWALL_USD_PER_DAY = 1;

/**
 * Destroying an agent, with the one choice the dialog offers: whether to keep the organisation's
 * firewall when this is its last agent. Off by default — an idle firewall costs money — and simply
 * ignored when other agents remain, because then nothing was going to be torn down anyway.
 */
export const destroyVmSchema = deleteVmSchema.extend({
  keepFirewall: z.boolean().default(false),
});

export const vmIdSchema = z.object({
  id: z.string().min(1),
});

/** Why it is stopped, in the person's own words: shown on the card with their name (docs/features/stop-reasons.md). */
export const stopNoteSchema = z.string().trim().max(200).optional();

/** Stop OpenClaw (the server keeps running), with an optional note. */
export const vmStopSchema = vmIdSchema.extend({ note: stopNoteSchema });

/**
 * For an action that restarts or powers off the server. `confirmUnpaired`: the person was told
 * the agent's disk is not paired with the firewall and comes back locked, and said to go on
 * (`app/(vm)/lib/disk-pairing.ts`).
 */
export const vmPowerSchema = vmIdSchema.extend({
  note: stopNoteSchema,
  confirmUnpaired: z.boolean().optional(),
  /** The agent's name as typed: asked for when nothing could open its disk afterwards, so going on loses what is on it. */
  confirmName: z.string().max(200).optional(),
});

export const vmAgentConfigResponseSchema = z.object({
  vmId: z.string(),
  tailscale: z.object({
    enabled: z.boolean(),
    authKey: z.string().nullable(),
  }),
  // No `browserStream` here: the live browser is on for every agent box and the box learns that
  // from the Ansible role, not from this endpoint. The `vm_config.browser_stream_enabled` column
  // is left in place (dropping it needs a migration for no gain) and is now vestigial.
  // The org's mitm box (for an OpenClaw box to trust the CA + route egress). Null if none yet.
  // `caSig` is the detached Ed25519 signature over `caCert`; `pubKey` is the mitm box's public
  // key (used only to TOFU-pin on the org's very first box — 2nd+ boxes pin it at provisioning).
  mitm: z
    .object({
      caCert: z.string().nullable(),
      caSig: z.string().nullable(),
      pubKey: z.string().nullable(),
      privateIp: z.string().nullable(),
    })
    .nullable()
    .optional(),
});

export type VmAgentConfigResponse = z.infer<typeof vmAgentConfigResponseSchema>;

export const vmAgentSecretsResponseSchema = z.object({
  secrets: z.record(z.string(), z.string()),
});

export type VmAgentSecretsResponse = z.infer<typeof vmAgentSecretsResponseSchema>;
