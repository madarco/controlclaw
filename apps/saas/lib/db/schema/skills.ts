import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import type { SkillSetup } from "@controlclaw/templates/schema";
import type { DirectorySkillFile } from "@controlclaw/templates/skill-directory";
import { organization, user } from "./auth";
import { vm } from "./vm";

/**
 * The skills directory (docs/features/skills.md, docs/plans/skills-directory.md).
 *
 * An organization's skill is one row here and one row per saved version. A version's files are
 * never changed: an edit is a new version, so the hash a person is shown always names the same
 * files. ControlClaw's own skills are not in the database; they come from `packages/skills`.
 */

/** One file of a stored skill. A file that is not text is kept as base64 and never shown as text. */
export type StoredSkillFile = { path: string; executable: boolean; content: string; encoding: "utf8" | "base64" };

/** How an organization's skill was made. Later steps of the plan add saving from an agent and import. */
export type OrgSkillOrigin = "editor" | "upload" | "copy" | "import" | "agent";

/**
 * Where an imported version came from (docs/features/skills.md, "Importing"): the source, the exact
 * version or commit that was fetched, who fetched it and when, and the hash of the archive as it
 * arrived. Written once, by the server, from what it fetched itself. Never edited.
 */
export type SkillSource = (
  | { kind: "clawhub"; owner: string; slug: string; version: string; publishedAt: string | null; scan: { status: string | null; checkedAt: string | null }; licence: string | null }
  | { kind: "github"; owner: string; repo: string; ref: string; commit: string; path: string; commitDate: string | null; licence: string | null }
) & { fetchedAt: string; fetchedByUserId: string; archiveSha256: string };

/**
 * What a row of the directory is. A **skill** is instructions an agent follows, with the files it
 * needs. A **notes** set is Markdown an agent searches and does not edit (docs/features/shared-notes.md).
 * The two share these tables, so versions, pins, deleting and the limits are one mechanism.
 */
export type DirectoryKind = "skill" | "notes";

