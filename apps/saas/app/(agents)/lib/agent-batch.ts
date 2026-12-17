import { shownStartSkillsSchema } from "@/app/(skills)/lib/skill-installs.schema";
import * as z from "zod";
import { agentNoteSchema, timeZoneSchema } from "@/app/(templates)/lib/template-run.schema";
import { ORG_TEMPLATE_ID } from "@/app/(templates)/lib/system-templates";
import { agentTemplateEnum, boxSizeEnum, createAgentSchema, hetznerLocationEnum } from "./agents.schema";
import { toHostname } from "./agent-templates";

/**
 * Creating several agents at once (`docs/features/agent-templates.md`). Client-safe: the dialog
 * parses the CSV and proposes names with these, and the server checks the same rows again.
 */

/** The most rows one batch takes. The plan's agent limit still applies to each row. */
export const BATCH_MAX_ROWS = 25;

/** Let's Encrypt: certificates for one exact name in a rolling week. The sixth box gets none. */
export const CERTS_PER_NAME_PER_WEEK = 5;
/** Let's Encrypt: new certificates under one domain in a rolling week. */
export const CERTS_PER_DOMAIN_PER_WEEK = 50;

/** The longest field a request carries. Longer than any field may be, so a field that is too long is reported on its row. */
const FIELD_MAX = 400;

export type BatchRowInput = { name: string; slug: string; note?: string };

/** The longest list the dialog reads, pasted or uploaded. 25 rows fit many times over. */
export const CSV_MAX_CHARS = 100_000;

/** The separator of the first line: the first comma, semicolon or tab that is not inside quotes. */
function separatorOf(source: string): string {
  let quoted = false;
  let found = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i] as string;
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "\n" || c === "\r")) break;
    else if (!quoted && c === ",") return ",";
    else if (!quoted && !found && (c === ";" || c === "\t")) found = c;
  }
  return found || ",";
}

/**
 * Split CSV text into records. Quoted fields may hold commas, line breaks and doubled quotes; a
 * semicolon or a tab is taken as the separator when the first line has one and no comma outside
 * quotes. One pass over the text.
 */
export function parseCsvRecords(text: string): string[][] {
  const source = text.replace(/^\uFEFF/, "");
  const separator = separatorOf(source);
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  // Whether the field so far is only spaces: a quote opens a quoted field only then.
  let blank = true;
  const endField = () => {
    record.push(field);
    field = "";
    blank = true;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i] as string;
    if (quoted) {
      if (c === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && blank) {
      field = "";
      quoted = true;
      blank = false;
    } else if (c === separator) endField();
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && source[i + 1] === "\n") i++;
      endField();
      records.push(record);
      record = [];
    } else {
      field += c;
      if (blank && c !== " " && c !== "\t") blank = false;
    }
  }
  endField();
  records.push(record);
  return records.map((r) => r.map((f) => f.trim())).filter((r) => r.some((f) => f !== ""));
}

const HEADER_NAMES: Record<string, "name" | "note" | "slug"> = { name: "name", agent: "name", note: "note", subdomain: "slug", slug: "slug", handle: "slug" };

/**
 * CSV rows as agents. Columns are name, note, subdomain, in that order, or in the order a header
 * line names them. A row without a subdomain gets one from its name.
 */
