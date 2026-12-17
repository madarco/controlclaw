import { z } from "zod";
import type { CaptureView } from "./template-capture.schema";
import type { OrgTemplateRuns } from "./system-templates";

/**
 * What an agent tells the console about applying its template, and what the console keeps and
 * shows. Metadata only: step ids, kinds, statuses and one of a fixed set of messages. Anything
 * else the box sends is dropped here, so no value or output from a box can reach a page this way.
 */

export const STEP_STATUSES = ["ok", "changed", "failed", "would-change", "unconfirmed"] as const;
export type TemplateStepStatus = (typeof STEP_STATUSES)[number];

/** The messages the runner's `--public` report uses (packages/templates/src/runner.ts). */
export const STEP_MESSAGES = ["holds", "kept as it is", "changed", "would change", "checked when applied", "an owner has to confirm", "does not hold", "has no conversation to deliver to", "could not be checked", "could not be applied", "applied, but it does not hold", "stopped"] as const;
const FALLBACK: Record<TemplateStepStatus, (typeof STEP_MESSAGES)[number]> = { ok: "holds", changed: "changed", failed: "could not be applied", "would-change": "would change", unconfirmed: "an owner has to confirm" };

const stepId = z.string().regex(/^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)?$/).max(130);
const reportedStep = z
  .object({ id: stepId, kind: z.string().regex(/^[a-z.]+$/).max(40), status: z.enum(STEP_STATUSES), message: z.string().max(200).optional() })
  .transform((s) => ({ id: s.id, kind: s.kind, status: s.status, message: (STEP_MESSAGES as readonly string[]).includes(s.message ?? "") ? (s.message as string) : FALLBACK[s.status] }));

const reportedNeed = z.object({ step: z.union([stepId, z.literal("")]), need: z.string().regex(/^[a-z]+:[A-Za-z0-9_.-]+$/).max(120) });

export const reportSchema = z.object({
  result: z.enum(["ok", "changed", "failed", "would-change"]),
  restart: z.enum(["not-needed", "done", "pending", "failed"]).optional(),
  steps: z.array(reportedStep).max(300),
  /** Steps whose script or files the agent took from its repair folder, not from the template. */
  repaired: z.array(stepId).max(300).optional(),
  /** The agent has a repair folder made from an earlier version of the template's files, and does not use it. */
  repairOutdated: z.boolean().optional(),
  // An entry that is not the right shape is dropped, not a reason to refuse the whole report: the
  // agent applies its template once and could never send it again.
  needs: z
    .array(z.unknown())
    .max(300)
    .default([])
    .transform((entries) => entries.flatMap((entry) => {
      const parsed = reportedNeed.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    })),
});

export const templateReportBodySchema = z.object({
  /**
   * `rerun`: only the steps an owner or admin asked for again, after the first run.
   * `preview`: a check of a template an owner or admin asked about, with nothing changed.
   */
  kind: z.enum(["run", "verify", "rerun", "preview", "repair"]),
  /** With `repair`: the Doctor session that repaired a step. Taken only for a repair this server knows of. */
  session: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/).optional(),
  /** The preview or apply request this answers. */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  template: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  /** The template is not on this agent's release. */
  missing: z.boolean().optional(),
  /** The runner printed nothing that could be read. */
  broken: z.boolean().optional(),
  /** With a run of an apply: the agent did nothing, because no confirmation code was given for it. */
  unconfirmed: z.boolean().optional(),
  report: reportSchema.optional(),
  /**
   * With a preview: for each file the template would keep as the agent has it, when that file was
   * last written and its size (`2026-10-01T10:00:00.000Z:412`). Nothing of the file itself.
   */
  kept: z.record(stepId, z.string().regex(/^[0-9TZ:.-]{1,48}$/)).optional().refine((kept) => !kept || Object.keys(kept).length <= 50, "too many"),
});
export type TemplateReportBody = z.output<typeof templateReportBodySchema>;

export type StoredStep = { id: string; kind: string; status: TemplateStepStatus; message: string };

/** `vm_config.metadata.templateRun`: how applying the template went. */
export type StoredTemplateRun = {
  template: string;
  at: string;
  /** `needs-code`: the agent was named this template when it was no longer new, and applies it only with a confirmation code. */
  state: "applied" | "missing" | "broken" | "needs-code";
  result: "ok" | "changed" | "failed" | null;
  restart: string | null;
  steps: StoredStep[];
  needs: Array<{ step: string; need: string }>;
};

/** What this server found for a settings step of a template that is being previewed. */
export type PreviewSettingState = "ok" | "change" | "not-yet" | "unchecked";

