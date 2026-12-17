import * as z from "zod";
import { boxSizeEnum } from "./agents.schema";

/**
 * Wire shapes for "Change size" (T-90). Client-safe: the dialog imports these, so nothing here may
 * reach into `server-only` code. The catalogue is `app/(vm)/lib/box-sizes.ts` and the rule these
 * rows encode is `app/(vm)/lib/resize.ts`.
 */

export const resizeStatusEnum = z.enum(["running", "done", "failed"]);

/** Why a size cannot be picked. `current` is the one the box is on. */
export const resizeBlockEnum = z.enum(["current", "plan", "disk"]);

export const resizeTargetSchema = z.object({
  size: boxSizeEnum,
  label: z.string(),
  ramGb: z.number(),
  hint: z.string(),
  priceLabel: z.string(),
  addOnUsd: z.number(),
  current: z.boolean(),
  blocked: resizeBlockEnum.nullable(),
  /** The sentence under a blocked or short row. Null when there is nothing to add. */
  note: z.string().nullable(),
  /**
   * Hetzner hints every machine of this size is short here. A warning and never a block — the flag
   * under-reports badly, see `capacity.server.ts`.
   */
  likelyShort: z.boolean(),
  /**
   * The machine this size would become. `diskGb` is the box's OWN disk, not the type's: a resize
   * never touches the disk, so the row must not promise a bigger one.
   */
  machine: z.object({ serverType: z.string(), vcpu: z.number(), diskGb: z.number() }).nullable(),
  /** Whole dollars a month this size would add, or take off. Negative on a downsize. */
  monthlyDeltaUsd: z.number(),
});
export type ResizeTargetView = z.infer<typeof resizeTargetSchema>;

export const resizeSchema = z.object({
  id: z.string(),
  status: resizeStatusEnum,
  fromSize: z.string(),
  toSize: z.string(),
  toServerType: z.string().nullable(),
  error: z.string().nullable(),
  /** The box was put back on its old type after a failure. */
  rolledBack: z.boolean(),
  /** How long it was down, in seconds. Null while it is still down and on a resize that never started. */
  downtimeSeconds: z.number().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type ResizeSummary = z.infer<typeof resizeSchema>;

export const resizeOptionsSchema = z.object({
  vmId: z.string(),
  currentSize: boxSizeEnum.nullable(),
  currentSizeLabel: z.string(),
  currentServerType: z.string(),
  currentRamGb: z.number(),
  /** The real disk, from Hetzner. What the whole feature's one rule is checked against. */
  currentDiskGb: z.number(),
  location: z.string(),
  locationLabel: z.string(),
  targets: z.array(resizeTargetSchema),
  /** Something else is happening to this box; every row is unusable until it finishes. */
  busy: z.string().nullable(),
  capacityUnknown: z.boolean(),
  last: resizeSchema.nullable(),
  /** In the 14-day free trial: nothing is charged until it ends, so the bill line says so. */
  trialing: z.boolean(),
});
export type ResizeOptions = z.infer<typeof resizeOptionsSchema>;

export const startResizeSchema = z.object({
  vmId: z.string().min(1),
  size: boxSizeEnum,
  /** The person was told the agent's disk is not paired and comes back locked, and said to go on. */
  confirmUnpaired: z.boolean().optional(),
  /** The agent's name as typed, asked for when nothing could open its disk afterwards. */
  confirmName: z.string().max(200).optional(),
});

export const startedResizeSchema = z.object({
  resizeId: z.string(),
  size: boxSizeEnum,
});

/**
 * How long the confirm step tells people to expect. Kept next to the copy that quotes it.
 *
 * Measured on a real pair, 2026-09-29: **101 s** for Standard → Large and **569 s** for Large →
 * Standard. The machine change itself is the small half — both were about a minute — and the spread
 * is how long the firewall takes to notice the box is back and unlock its disk, which it does on its
 * own once-a-minute beat. So the range is wide on purpose, and it is the honest one rather than the
 * one that reads better.
 */
export const RESIZE_TYPICAL_MINUTES = "two to ten minutes";
