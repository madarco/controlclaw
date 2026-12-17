import { z } from "zod";
import type { BrainAgentView, BrainChangeView, BrainScopeId } from "@controlclaw/console-ui/lib/brain-view";
import { BRAIN_CHAT_MODELS } from "./brain-models";

/** The views the console and the firewall panel share (`packages/console-ui`). */
export type { BrainAgentView, BrainChangeView } from "@controlclaw/console-ui/lib/brain-view";

/**
 * The organization's brain in the console (docs/plans/gbrain.md §7). Browser-safe: the page, the
 * demo and the RPC all share these.
 */

export const brainSizeEnum = z.enum(["small", "standard", "large"]);
export type BrainSizeId = z.infer<typeof brainSizeEnum>;

export const brainCreateInput = z.object({
  size: brainSizeEnum,
  /**
   * In the 14-day free trial the brain is refused unless this is true: adding it ends the trial now
   * and charges the card on file for the plan, the agent and the brain (docs/features/billing.md).
   */
  endTrial: z
    .boolean()
    .optional()
    .describe("Only during the free trial: true ends the trial now and charges the card on file today for the Solo plan, the agent and the brain. Without it, creating the brain during the trial is refused."),
});
/** What ending the trial to add a brain of this size would charge (the confirmation dialog). */
export const brainTrialChargeInput = z.object({ size: brainSizeEnum });
export const brainCommandInput = z.object({ action: z.enum(["start", "stop", "restart"]) });
export type BrainAction = z.infer<typeof brainCommandInput>["action"];
/** The person types the brain's name, as they type an agent's to delete it. */
export const brainDeleteInput = z.object({
  confirmName: z.string().trim().min(1),
  /** Skip the final backup (backups off, or a brain that is not running). Asked for explicitly. */
  withoutBackup: z.boolean().optional(),
});

/** Which agents may use the brain (docs/plans/gbrain.md §5). */
export const brainScopeEnum = z.enum(["read", "read_write"]) satisfies z.ZodType<BrainScopeId>;
export type { BrainScopeId };
export const brainConnectInput = z.object({ agentVmId: z.string().min(1), scope: brainScopeEnum });
export const brainDisconnectInput = z.object({ agentVmId: z.string().min(1) });
export const brainChangeInput = z.object({ changeId: z.string().min(1) });
/** "Save what it learns automatically" for one agent (T-217). No code either way. */
export const brainCaptureInput = z.object({ agentVmId: z.string().min(1), enabled: z.boolean() });
/** The model for the brain's own calls (T-217). */
export const brainModelInput = z.object({ model: z.enum(BRAIN_CHAT_MODELS) });
/** The Overview's day boundaries are the reader's: an IANA zone from the browser. */
export const brainOverviewInput = z.object({ timeZone: z.string().max(64).regex(/^[A-Za-z0-9_+\-/]+$/).optional() });
export const brainConfirmInput = z.object({ changeId: z.string().min(1), code: z.string().trim().min(1).max(12) });

/**
 * Outside AI apps on the brain's own MCP address (T-219). The brain sends the browser to the
 * Connect page with the sign-in's id (`req`), its own hostname, and the app's name and site (shown
 * there; the firewall reads them from the brain for the code message).
 */
export const BRAIN_CLIENTS_FEATURE = "brain_clients";
const endDate = z
  .string()
  .datetime({ offset: true })
  .nullish()
  .describe("When the app's access ends (ISO time). Null or left out: no end date.");
export const brainClientRequestInput = z.object({
  req: z.string().min(16).max(64).regex(/^[A-Za-z0-9_-]+$/),
  brainHost: z.string().min(3).max(253).regex(/^[a-z0-9.-]+$/i),
  scope: brainScopeEnum,
  expiresAt: endDate,
});
export const brainClientChangeInput = z.object({
  clientId: z.string().min(1).max(64).describe("The app, from brain_apps"),
  scope: brainScopeEnum.describe("read: search and read only; read_write: also save"),
  expiresAt: endDate,
});
export const brainClientRemoveInput = z.object({ clientId: z.string().min(1).max(64).describe("The app, from brain_apps") });

/** One outside app on the brain, as the Agents tab lists it. */
export type BrainClientView = {
  id: string;
  /** The app's own name, as it registered with the brain. */
  name: string;
  /** Where it signs in from: a host (claude.ai) or a desktop app's scheme (cursor://). */
  site: string | null;
  scope: BrainScopeId;
  /** Who connected it; its calls show under them. */
  person: string | null;
  userId: string | null;
  /** `waiting` = its code has not been typed yet. */
  status: "connected" | "expired" | "waiting";
  accessExpiresAt: string | null;
  since: string;
  /** The newest call in the last 30 days, or null. */
  lastUsedAt: string | null;
};

/** A change still `queued` after this long says so on the page; it expires on its own later. */
export const BRAIN_CHANGE_STUCK_MS = 20_000;

/** A model the brain's own calls can run on, with what a night is expected to cost on it. */
export type BrainModelOption = { id: (typeof BRAIN_CHAT_MODELS)[number]; label: string; nightUsd: number };

/** What the box is doing, read off its `vm` row. */
export type BrainBoxStatus = "creating" | "initializing" | "running" | "starting" | "stopping" | "off" | "error" | "deleting" | "resizing";

export type BrainSizeOption = {
  id: BrainSizeId;
  label: string;
  ramGb: number;
  /** One line on what the size is for. */
  blurb: string;
  /** Whether the organization's plan allows it. */
  allowed: boolean;
};

export type BrainView = {
  /** The plan may add the brain (a paid extra). False → the page explains, and offers nothing to create. */
  entitled: boolean;
  /** The person may create, restart and delete it (owners and admins). */
  canManage: boolean;
  /**
   * The organization has a firewall to put the brain next to. A brain cannot exist without one: the
   * firewall opens its disk and carries its traffic.
   */
  hasFirewall: boolean;
  /**
   * In the 14-day free trial, which does not include the brain: creating it asks first, because it
   * ends the trial and charges the card on file. Null otherwise.
   */
  trial: null | { endsAt: string | null };
  sizes: BrainSizeOption[];
  brain: null | {
    id: string;
    name: string;
    size: BrainSizeId;
    createdAt: string;
    /** Null only for the moment between claiming the brain and its server existing. */
    box: null | {
      id: string;
      status: BrainBoxStatus;
      errorMessage: string | null;
      /** Ansible's progress while it is being set up (`vm.provision`). */
      setup: { stage: string; task: string | null; at: string } | null;
      /** GBrain's own service, asked live. Null when the box could not be reached (or is not up). */
      service: { active: boolean; status: string } | null;
      disk: "none" | "locked" | "unlocked";
      /** The brain serves its own pages (Pages, Lately, Ask, Import, Export): software with `brain_pages`. */
      pages: boolean;
    };
    /** The organization's agents and which of them may use the brain. */
    agents: BrainAgentView[];
    /** The model for the brain's own calls (nightly run, query expansion), and the choices. */
    model: (typeof BRAIN_CHAT_MODELS)[number];
    models: BrainModelOption[];
    /** Pages at the last count, which the night's estimate is for. Null before the first. */
    pageCount: number | null;
    /** Outside AI apps on the brain's MCP address (T-219). */
    clients: BrainClientView[];
    /** The address outside apps add (`https://<brain>/mcp`), or null while the brain cannot take them. */
    mcpUrl: string | null;
    /** The connection waiting on the firewall or a code, if any. One at a time per brain. */
    change: BrainChangeView | null;
  };
};