/**
 * `vm_config.metadata.templatePreview`. `steps` is what the agent said about the steps only it can
 * see, for display. `settings` is this server's own reading, and the only thing a grant is built from.
 */
export type StoredTemplatePreview = {
  requestId: string;
  template: string;
  at: string;
  state: "ok" | "missing" | "broken";
  /**
   * `kept`: the step holds because what the agent has was left as it is (a skill it changed).
   * `later`: a script step the agent did not check, because nobody has given a code yet.
   */
  steps: Array<{ id: string; status: "ok" | "would-change" | "failed"; kept?: true; later?: true; /** A job that is there and has no conversation to deliver to. */ noConversation?: true }>;
  settings: Record<string, PreviewSettingState>;
  /** When each kept file was last written, as the agent said with this answer. */
  kept?: Record<string, string>;
  /** The same, from the first look at this preview: a difference means the file was edited since. */
  baseline?: Record<string, string>;
  /** How many second looks this preview has had, and when the last was asked for. */
  looks?: number;
  lookedAt?: string;
};

/** `vm_config.metadata.templateVerify`: the last check of the applied template. */
/** The runner's word for a scheduled job that is there and whose answer OpenClaw does not deliver. */
export const NO_CONVERSATION = "has no conversation to deliver to";
/** `noConversation`: the failing steps whose reason is that their job has no conversation to deliver to. */
/** `vm_config.metadata.templateBundles[id]`: a bundle applied beside the agent's template. */
export type StoredAppliedBundle = {
  snapshot: import("./system-templates").TemplateSnapshot;
  run: StoredTemplateRun;
  verify?: StoredTemplateVerify;
  /** The settings steps this server made under the apply's grant. */
  settingsMade: string[];
  /** A later apply of this same version that the agent could not carry out: what is recorded above still stands. */
  againFailedAt?: string;
};

export type StoredTemplateVerify = { template: string; at: string; holds: number; total: number; failing: string[]; noConversation?: string[] };

/** `vm_config.metadata.templateRepaired`: steps a Doctor repair changed on this agent, so their scripts are not the template's. */
export type StoredTemplateRepaired = { template: string; sessionId: string; at: string; steps: string[] };

export type TemplateViewStep = {
  id: string;
  title: string;
  kind: string;
  /**
   * `waiting`: not reported yet. `not-run`: the run stopped before it. For ControlClaw settings
   * steps the console reads the setting itself: `changed-since` (it was set, and is different
   * now), `unchecked` (it could not be read just now), `not-yet` (nothing to set it on yet).
   */
  status: TemplateStepStatus | "waiting" | "not-run" | "changed-since" | "unchecked" | "not-yet";
  optional?: boolean;
  message: string | null;
};

export type TemplateTodoItem = {
  id: string;
  label: string;
  /** One line on why the template needs it. */
  why: string | null;
  /** The console page where it is done. Made by the console from a fixed list, never from the template's text. */
  href: string | null;
  required: boolean;
  done: boolean;
  /** The console cannot tell whether it is done, so an owner or admin marks it. */
  manual: boolean;
  /** The template's destination name (`connect-channel`, `add-secret`…); absent for the console's own items. */
  go?: string;
};

export const markTodoInputSchema = z.object({ vmId: z.string().min(1), todoId: z.string().min(1).max(200), done: z.boolean() });

/** What the console shows about an agent's template. */
export type ApplyCodeHow = "code" | "nobody" | "firewall-old" | "firewall-off";

/** Before Apply, on an agent that asks for a code: what pressing it will do, as the firewall last reported. */
export const APPLY_CODE_NOTE: Record<ApplyCodeHow, string> = {
  code: "Applying asks for a confirmation code, sent to you over your chat channel. With the right code the agent makes exactly these changes.",
  nobody: "Nobody in your organization is approved on a chat channel, so no confirmation code can be sent. The agent makes exactly these changes as soon as you press Apply. To get a code first, approve someone on the Channels page.",
  "firewall-old": "This agent applies a template only with a confirmation code, and your firewall’s software can’t send one yet. Update your firewall on the Firewall page first. Until then, Apply changes nothing.",
  "firewall-off": "This agent applies a template only with a confirmation code from your firewall, and your firewall is not responding. Check it on the Firewall page. Until it responds, Apply changes nothing.",
};

/** A bundle applied beside the agent's template, as the card shows it. */
export type AppliedBundleView = {
  id: string;
  name: string;
  /** `failed`: a step failed or no longer holds. `not-applied`: the agent could not get or run its files. */
  state: "applied" | "failed" | "not-applied";
  at: string;
  /** Applying it again later did not work (the agent could not get or run its files); what is shown is the earlier apply. */
  againFailedAt: string | null;
  steps: TemplateViewStep[];
  verify: { holds: number; total: number; at: string } | null;
  /** The organization has saved this bundle again since: a newer version can be applied. */
  newer: boolean;
};

