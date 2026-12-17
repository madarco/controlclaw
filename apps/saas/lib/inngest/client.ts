import { Inngest, eventType } from "inngest";
import { z } from "zod";

/**
 * Event definitions.
 *
 * Inngest 4 dropped the client-level `EventSchemas` record in favour of standalone `eventType`s:
 * each one carries its own schema, is passed straight to `createFunction` as a trigger, and types
 * the handler's `event.data` from that schema. Zod 4 is a Standard Schema implementation, so the
 * schemas below are the same ones the rest of the app uses.
 */

/**
 * Triggered when a kanban task should start processing
 */
export const taskTrigger = eventType("tasks/task.trigger", {
  schema: z.object({
    taskId: z.string(),
    organizationId: z.string(),
    teamId: z.string(),
    userId: z.string(),
  }),
});

/**
 * Triggered when a task is manually killed by user
 * Used to cancel in-progress workflows
 */
export const taskKilled = eventType("tasks/task.killed", {
  schema: z.object({
    taskId: z.string(),
    organizationId: z.string(),
  }),
});

/**
 * Triggered by the Stripe payment webhook once an onboarding org's checkout is paid.
 * Provisions the agent VM from the onboarding draft (the agent is created only after payment).
 */
export const agentProvisionRequested = eventType("agent/provision.requested", {
  schema: z.object({
    organizationId: z.string(),
  }),
});

/**
 * A whole-server snapshot has been started at the provider and needs following to completion
 * (`app/(vm)/lib/inngest/snapshot.ts`). Copying a disk takes minutes, which is far too long to
 * hold a request open for.
 */
export const vmSnapshotRequested = eventType("vm/snapshot.requested", {
  schema: z.object({
    snapshotId: z.string(),
  }),
});

/**
 * The same, plus the rest of the delete: with the pre-delete snapshot hook on, a box cannot be
 * deleted until its image is finished, because the provider locks the server while it copies.
 */
export const vmSnapshotPreDelete = eventType("vm/snapshot.pre-delete", {
  schema: z.object({
    snapshotId: z.string(),
    vmId: z.string(),
    actorUserId: z.string().nullable(),
    /** The destroy dialog's choice, carried across the deferral so it is not lost with the wait. */
    keepFirewall: z.boolean().optional(),
  }),
});

/**
 * An agent's machine size is being changed (`app/(vm)/lib/resize.server.ts`). The box is shut down,
 * migrated and brought back, which takes minutes and must survive the request that asked for it.
 */
export const vmResizeRequested = eventType("vm/resize.requested", {
  schema: z.object({
    resizeId: z.string(),
  }),
});

/**
 * The organization's brain is being deleted after a final backup (`app/(brain)/lib/brain.server.ts`).
 * The backup takes minutes on a large brain, far longer than the request that asked for the delete.
 */
export const brainDeleteRequested = eventType("brain/delete.requested", {
  schema: z.object({
    brainId: z.string(),
    backupId: z.string(),
  }),
});

/**
 * A whole organization is updating on one confirmation code (`app/(vm)/lib/update-all.server.ts`).
 * The firewall goes first and the agents wait for it, which is tens of minutes of waiting on boxes
 * that stop answering part way through — far too long to hold the request that confirmed the code.
 */
export const orgUpdateRequested = eventType("org/update.requested", {
  schema: z.object({
    batchId: z.string(),
    /**
     * Carried on the event, not looked up in the handler, because it is the function's
     * `concurrency` key — Inngest reads that off the event before the handler runs, to decide
     * whether this invocation may start at all.
     */
    organizationId: z.string(),
  }),
});

/** A verified production Ansible push, or an operator-requested rebuild. */
export const baseImageRebuildRequested = eventType("base-image/rebuild.requested", {
  schema: z.object({
    branch: z.enum(["main", "next"]),
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    force: z.boolean().optional(),
  }),
});

/**
 * Several agents are being created from one template (`app/(agents)/lib/agent-batch.server.ts`).
 * The rows are created one after another, which is longer than the request that confirmed them.
 */
export const agentBatchRequested = eventType("agents/batch.requested", {
  schema: z.object({
    batchId: z.string(),
    /** On the event because it is the function's `concurrency` key, as for `org/update.requested`. */
    organizationId: z.string(),
  }),
});

/**
 * Inngest client singleton
 *
 * Inngest 4 no longer infers dev mode from NODE_ENV. Left to itself the client starts in cloud
 * mode, and cloud mode without a signing key answers 500 to every request to /api/inngest — which
 * locally, where INNGEST_SIGNING_KEY is unset, is all of them. Production sets that key on Vercel
 * (`docs/vercel-deployment.md`) and runs in cloud mode.
 *
 * `undefined` rather than a boolean when INNGEST_DEV is set, because a boolean `isDev` wins over
 * the environment: the SDK returns it before it ever reads INNGEST_DEV. Hardcoding it would take
 * away the switch in both directions — no way to force cloud mode while pointing a tunnelled dev
 * server at Inngest Cloud (which is how a box tests against a real pair), and no way to force dev
 * mode off in a deployed environment whose NODE_ENV is not literally "production", where dev mode
 * would skip signing-key verification.
 */
export const inngest = new Inngest({
  id: "controlclaw",
  isDev: process.env.INNGEST_DEV === undefined ? process.env.NODE_ENV !== "production" : undefined,
});

export const readyPoolReconcileRequested = eventType("ready-pool/reconcile.requested", { schema: z.object({}) });
export const readyPoolClaimRequested = eventType("ready-pool/claim.requested", { schema: z.object({ pairId: z.string() }) });

/**
 * A subscription changed (the Stripe webhook): run the expiry sweep for this organization now, so
 * paying starts its stopped boxes within seconds instead of at the next hourly run
 * (`app/(payments)/lib/inngest/billing-expiry.ts`).
 */
export const billingChanged = eventType("billing/changed", {
  schema: z.object({
    organizationId: z.string(),
  }),
});

/**
 * An AI Log Review finding was inserted: look up its hosts, and investigate it when it is pending
 * (docs/plans/ai-log-review-agent.md).
 */
export const aiFindingCreated = eventType("ai-review/finding.created", {
  schema: z.object({
    organizationId: z.string(),
    activityId: z.string(),
  }),
});

/**
 * A person asked a follow-up question on a finding's investigation: answer it
 * (docs/plans/finding-investigation-chat.md).
 */
export const aiFindingQuestion = eventType("ai-review/finding.question", {
  schema: z.object({
    organizationId: z.string(),
    activityId: z.string(),
    turnId: z.string(),
  }),
});

/**
 * A user was created: email the ControlClaw team (`app/(admin)/lib/ops-notices.server.ts`). What the
 * sign-up request knew is carried here, since the function runs after that request is gone.
 */
export const opsSignupNotice = eventType("ops/signup.notice", {
  schema: z.object({
    userId: z.string(),
    /** "Google", "email link"...; null when the auth path did not say. */
    method: z.string().nullable(),
    ip: z.string().nullable(),
    /** "Milan, IT" from Vercel's geo headers. */
    place: z.string().nullable(),
  }),
});

/** A customer created an agent: email the ControlClaw team (`app/(admin)/lib/ops-notices.server.ts`). */
export const opsAgentCreatedNotice = eventType("ops/agent-created.notice", {
  schema: z.object({
    vmId: z.string(),
    organizationId: z.string(),
    /** Who pressed Create; for the onboarding agent, who chose its template (null on old drafts). */
    actorUserId: z.string().nullable(),
    size: z.string().nullable(),
    location: z.string().nullable(),
  }),
});
