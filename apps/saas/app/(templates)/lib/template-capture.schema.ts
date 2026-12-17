import { z } from "zod";

/**
 * Save as template (docs/features/agent-templates.md): what an agent sends when an owner or admin
 * asked it to read its own setup, and what the console shows about it. Bounded here; what a
 * template may hold is decided later, by the same check as every saved template.
 */

// What the agent sends is a list of facts, never steps. Kept loose on purpose where a wrong entry
// should cost that entry and not the whole draft: each is checked one by one on receipt
// (template-capture.server.ts), which is the only place anything is decided.
const text = z.string().max(70_000);
const observed = z
  .object({
    files: z.array(z.object({ path: z.string().max(300), executable: z.boolean().optional(), content: text })).max(80).default([]),
    plugins: z.array(z.object({ id: z.string().max(120), package: z.string().max(200), enabled: z.boolean().optional() })).max(80).default([]),
    config: z.array(z.object({ path: z.string().max(120), value: z.unknown() })).max(40).default([]),
    // Scheduled jobs and MCP servers: loose here, each checked one by one when the draft is built.
    schedules: z.array(z.unknown()).max(200).default([]),
    mcpServers: z.array(z.unknown()).max(200).default([]),
    // Cut to size, not refused: a long list of what was left out must not cost the person the draft.
    leftOut: z
      .array(z.unknown())
      .max(2000)
      .default([])
      .transform((lines) => lines.filter((line): line is string => typeof line === "string").slice(0, 80).map((line) => line.slice(0, 400))),
  })
  // Anything else the agent sends (steps, a to-do list, settings) is seen here, named and not used.
  .passthrough();

export const captureBodySchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  /** The agent could not read its setup. */
  failed: z.boolean().optional(),
  observed: observed.optional(),
});
export type CaptureBody = z.output<typeof captureBodySchema>;
export type Observed = NonNullable<CaptureBody["observed"]>;

/** How long the agent has to send the draft, and how long a draft is kept for the person to open. */
export const CAPTURE_WAIT_MINUTES = 10;
export const CAPTURE_KEEP_MINUTES = 60;

export type CaptureView = {
  /** The person looking may save this agent as a template now. */
  can: boolean;
  /** Why not: the agent is not running, or its software cannot do it yet. */
  blocked: "not-running" | "old-software" | null;
  /**
   * `asked`: the agent is reading its setup. `ready`: a draft is waiting to be opened.
   * `failed`: the agent could not read it, did not answer in time, or what it sent could not be
   * made into a template (`problems` says why).
   */
  state: "none" | "asked" | "ready" | "failed";
  at: string | null;
  problems: string[];
  /** The agent's software also reads its scheduled jobs and its MCP servers. Older software names them as not read. */
  readsJobsAndServers?: boolean;
};

/** One agent in the "New template, from an agent" picker: its name and where Save as template stands for it. */
export type CaptureAgent = { vmId: string; name: string; capture: CaptureView };

/**
 * What the picker says about an agent, and whether it can be picked. An agent that is off or too
 * old cannot; one that is being read or has a draft waiting can, and opening it shows that.
 */
export function captureAgentRow(capture: CaptureView): { note: string | null; pick: boolean } {
  if (capture.state === "ready") return { note: "A draft of this agent is waiting", pick: true };
  if (capture.state === "asked") return { note: "Reading its setup now", pick: true };
  // Stopped, or still being created or started: all the picker knows is that it is not running now.
  if (capture.blocked === "not-running") return { note: "Not running: start it to read its setup", pick: false };
  if (capture.blocked === "old-software") return { note: "Its software is too old: update the agent first", pick: false };
  if (capture.state === "failed") return { note: "The last attempt produced no draft", pick: true };
  return { note: null, pick: true };
}

