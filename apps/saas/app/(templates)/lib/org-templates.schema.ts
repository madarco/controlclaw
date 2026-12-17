import { z } from "zod";
import { BUNDLE_LIMITS, HIDDEN_CHARACTERS } from "@controlclaw/templates/ids";
import { ORG_TEMPLATE_ID, type SystemTemplate } from "./system-templates";

/**
 * An organization's own templates (docs/features/agent-templates.md). Shared by the pages and the
 * server; the rules a template has to pass are the runner's (`@controlclaw/templates`), applied on
 * the server.
 */

/** How many templates one organization keeps. */
export const ORG_TEMPLATE_LIMIT = 50;
/** The limits the server applies, for the editor to say before saving. */
export const ORG_TEMPLATE_FILES = BUNDLE_LIMITS.files;
export const ORG_TEMPLATE_FILE_KB = BUNDLE_LIMITS.fileBytes / 1024;
export const ORG_TEMPLATE_TOTAL_KB = BUNDLE_LIMITS.totalBytes / 1024;

export type OrgTemplateFile = { path: string; executable: boolean; content: string };

export const orgTemplateNameSchema = z
  .string()
  .trim()
  .min(1, "Give the template a name")
  .max(60, "Keep the name to 60 characters")
  .refine((v) => !/[\r\n\t<>]/.test(v) && !HIDDEN_CHARACTERS.test(v), "The name is one line of plain text, with no hidden characters")
  // One spelling per name: composed, and with single ordinary spaces, so two names that look the same are the same.
  .transform((v) => v.normalize("NFKC").replace(/\s+/g, " "));

export const orgTemplateIdSchema = z.string().regex(ORG_TEMPLATE_ID);

// Loose here on purpose: what a file may be is decided by one check, on the server, which answers
// with every problem in words. These bounds only keep a request from being absurd.
const fileSchema = z.object({ path: z.string().min(1).max(300), executable: z.boolean(), content: z.string().max(400_000) });
export const orgTemplateFilesSchema = z.array(fileSchema).min(1).max(200);

/** A template, or a bundle: a smaller one a template names in `uses` and that can be applied beside an agent's template. */
export const orgTemplateKindSchema = z.enum(["template", "bundle"]).default("template");
export type OrgTemplateKind = "template" | "bundle";
/** A bundle a template uses, as it was when the template was saved: pinned, so the template never changes. */
export type OrgTemplateUse = { name: string; id: string; hash: string; label: string; /** A newer bundle of this name exists now. */ newer?: boolean; /** The bundle it was pinned from was deleted since. */ gone?: boolean };
/** `versionOf`: for a bundle saved as a copy of another, that bundle. Only then may the two have the same `name:` in their files. */
export const checkOrgTemplateInputSchema = z.object({ files: orgTemplateFilesSchema, kind: orgTemplateKindSchema, versionOf: z.string().regex(/^org-[a-z0-9]{8,64}$/).optional() });
/** `fromCapture`: the captured draft this was, and the agent it came from, so that draft is not kept once it is saved. */
/** `pins`: for a template that uses bundles, the version of each that Check showed (bundle name to the hash of its files): that one is saved with the template, whatever is newest by then. */
export const saveOrgTemplateInputSchema = z.object({ name: orgTemplateNameSchema, kind: orgTemplateKindSchema, versionOf: z.string().regex(/^org-[a-z0-9]{8,64}$/).optional(), pins: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), z.string().regex(/^[a-f0-9]{64}$/)).optional(), files: orgTemplateFilesSchema, fromCapture: z.object({ vmId: z.string().min(1).max(64), id: z.string().min(8).max(64) }).optional() });
export const renameOrgTemplateInputSchema = z.object({ id: orgTemplateIdSchema, name: orgTemplateNameSchema });
export const orgTemplateInputSchema = z.object({ id: orgTemplateIdSchema });

export type OrgTemplateListItem = {
  id: string;
  kind: OrgTemplateKind;
  /** For a bundle: the name templates use it by (`uses: [bundles/<slug>]`). */
  slug: string | null;
  /** For a template: the bundles it uses, as pinned when it was saved. */
  uses: OrgTemplateUse[];
  /** For a bundle: the names of the templates that use it. */
  usedIn: string[];
  name: string;
  description: string | null;
  /** Names these exact files. Shown when the template is applied, and checked on the agent. */
  hash: string;
  steps: number;
  /** Steps that run a script on the agent. */
  runSteps: number;
  todo: number;
  /** Agents that have this template now. */
  usedBy: number;
  createdAt: string;
  createdBy: string | null;
};

export type OrgTemplateDetail = OrgTemplateListItem & { files: OrgTemplateFile[]; summary: SystemTemplate };

/** What the server found in a set of files: a template, or every problem in words. */
/** One version of a bundle, as a person tells it from another: its title, who saved it and when, and the hash of its files. */
export type BundleVersion = { name: string; id: string; hash: string; label: string; savedBy: string | null; savedAt: string };
export type OrgTemplateCheck =
  | {
      ok: true;
      hash: string;
      summary: SystemTemplate;
      /** For a bundle: the version it would become the newer version of (the same `name:` in its file). */
      versionOf?: BundleVersion;
      /** For a template that uses bundles: the version of each it would be saved with. Save sends these back. */
      pins?: BundleVersion[];
    }
  | { ok: false; problems: string[] };
export type OrgTemplateSaved = { ok: true; id: string } | { ok: false; problems: string[] };

/** A template an owner or admin can pick in the New agent dialog and in Apply a template. */
export type OrgTemplateChoice = { id: string; name: string; sub: string; hash: string; template: SystemTemplate; scriptFiles: string[]; kind?: OrgTemplateKind };

/** The first 12 characters of a hash, as it is shown. */
export const shortHash = (hash: string) => hash.slice(0, 12);

/** The files a new bundle starts from in the editor. */
export const BUNDLE_STARTER_FILES: OrgTemplateFile[] = [
  {
    path: "template.yaml",
    executable: false,
    content: `name:
description: What this adds to an agent.
steps:
  - id: tools
    title: Add the documentation tools
    openclaw.mcp:
      name: docs
      url: https://mcp.example.com/mcp
      transport: streamable-http
`,
  },
];

/** The files a new template starts from in the editor. */
export const STARTER_FILES: OrgTemplateFile[] = [
  {
    path: "template.yaml",
    executable: false,
    content: `name: my-template
description: What this agent is for.
todo:
  - { id: channel, title: Connect a channel, why: So its person can talk to it., go: connect-channel }
steps:
  - id: soul
    title: Write the agent's instructions
    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }
`,
  },
  { path: "files/SOUL.md", executable: false, content: "You are {{name}}, an assistant for {{note|your team}}.\n" },
];