export function parseBatchCsv(text: string): { rows: BatchRowInput[]; dropped: number; tooLarge?: true } {
  // The same limit for a pasted list and an uploaded one. The server has its own: 25 rows of
  // three fields of `FIELD_MAX` characters (`batchRowSchema`).
  if (text.length > CSV_MAX_CHARS) return { rows: [], dropped: 0, tooLarge: true };
  const records = parseCsvRecords(text);
  if (!records.length) return { rows: [], dropped: 0 };
  let columns: Array<"name" | "note" | "slug" | null> = ["name", "note", "slug"];
  const first = (records[0] as string[]).filter((f) => f !== "");
  const header = (records[0] as string[]).map((f) => HEADER_NAMES[f.toLowerCase()] ?? null);
  // A header only when every field of the first line is a column's name: an agent called "Agent" is a row.
  const hasHeader = header.includes("name") && first.every((f) => HEADER_NAMES[f.toLowerCase()]);
  if (hasHeader) columns = header;
  const body = hasHeader ? records.slice(1) : records;
  const picked = body.map((record) => {
    const at = (key: "name" | "note" | "slug") => {
      const index = columns.indexOf(key);
      return index < 0 ? "" : (record[index] ?? "");
    };
    // Cut to what the check accepts as a request; the check itself names a field that is too long.
    return { name: at("name").slice(0, FIELD_MAX), slug: at("slug").toLowerCase().slice(0, FIELD_MAX), note: at("note").slice(0, FIELD_MAX) };
  });
  const kept = picked.slice(0, BATCH_MAX_ROWS);
  return { rows: withProposedSlugs(kept), dropped: picked.length - kept.length };
}