export type AgentTemplateView = {
  /** `org`: one of the organization's own templates. */
  template: { id: string; name: string; org?: true } | null;
  note: string | null;
  /**
   * `none`: no template, or one with nothing to do. `waiting`: chosen, not reported yet.
   * `unsupported`: this agent's software cannot apply templates, or does not have this one.
   */
  state: "none" | "waiting" | "applied" | "failed" | "unsupported";
  /** Why `unsupported`: the agent's software predates templates, this release has no such template, or the run gave no report. */
  reason: "old-software" | "no-such-template" | "no-report" | "needs-code" | null;
  steps: TemplateViewStep[];
  /** What a person still has to do after the template is applied, done or not. */
  todo: TemplateTodoItem[];
  /** The person looking may tick off the items the console cannot check (owner or admin). */
  canMark: boolean;
  verify: { holds: number; total: number; at: string; failing: string[] } | null;
  appliedAt: string | null;
  /** Settings steps that were never confirmed: an owner or admin confirms them. */
  unconfirmed: string[];
  /** Settings steps that were set and are different now: an owner or admin can set them again. */
  changedSince: string[];
  /** Other steps that failed: an owner or admin can have the agent try them again. */
  failed: string[];
  /**
   * The step the run stopped at, for an owner or admin: Doctor can be asked to repair it. Null for
   * anyone else, when no step failed in the run, or when the failed step is a ControlClaw setting.
   */
  repair: { step: string; title: string } | null;
  /** Steps a Doctor repair changed on this agent: their scripts are not the template's. */
  repaired: string[];
  /** The person looking may confirm, set again and try again (owner or admin), the agent has applied its template, and no other template is being applied. */
  canConfirm: boolean;
  /** Asked for, and the agent has not done it yet. It asks every two minutes. */
  confirming: boolean;
  /**
   * The last time steps were asked for again, the agent could not run them: the files of the
   * version it applied could not be had any more. How many steps that was; null when it did not happen.
   */
  rerunFilesGone: number | null;
  /** The time zone the template's steps use, when one is in use. `UTC` when the console did not learn one. */
  timeZone: string | null;
  /** The person looking may apply a template to this agent now (owner or admin, agent running, software new enough). */
  canApply: boolean;
  /** Why not, for an owner or admin: said next to where the button would be. */
  applyBlocked: "old-software" | "not-running" | "busy" | null;
  /** The templates that can be applied, in the console's order. Empty for someone who may not apply. */
  /** `org`: one of the organization's own, with its version and the scripts its steps run, shown before a preview is asked for. */
  /** `bundle`: one of the organization's bundles. Applying it adds to the agent and leaves its template as it is. */
  choices: Array<{ id: string; name: string; sub: string; org?: OrgTemplateRuns; bundle?: true }>;
  /** The organization has templates of its own, and this agent's software cannot take one yet. */
  orgNeedsUpdate: boolean;
  /** The bundles applied to this agent beside its template, in the order they were applied. */
  bundles: AppliedBundleView[];
  /**
   * This agent applies a template only after a confirmation code, and its preview of one of the
   * organization's templates runs no script.
   */
  asksCode: boolean;
  /**
   * What pressing Apply will do about the code, as far as the console can tell from what the
   * firewall last reported. The firewall decides again when it is asked.
   * `code`: a code is sent. `nobody`: nobody is approved on a channel, so it applies with no code.
   * `firewall-old`: the firewall's software cannot send one, so nothing is applied until it is updated.
   * `firewall-off`: the firewall is not answering. Null on an agent that asks for no code.
   */
  codeHow: ApplyCodeHow | null;
  /** A preview that is waiting or has been answered, or an apply that is under way. */
  apply: TemplateApplyView | null;
  /** The template the agent had before this one. */
  previous: { name: string; until: string } | null;
  /** Save as template, for an owner or admin: whether it can be asked for, and where a draft stands. Null for anyone else. */
  capture: CaptureView | null;
};

export type { OrgTemplateRuns };