export const orgSkill = pgTable(
  "org_skill",
  {
    /** `skl-<id>`: never a skill's name, so the two cannot be taken for each other in an address. */
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind").$type<DirectoryKind>().notNull().default("skill"),
    /** The name in `SKILL.md` (`SKILL_NAME`), or the name a notes set was given: the folder on an agent. It never changes; another name is another row. */
    name: text("name").notNull(),
    // Of the current version, kept here so a list never reads a version's files.
    title: text("title").notNull(),
    description: text("description"),
    category: text("category"),
    // Counts of the current version's files, for the same reason.
    fileCount: integer("file_count").notNull().default(0),
    runnableCount: integer("runnable_count").notNull().default(0),
    todoCount: integer("todo_count").notNull().default(0),
    /** `org_skill_version.id`. No foreign key: the two rows are written in one transaction, version first. */
    currentVersionId: text("current_version_id").notNull(),
    origin: text("origin").$type<OrgSkillOrigin>().notNull(),
    /** For a copy: which skill it was copied from. */
    originDetail: jsonb("origin_detail").$type<{ from?: string }>(),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    /** Removed from the directory. The row and its versions stay, so a copy on an agent is still known by its hash. */
    deletedAt: timestamp("deleted_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("org_skill_org_idx").on(t.organizationId, t.updatedAt),
    // One skill per name in an organization. A deleted one frees its name.
    // A skill and a notes set may have the same name: they are different folders on an agent.
    uniqueIndex("org_skill_org_name_idx").on(t.organizationId, t.kind, t.name).where(sql`${t.deletedAt} is null`),
  ],
);

export const orgSkillVersion = pgTable(
  "org_skill_version",
  {
    id: text("id").primaryKey(),
    skillId: text("skill_id")
      .notNull()
      .references(() => orgSkill.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** 1, 2, 3 … in the order they were saved. */
    version: integer("version").notNull(),
    /** The hash an agent reports for this folder (`hashSkillFiles`). */
    hash: text("hash").notNull(),
    files: jsonb("files").$type<StoredSkillFile[]>().notNull(),
    /** The checked `controlclaw.yaml`: settings steps and to-dos. Made by the server from `files`. */
    setup: jsonb("setup").$type<SkillSetup>(),
    /** Each file's path, size and what it is, without its content. Made by the server from `files`. */
    summary: jsonb("summary").$type<DirectorySkillFile[]>().notNull(),
    bytes: integer("bytes").notNull(),
    /** A notes set: the one file that is in every conversation, or null. Part of what `hash` names. */
    alwaysPath: text("always_path"),
    /** What changed, in the words of whoever saved it. */
    note: text("note"),
    /** An imported version: where its files were fetched from. Null for a version written or uploaded here. */
    source: jsonb("source").$type<SkillSource>(),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [uniqueIndex("org_skill_version_skill_version_idx").on(t.skillId, t.version), index("org_skill_version_org_hash_idx").on(t.organizationId, t.hash)],
);

/**
 * One look-up of an import. A row is written when the look-up starts, so the rows of the last hour
 * are also the count of fetches an organization made (`IMPORTS_PER_HOUR`). When the fetch gave a
 * skill that passes the checks, its files are kept here for half an hour: Save stores exactly
 * these, by `id` and `hash`, and fetches nothing again.
 */
export const skillImportPreview = pgTable(
  "skill_import_preview",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    /** The hash of the files that were shown (`hashSkillFiles`). Null while the look-up runs, and when it gave nothing to save. */
    hash: text("hash"),
    files: jsonb("files").$type<StoredSkillFile[]>(),
    source: jsonb("source").$type<SkillSource>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("skill_import_preview_org_idx").on(t.organizationId, t.createdAt)],
);

/**
 * `asked`: sent, no report yet. `kept`: the agent had a folder of that name that was not the
 * directory's to replace, and it was left. `failed`: not installed. `deleted`: the skill was deleted
 * from the directory before it was installed. `unsupported`: the new agent's software cannot start
 * with skills. `not-new`: the agent's box did not count as new when the skills were sent, so it
 * took none. A row holds its `versionId` only while that version's
 * files may still be needed for it: `asked` and `installed`.
 */
export type AgentSkillState = "asked" | "installed" | "kept" | "failed" | "removed" | "deleted" | "unsupported" | "not-new";

/**
 * Where one agent is in an install on agents that already run (`skill_apply.install`):
 * - `asked`: told to prepare the skill, has not answered yet;
 * - `prepared`: it holds the files and waits for the confirmation code;
 * - `installing`: the code was right and its ticket is with it;
 * - `installed` / `kept`: done (`kept`: it had exactly these files already);
 * - `failed`: with `why`;
 * - `no-answer`: it did not prepare in time and was left out of the code.
 */
export type SkillInstallAgentState = "asked" | "prepared" | "installing" | "installed" | "kept" | "failed" | "no-answer";
export type SkillInstallWhy = "missing" | "broken" | "locked" | "install" | "refused" | "no-report";
/**
 * An install on running agents, from the press to each agent's result. The confirmation code is
 * the firewall's: this holds only what the pages show about it (where it went, when it runs out).
 */
export type SkillInstallProgress = {
  phase: "preparing" | "sending" | "awaiting_code" | "checking" | "installing" | "done" | "failed" | "cancelled";
  /** Why it failed, in words for a person. */
  error?: string | null;
  /** The firewall's sentence about what the code is for. */
  summary?: string | null;
  sentVia?: string | null;
  expiresAt?: string | null;
  attemptsLeft?: number | null;
  /** Nobody is approved on a channel: it went through with no code, and the pages say so. */
  noCode?: boolean;
  agents: Record<string, { state: SkillInstallAgentState; why?: SkillInstallWhy; at: string; /** The agent said its own copy was changed there: the install overwrites it. */ changed?: boolean }>;
};

/**
 * A skill the console installed on an agent: what the console expects to find in that agent's
 * managed folder. The record on the box is a file the agent can write, so this row, not that file,
 * is what makes a skill "from your organization".
 */
export const agentSkill = pgTable(
  "agent_skill",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    kind: text("kind").$type<DirectoryKind>().notNull().default("skill"),
    name: text("name").notNull(),
    source: text("source").$type<"organization" | "controlclaw">().notNull(),
    skillId: text("skill_id"),
    versionId: text("version_id"),
    /** The hash the folder on the agent should have. */
    hash: text("hash").notNull(),
    state: text("state").$type<AgentSkillState>().notNull(),
    /** The confirmation this came from (`skill_apply.id`). */
    applyId: text("apply_id"),
    /** To-do items of the skill a person marked as done for this agent. */
    todoDone: jsonb("todo_done").$type<string[]>().notNull().default([]),
    byUserId: text("by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [uniqueIndex("agent_skill_vm_name_idx").on(t.vmId, t.kind, t.name), index("agent_skill_org_skill_idx").on(t.organizationId, t.skillId)],
);

/** One confirmation: installing skills on one or several running agents, or the skills a new agent starts with. */
export const skillApply = pgTable(
  "skill_apply",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"install" | "create">().notNull(),
    /** Names the exact files that are sent. */
    payloadHash: text("payload_hash").notNull(),
    /** `enabled: false`: installed switched off (a template of the agent switches it off). `grantId`: the confirmation for that skill's settings steps. */
    skills: jsonb("skills").$type<Array<{ /** Left out: a skill. */ kind?: DirectoryKind; name: string; skillId: string | null; versionId: string | null; hash: string; enabled?: boolean; grantId?: string | null; /** The skill has ControlClaw settings steps that were not applied: nobody who may confirm them did, or the confirmation ended first. */ settingsWaiting?: boolean }>>().notNull(),
    vmIds: jsonb("vm_ids").$type<string[]>().notNull(),
    /** The apply grant for the skills' settings steps (`template_apply_grant.id`), when they have any. */
    grantId: text("grant_id"),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    status: text("status").$type<"live" | "done" | "cancelled">().notNull().default("live"),
    /** For `kind: "install"`: how far it has got, agent by agent. Null for the skills a new agent starts with. */
    install: jsonb("install").$type<SkillInstallProgress>(),
    cancelledAt: timestamp("cancelled_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [index("skill_apply_org_status_idx").on(t.organizationId, t.status)],
);

/** The skills every new agent of an organization starts with: ours and its own, by name. */
export const orgSkillDefault = pgTable(
  "org_skill_default",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    source: text("source").$type<"organization" | "controlclaw">().notNull(),
    kind: text("kind").$type<DirectoryKind>().notNull().default("skill"),
    name: text("name").notNull(),
    addedByUserId: text("added_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.source, t.kind, t.name] })],
);

/**
 * How many checks, uploads and saves an organization made in the current minute. One row per
 * organization, counted in one statement, so calls made together cannot all read the same count.
 */
export const orgSkillRate = pgTable("org_skill_rate", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  since: timestamp("since").notNull(),
  count: integer("count").notNull(),
});