/** A draft, as it is kept with the agent and shown in the editor. */
export type CaptureDraft = {
  name: string;
  files: Array<{ path: string; executable: boolean; content: string }>;
  /** What ControlClaw left out, and why: its own findings. */
  leftOut: string[];
  /** What the agent says it did not read. The agent's words. */
  agentSays: string[];
  /** The files of the draft whose text was written on the agent. Not checked by ControlClaw beyond the secret check. */
  fromAgent: string[];
  /**
   * Plugins the agent says are installed, each with where it says the plugin comes from, in full.
   * The agent's word, and none is in the draft: a package is code, and ControlClaw vouches only for
   * the plugins it installs itself.
   */
  agentPlugins: Array<{ id: string; package: string }>;
  /**
   * The steps of the draft made from what the agent reported about its scheduled jobs and its MCP
   * servers: the step's id and one line on what it is. The agent's word: a job's message is text the
   * agent then follows, and a server is a command it runs or an address it takes tools from.
   */
  agentSteps?: Array<{ step: string; what: string }>;
  /** The settings steps of the draft whose value the agent reported: the path, and the value or what it adds. */
  agentSettings: Array<{ path: string; value: string }>;
  /** The agent's own template, when it has one: its scripts, lines, settings steps and to-do list are ControlClaw's copy. */
  base: { name: string; scripts: string[] } | null;
  /**
   * What a capture session added (docs/features/agent-templates.md, "Letting an AI write the
   * rest"): the steps and files a coding agent wrote on the agent. Not checked by ControlClaw
   * beyond the check every template passes. `holds` is the session's word on whether the step held
   * on the agent, null when it said nothing. `leftOut` is what ControlClaw did not take from it.
   */
  fromSession?: { files: string[]; steps: Array<{ step: string; kind: string; holds: boolean | null }>; leftOut: string[] };
};

/**
 * What a firewall sends when a person pressed Send on a capture session's Draft panel. Every part
 * of it was written on a box a coding agent had root on, so it is read as text from a stranger: a
 * strict form, nothing unknown, the sizes of a template. The organization is never in the body: it
 * is the one the firewall's own token belongs to.
 */
const SESSION_FILE = /^(template\.yaml|README\.md|(files|scripts)\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*)$/;
const sessionFile = z
  .object({
    path: z.string().max(200).regex(SESSION_FILE).refine((path) => !path.split("/").some((part) => part === "." || part === ".."), "not a path of a template"),
    executable: z.boolean(),
    content: z.string().refine((value) => Buffer.byteLength(value, "utf8") <= 64 * 1024, "too large"),
  })
  .strict();
export const CAPTURE_SESSION_BODY_BYTES = 256 * 1024 + 96 * 1024;
export const captureSessionBodySchema = z
  .object({
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
    vmId: z.string().min(1).max(100),
    /** Who pressed Send on the firewall's page. Kept only when that person is a member of the firewall's organization. */
    sentBy: z.string().min(1).max(100),
    /** Put this draft in the place of one that is waiting for the agent. Only when the person on the firewall's page said so. */
    replace: z.literal(true).optional(),
    pack: z
      .object({
        files: z
          .array(sessionFile)
          .min(1)
          .max(40)
          .refine((files) => files.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0) <= 256 * 1024, "too large in all")
          .refine((files) => files.some((f) => f.path === "template.yaml"), "no template.yaml"),
        held: z.array(z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), holds: z.boolean() }).strict()).max(300),
        at: z.string().datetime(),
      })
      .strict(),
  })
  .strict();
export type CaptureSessionBody = z.infer<typeof captureSessionBodySchema>;
export type CaptureSessionPack = { id: string; files: Array<{ path: string; executable: boolean; content: string }>; held: Array<{ id: string; holds: boolean }> };

export const captureInputSchema = z.object({ vmId: z.string().min(1) });
/** `replace`: a draft that is waiting may be dropped for a new one. */
export const captureStartInputSchema = z.object({ vmId: z.string().min(1), replace: z.boolean().optional() });

/** How often one agent may be asked: each ask costs it a dozen OpenClaw commands. */
export const CAPTURE_GAP_SECONDS = 60;
export const CAPTURES_PER_HOUR = 6;