/** One step of a template as a preview shows it. */
export type TemplatePreviewStep = {
  id: string;
  title: string;
  kind: string;
  /**
   * `change`: applying would change it. `none`: it is already so. `kept`: a file the agent already
   * has, which is never overwritten. `later`: nothing to set it on yet. `unknown`: it could not be checked.
   */
  change: "change" | "none" | "kept" | "later" | "unknown";
  /** Plain words for the row. */
  says: string;
  /**
   * An MCP server step: what the server is, on the row itself. `runs` is the whole command line of
   * a server that runs a command on the agent; otherwise `address` is where the agent sends requests.
   */
  mcp?: { runs: string } | { address: string } | { managed: string };
  optional?: boolean;
  /** A kept file that was written on the agent since this preview was first shown. */
  edited?: boolean;
  /** A kept file the agent's Files page shows next to the template's text. */
  reviewable?: boolean;
};

/** A template that was asked about, or is being applied, on a running agent. */
export type TemplateApplyView = {
  requestId: string;
  template: { id: string; name: string };
  /** What is previewed or applied is a bundle: the agent's template stays as it is. */
  bundle: boolean;
  /**
   * For one of the organization's own templates: the hash that names its files, and its steps that
   * run a script on the agent, with the scripts' paths in the template. Null for a system template.
   */
  org: OrgTemplateRuns | null;
  /**
   * `previewing`: asked, the agent has not answered. `previewed`: the answer is here.
   * `unavailable`: no preview to show; `reason` says why. `applying`: confirmed, the agent is
   * applying it. `not-applied`: confirmed, and the agent never reported it within its time, or
   * refused it (`reason` `no-code`). `code`: Apply was pressed and a confirmation code is on its way
   * or waited for; the preview is shown with it.
   * Only `previewing`, `code` and `applying` are still moving; each ends by itself.
   */
  phase: "previewing" | "previewed" | "code" | "unavailable" | "applying" | "not-applied";
  /** The agent's release has no such template, its check printed nothing, or it did not answer in time; or it was given no confirmation code. */
  reason: "no-such-template" | "no-report" | "no-answer" | "no-code" | null;
  /** With `code`: where the confirmation code is. `sending`: the firewall has not said yet. */
  code: { id: string; state: "sending" | "waiting"; summary: string | null; sentVia: string | null; expiresAt: string | null; attemptsLeft: number | null; checking: boolean } | null;
  /** With `previewed`: why the last try to apply it did not go through. */
  codeError: string | null;
  /** With `applying`: it was applied with no confirmation code, and why. */
  noCode: "nobody" | "old-agent" | null;
  at: string;
  steps: TemplatePreviewStep[];
  wouldChange: number;
  /** Steps that could not be checked: the preview cannot say "nothing would change" about them. */
  unknown: number;
  /** What a person would still have to do afterwards, and whether it is done already. */
  todo: Array<{ id: string; label: string; why: string | null; done: boolean }>;
  /** Applying it is worth offering: something would change, or it is another template than the agent has. */
  worthApplying: boolean;
  /** The agent's Files page can show each kept file next to the template's text (its software has the review). */
  review: boolean;
  /** The agent is being asked again when the kept files were last written. What is shown stays until it answers. */
  rechecking: boolean;
  /** Another look can still be asked for (a preview gets a few). */
  canRecheck: boolean;
};

/** The apply fields of a view for someone who cannot apply, and for a view made up before the agent has answered. */
export const NO_APPLY = { canApply: false, applyBlocked: null, choices: [], orgNeedsUpdate: false, bundles: [] as AppliedBundleView[], asksCode: false, codeHow: null, apply: null, previous: null, capture: null } satisfies Partial<AgentTemplateView>;

export const rerunTemplateInputSchema = z.object({ vmId: z.string().min(1), what: z.enum(["confirm", "set-again", "try-again"]) });

/** An IANA time zone name, as a browser reports it. Checked against what this runtime knows. */
export const timeZoneSchema = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9_+\-/]+$/)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, "Not a time zone");

export const agentTemplateInputSchema = z.object({ vmId: z.string().min(1) });

/** The note a person writes when creating an agent: one line. */
export const agentNoteSchema = z
  .string()
  .trim()
  .max(200, "Keep the note to 200 characters")
  // Also the line breaks that are not \n: next line (U+0085) and the two Unicode separators.
  .refine((v) => !/[\r\n\u0085\u2028\u2029]/.test(v), "The note is one line");

export const previewTemplateInputSchema = z.object({ vmId: z.string().min(1), template: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), timeZone: timeZoneSchema.optional() });
export const applyTemplateInputSchema = z.object({ vmId: z.string().min(1), requestId: z.string().min(8).max(64), timeZone: timeZoneSchema.optional() });
export const catalogTemplateInputSchema = z.object({ template: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) });
export const confirmTemplateCodeInputSchema = z.object({ vmId: z.string().min(1), code: z.string().trim().min(4).max(64) });
