import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import type { BundleFile } from "@controlclaw/templates/bundle";
import type { TemplateSummary } from "@controlclaw/templates/summary";
import { organization, user } from "./auth";

/** One `controlclaw.setting` write a grant allows: the step, the console tool, and a hash of its values. */
export type ApplyGrantWrite = { stepId: string; tool: string; valuesHash: string };

/**
 * An apply an owner or admin confirmed (docs/plans/agent-templates.md, "Decisions"). While it is
 * active, the agents it names may make exactly the `controlclaw.setting` changes it lists, through
 * their firewall's gate. It holds no template content and no values, only their hashes.
 */
export const templateApplyGrant = pgTable(
  "template_apply_grant",
  {
    /** Also the run id the runner sends with each change. Not a secret. */
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Who confirmed. Every change runs as this person, with their role checked at that moment. */
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    templateName: text("template_name").notNull(),
    vmIds: jsonb("vm_ids").$type<string[]>().notNull(),
    writes: jsonb("writes").$type<ApplyGrantWrite[]>().notNull(),
    /**
     * The writes that were made, as `<agent id>:<step id>` with the time, or `pending` while one is
     * in flight. A write is made once per grant: if the rule is removed afterwards, the agent cannot
     * bring it back under the same confirmation.
     */
    applied: jsonb("applied").$type<Record<string, string>>().notNull().default({}),
    /** Agents whose run reported that it finished, with the time. The grant is over for them. */
    finished: jsonb("finished").$type<Record<string, string>>().notNull().default({}),
    expiresAt: timestamp("expires_at").notNull(),
    revokedAt: timestamp("revoked_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("template_apply_grant_org_expires_idx").on(t.organizationId, t.expiresAt),
    index("template_apply_grant_created_by_idx").on(t.createdByUserId),
  ],
);

/**
 * A template an organization keeps (docs/features/agent-templates.md, "Your organization's
 * templates"). The files are stored here as they were saved and are never changed afterwards: a
 * change is a new template, so the hash an owner was shown always names the same files. Checked for
 * secrets before it is stored. `name` is the one thing that can be edited.
 */
export const orgTemplate = pgTable(
  "org_template",
  {
    /** `org-<id>`: also what an agent is told its template is. Never a system template's id. */
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * `template`: what an agent is created from or given. `bundle`: a smaller one for one tool or
     * integration, which a template names in `uses` and which can be applied to a running agent
     * beside its template (docs/plans/template-bundles-console.md). The same files, checks and limits.
     */
    kind: text("kind").$type<"template" | "bundle">().notNull().default("template"),
    /** Every byte of every file, its path and whether it can be run (`bundleHash`). */
    hash: text("hash").notNull(),
    files: jsonb("files").$type<BundleFile[]>().notNull(),
    /** The steps without their content, made by the server from `files` when it was saved. */
    summary: jsonb("summary").$type<TemplateSummary>().notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("org_template_org_idx").on(t.organizationId, t.createdAt),
    // One name per organization, whatever its capitals: two templates a person cannot tell apart are a way to apply the wrong one.
    uniqueIndex("org_template_org_name_idx").on(t.organizationId, sql`lower(${t.name})`),
  ],
);

/**
 * What a Doctor repair of one failed step changed in a template's files, sent by the firewall when
 * a person pressed Send there (docs/plans/template-ai-sessions.md, "Repair"). A proposal is text
 * for an owner to read: it is never applied to an agent or to a template by itself. Copying it into
 * a new template goes through the same save as a template an owner types. Kept 30 days.
 */
export const templateProposal = pgTable(
  "template_proposal",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The template the repair was of: one of ControlClaw's, or `org-<id>`. Not a reference: the template may be deleted later. */
    template: text("template").notNull(),
    /** The template's name when the proposal came in. */
    templateName: text("template_name").notNull(),
    /** `bundleHash` of the template's files the repair started from, as this server has them. */
    baseHash: text("base_hash").notNull(),
    /** The agent the repair ran on, and its name then. Not a reference: the agent may be deleted later. */
    vmId: text("vm_id").notNull(),
    agentName: text("agent_name").notNull(),
    /** The Doctor session the repair was. One proposal per session: sending again replaces it. */
    sessionId: text("session_id").notNull(),
    step: text("step").notNull(),
    /** The files the repair changed or added, as it left them. Written on a box a model had root on: text, never markup. */
    files: jsonb("files").$type<BundleFile[]>().notNull(),
    /** The same files as this server has them in the template, for the comparison. A new file is not here. */
    before: jsonb("before").$type<BundleFile[]>().notNull(),
    /**
     * For each changed file, the steps of the template that use it, worked out by this server from
     * its own copy of the template. Empty for a file no step names. A file that is not one of the
     * repaired step's is shown as such: the repair was confirmed for one step.
     */
    fileSteps: jsonb("file_steps").$type<Record<string, string[]>>().notNull().default({}),
    /** Who pressed Send on the firewall's page, when that person is a member here. */
    sentByUserId: text("sent_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (t) => [
    index("template_proposal_org_idx").on(t.organizationId, t.createdAt),
    uniqueIndex("template_proposal_session_idx").on(t.sessionId),
  ],
);