/** Fill in the subdomain of each row that has none, from its name, without repeating one in the list. */
export function withProposedSlugs(rows: Array<{ name: string; slug?: string; note?: string }>): BatchRowInput[] {
  const used = new Set(rows.map((r) => r.slug).filter((s): s is string => !!s));
  return rows.map((row) => {
    if (row.slug) return { name: row.name, slug: row.slug, ...(row.note ? { note: row.note } : {}) };
    // "Ben's agent" reads better as bens-agent than ben-s-agent.
    let slug = row.name.trim() ? toHostname(row.name.replace(/['’]/g, "")) : "";
    if (slug) {
      const base = slug.slice(0, 60);
      for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
      used.add(slug);
    }
    return { name: row.name, slug, ...(row.note ? { note: row.note } : {}) };
  });
}

/** A member's row: the agent is named after the person, and the note says whom it is for. */
export function memberRows(members: Array<{ name: string; email: string }>): BatchRowInput[] {
  const used = new Set<string>();
  return members.map((m) => {
    const person = m.name.trim() || (m.email.split("@")[0] ?? "");
    const first = person.split(/\s+/)[0] ?? person;
    const base = toHostname(`${first}-agent`).slice(0, 60);
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    return { name: `${first}'s agent`.slice(0, 63), slug, note: `for ${person}`.slice(0, 200) };
  });
}

export type BatchRowProblem = "name" | "subdomain" | "note" | "duplicate" | "taken" | "over_limit";

/** What is wrong with one row on its own, before anything is looked up. Null when nothing is. */
export function rowShapeProblem(row: BatchRowInput): { problem: BatchRowProblem; message: string } | null {
  const name = createAgentSchema.shape.name.safeParse(row.name);
  if (!name.success) return { problem: "name", message: row.name.trim() ? "The name must be 63 characters or fewer." : "This row has no name." };
  const slug = createAgentSchema.shape.slug.safeParse(row.slug);
  if (!slug.success) return { problem: "subdomain", message: slug.error.issues[0]?.message ?? "This subdomain can’t be used." };
  const note = agentNoteSchema.safeParse(row.note ?? "");
  if (!note.success) return { problem: "note", message: note.error.issues[0]?.message ?? "This note can’t be used." };
  return null;
}

const batchRowSchema = z.object({ name: z.string().max(FIELD_MAX), slug: z.string().max(FIELD_MAX), note: z.string().max(FIELD_MAX).optional() });

/** Rows are checked one by one by the handler, so a bad row is reported and does not refuse the list. */
export const batchPreviewInputSchema = z.object({ rows: z.array(batchRowSchema).max(BATCH_MAX_ROWS) });

export const batchStartInputSchema = z
  .object({
    rows: z.array(batchRowSchema).min(1).max(BATCH_MAX_ROWS),
    // One of the system templates, or one of the organization's own (`org-…`), which the handler looks up.
    template: z.union([agentTemplateEnum, z.string().regex(ORG_TEMPLATE_ID)]),
    /** For one of the organization's own: the version the dialog showed, required. A template changed since is refused. */
    templateHash: z.string().max(128).optional(),
    /** The skills for new agents the dialog showed, as version ids. Confirm is for exactly these; a list changed since is refused. Left out: none. */
    startSkills: shownStartSkillsSchema.optional(),
    size: boxSizeEnum.optional(),
    location: hetznerLocationEnum.optional(),
    timeZone: timeZoneSchema.optional(),
  })
  .refine((v) => !ORG_TEMPLATE_ID.test(v.template) || !!v.templateHash, { message: "Say which version of the template was shown.", path: ["templateHash"] });
export type BatchStartInput = z.infer<typeof batchStartInputSchema>;

/**
 * What a connected app may send (docs/features/mcp.md): the rows, the template and its version.
 * No machine size, no location and no list of skills: those are choices of the console's dialog.
 */
export const batchStartMcpInputSchema = z
  .object({ rows: z.array(batchRowSchema).min(1).max(BATCH_MAX_ROWS), template: z.union([agentTemplateEnum, z.string().regex(ORG_TEMPLATE_ID)]), templateHash: z.string().max(128).optional(), timeZone: timeZoneSchema.optional() })
  .refine((v) => !ORG_TEMPLATE_ID.test(v.template) || !!v.templateHash, { message: "Say which version of the template was shown.", path: ["templateHash"] });

export const batchIdSchema = z.object({ batchId: z.string().min(1) });

export type BatchPreviewRow = BatchRowInput & {
  /** Null when the row will be created. */
  problem: BatchRowProblem | null;
  message: string | null;
  /** Said next to a row that will still be created (its certificate may not be issued). */
  warning: string | null;
};

export type BatchPreview = {
  rows: BatchPreviewRow[];
  /** How many rows will be created. */
  creatable: number;
  /** Agents the plan still has room for; null when unlimited. */
  remaining: number | null;
  planLabel: string;
  /** Why nothing can be created now, for the whole list. Null when it can. */
  blocked: string | null;
  /** A batch of this organization that is still being created. */
  running: string | null;
  /** Said once above the list (certificates for the domain this week). */
  warning: string | null;
};

export type BatchItemView = {
  id: string;
  name: string;
  slug: string;
  note: string | null;
  state: "queued" | "creating" | "created" | "failed" | "skipped";
  error: string | null;
  /** What the dialog said next to this row when it was confirmed (its certificate may be refused). */
  warning: string | null;
  attempts: number;
  /** The agent, while it exists. */
  agent: {
    id: string;
    hostname: string;
    status: string;
    template: "none" | "waiting" | "applied" | "failed" | "unsupported";
    /** The template's ControlClaw settings were not confirmed for this agent: an owner or admin confirms them on its page. */
    settingsUnconfirmed: boolean;
  } | null;
};

/** One batch in the list on the Agents page. */
export type BatchListItem = {
  id: string;
  status: "running" | "done";
  /** The template's name. */
  template: string;
  createdAt: string;
  cancelled: boolean;
  /** Ended because its worker had stopped. */
  stopped: boolean;
  counts: { created: number; failed: number; skipped: number; waiting: number };
};

export type BatchView = {
  id: string;
  status: "running" | "done";
  template: { id: string; name: string };
  createdAt: string;
  finishedAt: string | null;
  /** Set when the batch was ended because its worker had stopped. */
  error: string | null;
  /** An owner or admin cancelled it: the rows not started then were skipped. */
  cancelled: boolean;
  items: BatchItemView[];
  counts: { created: number; failed: number; skipped: number; waiting: number };
  /** The failed rows can be retried now. */
  canRetry: boolean;
  /** The batch is running and has not been cancelled. */
  canCancel: boolean;
};
