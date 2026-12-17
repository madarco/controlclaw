import { pgTable, text, timestamp, integer, pgEnum, boolean, uniqueIndex, jsonb, index } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { dockerHost } from "./docker-host";
import { relations, sql } from "drizzle-orm";
import type { SealedPassphrase } from "@controlclaw/backup-envelope";
import type { VmUpdateProgress, VmSoftware, VmAnsibleSource } from "@controlclaw/console-ui/lib/vm-states";

export type { VmUpdateProgress, VmSoftware, VmAnsibleSource };

/**
 * `adopted`: a box the console did not create (docs/plans/byoc.md). What it can do is decided by
 * `vm.adoption.level`, not by this value: see `app/(vm)/lib/adopted.ts`.
 * `docker`: a box the console created as a container on one of its Docker hosts, built by the same
 * Ansible role (docs/plans/docker-provider.md). `vm.docker` says where.
 */
/** Why an agent's egress lock is pending (`VmDocker.egressPendingWhy`). */
export type VmDockerPendingWhy = "unreachable" | "stop_failed";

/**
 * Where a box in Docker is (docs/plans/docker-provider.md §3.3). Names and addresses the console
 * chose; the container's id is read back, never trusted for deletes (labels are).
 */
export type VmDocker = {
  /** The container's name, `cc-<install8>-<handle>`. */
  container: string;
  /** The container's id, once created. */
  containerId?: string | null;
  /** The organization's networks on that host. */
  agentsNetwork: string;
  outsideNetwork: string;
  /** This box's address on `agents` (its private IP, as the firewall sees it). */
  ip: string;
  /** A firewall's address on `outside`. */
  outsideIp?: string | null;
  /** The subnets of an organization's networks (on the firewall's row). */
  subnets?: { agents: string; outside: string } | null;
  /** The memory limit, in MB. */
  memoryMb: number;
  /** The CPU limit (`--cpus`) an agent was given at create or at its last memory change. Absent on an older row. */
  cpus?: number;
  /** `--privileged`, for Docker inside the agent: only by a person. */
  dockerInside?: boolean;
  /** The image the container was created from. */
  image: string;
  /**
   * The box calls the console back on its private name through the console relay (a console with
   * nothing public, docs/features/docker-agents.md). Set on the firewall's row and on each agent's;
   * an organization's agents follow its firewall.
   */
  privateCallback?: boolean;
  /** When the certificate for the box's `.localhost` pages ends (Agents' pages: This machine only). */
  pagesCertNotAfter?: string | null;
  /**
   * An agent's egress was locked: `outside` disconnected, its only way out the firewall. Set after a
   * successful disconnect; the poll and the sweep then make no Docker call for it. Docker does not
   * reattach a network on start or restart, so it stays true.
   */
  egressLocked?: boolean;
  /** Its first boot ran out of time: Start refuses it (it could not finish with its egress locked). */
  firstBootFailed?: boolean;
  /**
   * Since when its egress should be locked and could not be, because its host does not answer
   * (ISO time). Opens the `docker_egress_unlocked` Problem; cleared when the lock takes.
   */
  egressPendingSince?: string;
  /** Why it is pending: its host does not answer, or answers and the stop did not take. */
  egressPendingWhy?: VmDockerPendingWhy;
};

export const vmProviderEnum = pgEnum("vm_provider", ["hetzner", "aws", "adopted", "docker"]);
/**
 * The Hetzner server's lifecycle, as the control plane records it.
 *
 * `resizing` is the one that is not a provider state: Hetzner has no such status, and during a
 * resize the server really is `off` for a few minutes and then `running` again. It is here because
 * the difference matters to the person looking at the card — a box that is off because somebody
 * paused it and a box that is off because we are in the middle of changing its memory want opposite
 * sentences and opposite buttons. See `app/(vm)/lib/resize.server.ts`.
 */
export const vmStatusEnum = pgEnum("vm_status", ["creating", "running", "initializing", "starting", "stopping", "off", "deleting", "error", "resizing"]);
/**
 * The coarse region. Older and blunter than `internal_zone`, which holds the actual Hetzner
 * location (`nbg1`, `ash`, …) and is what placement is decided by — see `box-sizes.ts`. This column
 * survives because plenty of copy and a few admin filters still group by region.
 */
export const vmZoneEnum = pgEnum("vm_zone", ["eu", "usa", "apac"]);
/**
 * Every Hetzner server type the size catalogue can resolve to. A size is a RAM tier with several
 * candidate types (the `cx` line is eu-central only; the two `cpx` halves are stocked in opposite
 * places), so this list is the union of `ALL_CANDIDATE_TYPES` in `app/(vm)/lib/box-sizes.ts` and
 * has to grow with it.
 */
export const vmServerTypeEnum = pgEnum("vm_server_type", [
  "cx23",
  "cx33",
  "cx43",
  "cpx21",
  "cpx22",
  "cpx31",
  "cpx32",
  "cpx41",
  "cpx42",
]);
// "openclaw" = agent zone (default); "mitm" = secret zone (egress proxy + secret store);
// "gbrain" = the organization's shared GBrain (docs/plans/gbrain.md), a partner of the firewall.
export const vmRoleEnum = pgEnum("vm_role", ["openclaw", "mitm", "gbrain"]);
export type VmRole = (typeof vmRoleEnum.enumValues)[number];

/**
 * Whether this box's encrypted container is open (`docs/plans/disk-encryption.md`).
 *
 * `none` is a box with no container at all — every box built before T-58, and every unsecured
 * development box, which is deliberately not encrypted because it has no partner to open it.
 * `locked` is a box that is up and waiting: either for a partner to come back, or for its owner's
 * recovery key. It is a state, not an error.
 */
export const vmDiskStateEnum = pgEnum("vm_disk_state", ["none", "locked", "unlocked"]);

/**
 * What cloud-init reported while provisioning the box (see `POST /api/vm-agent/provision`):
 * `started` when Ansible begins, `running` every ~30s with the current task, `done` / `failed`
 * with the exit code and the last log lines. Null for boxes provisioned before this existed.
 */
export type VmProvisionReport = {
  stage: "started" | "running" | "done" | "failed";
  at: string;
  task?: string;
  rc?: number;
  tail?: string[];
};

/**
 * Why a box is stopped (docs/features/stop-reasons.md): written where the stop is made, before the
 * power-off, and cleared where it is started again. `layer` says what was stopped: the server
 * (powered off at Hetzner) or only OpenClaw on a running server. `unexpected` is the console's own
 * finding: a server that is off and nobody here stopped it. The emergency stop keeps its own state
 * (`agent_kill_switch`), which the card reads first.
 */
export const STOP_REASON_KINDS = [
  "person",
  "agent",
  "admin",
  "plan_ended",
  "suspended",
  "banned",
  "snapshot",
  "doctor",
  "unexpected",
] as const;
export type VmStopReasonKind = (typeof STOP_REASON_KINDS)[number];
export type VmStopReason = {
  kind: VmStopReasonKind;
  layer: "server" | "openclaw";
  /** ISO time of the stop, or of when the console found it. */
  at: string;
  /** Who: a person (name at the time), or the agent that stopped itself. */
  by?: { userId?: string; name?: string; vmId?: string };
  note?: string;
  /** `unexpected` only: Hetzner recorded a power-off or shutdown (`provider`), or none (`inside`: shut down from inside the server). */
  how?: "provider" | "inside";
};

/**
 * What a firewall box last said about updating itself, mirrored from its heartbeat.
 *
 * Stored rather than read on demand because the control plane cannot call in to a mitm box the
 * way it calls `GET /update` on an agent: `callVmAgent` needs a hostname and a firewall has none.
 * The box also goes quiet for minutes in the middle of a run, which is exactly when someone is
 * watching. Null on agent rows and on a firewall running an agent build that predates this.
 */
export type VmUpdateState = {
  /** The box advertised `self_update`, i.e. it has an update pin on disk. */
  supported: boolean;
  /**
   * The box advertised `update_all`, i.e. it can hold one confirmation code for a whole batch
   * (T-100). Optional because it is absent on every row written before this existed, and a missing
   * flag must read as "cannot", not as "can": the console hides "Update everything" rather than
   * offering a button whose first command comes back as an unknown action.
   */
  updateAll?: boolean;
  autoUpdate?: boolean;
  /**
   * The box advertised `templates_code`: it holds the confirmation code for applying a template to
   * a running agent (docs/features/agent-templates.md). Kept here because this is where the
   * heartbeat's feature list lands; missing reads as "cannot".
   */
  applyCode?: boolean;
  /**
   * The box advertised `skills_apply`: it reads what an agent says about a skill and sends the code for
   * installing one on agents that already run (docs/features/skills.md). Missing reads as "cannot".
   */
  skillsApply?: boolean;
  /** The box advertised `notes_apply`: the same for a set of shared notes (docs/features/shared-notes.md). */
  notesApply?: boolean;
  /** The box advertised `apply_overwrite`: its message says when an install overwrites a copy an agent changed, and it gives the ticket for that. */
  applyOverwrite?: boolean;
  /**
   * The box advertised `template_check_v1`: a person can have an agent tested after a template was
   * applied (docs/features/agent-templates.md, "Testing an agent"). Missing reads as "cannot".
   */
  templateCheck?: boolean;
  /**
   * The box advertised `bound_tokens`: each token it signs for an agent is for one request
   * (docs/infrastructure.md, "Firewall tokens"). An agent that has seen one takes no other, so a
   * firewall without this cannot call such an agent. Missing reads as "does not".
   */
  boundTokens?: boolean;
  /**
   * The box advertised `update_tofu`: while nobody gets confirmation codes, an update of the firewall
   * itself, a batch that includes it and the nightly grant apply on first use, as an agent update
   * does (docs/features/auto-updates.md). An older build refuses them. Missing reads as "refuses".
   */
  updateTofu?: boolean;
  /**
   * The box advertised `adopted_update_code`: a firewall the organization runs (BYOC) sends a
   * confirmation code before it updates itself or an agent it paired (`adopted-update.*`,
   * docs/features/byoc.md). An older firewall (Rust 1.10.0 and before) started those updates with no code; the console
   * refuses Update on it and says to update the firewall on its machine first.
   */
  adoptedUpdateCode?: boolean;
  /**
   * The box advertised `auto_approve`: it keeps and checks the Auto approve rules itself, and the
   * console reads and changes them through it (docs/features/security-rules.md). Missing reads as
   * "the console keeps them" (`evaluateRules`).
   */
  autoApprove?: boolean;
  /**
   * The box advertised `tailnet_serve`: it joins its agents, and itself, to the owner's tailnet with
   * Tailscale Serve for their pages (docs/features/tailscale.md, "Remote access to a console on one
   * machine"). Missing reads as "cannot": the console then offers no agent on the tailnet.
   */
  tailnetServe?: boolean;
  /** How many Auto approve rules the firewall has on, and how many of them ask (absent on older ones). */
  autoApproveRules?: { rules: number; ask: number; version?: number } | null;
  autoUpdateConfirmedAt?: string | null;
  progress: VmUpdateProgress | null;
  /** When the box last said so. */
  at: string;
};

/**
 * One browser the org's firewall has enrolled (browser-enrollment.md §4), as its heartbeat reports
 * it. The firewall's word: the cookie never leaves the browser and its hash never leaves the box.
 * `email` is what the control plane said when the browser was enrolled, shown as such.
 */
export type VmAccessDevice = {
  deviceId: string;
  userId: string;
  email: string | null;
  label: string;
  via: "code" | "tofu";
  createdAt: string;
  lastUsedAt: string;
  listed: boolean;
};

/**
 * What the firewall last said about Opens (mitm rows only), from the heartbeat's `access` section.
 * `open` is whether it takes `/__cc/open` at all (`open_v1`). Null on a firewall that has never
 * reported it, which is every firewall built before PR 1 of the plan.
 */
export type VmAccessState = {
  at: string;
  open: boolean;
  /** Its tickets can carry `next: "logs"` (`open_logs`). Absent on a firewall older than PR 4. */
  logs?: boolean;
  /** Its tickets can carry `next: "whatsapp"` (`open_whatsapp`). Absent on a firewall older than PR 6. */
  whatsapp?: boolean;
  meetings?: boolean;
  /** Its tickets can carry `next: "phone"`, the call history on the box (`open_phone`). */
  phone?: boolean;
  doctor?: boolean;
  doctorChat?: boolean;
  /** It runs Team chat and takes `next: "team-chat"` (`team_chat`). Absent on an older firewall. */
  teamChat?: boolean;
  /** It keeps website logins and takes `next: "logins"` (`logins`). Absent on an older firewall. */
  logins?: boolean;
  /**
   * The firewall serves the control-plane MCP gate agents call (docs/plans/controlplane-mcp.md §5).
   * Until it says so, the console greys out ControlClaw tools for agents and the endpoint refuses it.
   */
  controlplaneMcp?: boolean;
  /** The firewall serves the organization's MCP servers (`mcp_servers`, docs/plans/mcp-servers.md). Missing reads as "does not". */
  mcpServers?: boolean;
  /** It accepts any speech model of a known family (`speech_families`, gpt-live plan D14). Absent on an older firewall. */
  speechFamilies?: boolean;
  /** Meetings and phone settings carry wake words (`speech_wake`, gpt-live plan D4). */
  speechWake?: boolean;
  /** Meetings settings carry automatic joining and the firewall checks it on each join (`meetings_autojoin`). */
  meetingsAutoJoin?: boolean;
  /** A wake-mode meeting on gpt-live may open a voice session per request (`speech_wake_sessions`, D7). */
  speechWakeSessions?: boolean;
  /** Meetings settings carry the after-meeting switch (`meeting_followup`, docs/plans/meetpost.md). */
  meetingFollowUp?: boolean;
  /** A meetings change may carry new meeting instructions, written on the agent after a code (`meeting_instructions`, console-v3 unit 11). */
  meetingInstructions?: boolean;
  /** Meeting settings carry `always` and `reminders` (`speech_always`, meet-always-listening.md). */
  speechAlways?: boolean;
  /** Meeting settings carry `fullAgent`, confirmed with a code (`meeting_full_agent`, docs/plans/meeting-full-agent.md). */
  meetingFullAgent?: boolean;
  /** Meeting settings carry `present`, confirmed with a code (`meeting_present`, docs/plans/meeting-present.md). */
  meetingPresent?: boolean;
  /** Meeting settings carry `consultModel` (`meeting_consult_model`, docs/plans/meeting-model.md). */
  meetingConsultModel?: boolean;
  /** The assigned phone number's speech, wake words and limits change in one save (`phone_voice_edit`, T-phonevoice). */
  phoneVoiceEdit?: boolean;
  /** It serves the AI review history and takes `next: "ai-review"` (`ai_review_history`). */
  aiReview?: boolean;
  /** It runs AI Log Review apart from the per-request AI (`ai_log_review`, docs/plans/ai-log-review-split.md). */
  aiLogReview?: boolean;
  /** The firewall makes an AI Log Review investigation's model calls (`ai_relay`, docs/plans/ai-log-review-agent.md). */
  aiRelay?: boolean;
  /** It serves its own Logs page and takes `next: "firewall-logs"` (`open_fw_logs`, T-148). */
  firewallLogs?: boolean;
  /** It serves its own Content rules page and takes `next: "content-rules"` (`open_fw_content_rules`, T-152). */
  contentRules?: boolean;
  /** The firewall serves its own Doctor start page (`doctor_start`, docs/plans/doctor-rescue.md). */
  doctorStart?: boolean;
  /** Doctor can repair the firewall itself (`doctor_firewall_v1`, docs/plans/doctor-rescue.md Phase 2). */
  doctorFirewall?: boolean;
  /** Doctor can repair one failed step of an agent's template (`template_repair`, docs/plans/template-ai-sessions.md). */
  templateRepair?: boolean;
  /** A Doctor session can read an agent and write a template of it (`template_capture`, docs/plans/template-ai-sessions.md). */
  templateCapture?: boolean;
  /** Doctor sessions about an AI Log Review finding (`doctor_finding`, docs/plans/finding-investigation-chat.md). */
  doctorFinding?: boolean;
  /** Such a session takes the person's question (`doctor_finding_question`). */
  doctorFindingQuestion?: boolean;
  /** Doctor (and the template check) run with an AI Gateway key (`doctor_gateway_key`); an older firewall refuses one. */
  doctorGatewayKey?: boolean;
  origin: string | null;
  freeWindow: boolean;
  pending: { vmId: string; expiresAt: string } | null;
  devices: VmAccessDevice[];
  deviceCount: number;
};

/**
 * Encrypted stores a firewall said it could not decrypt, as of its last heartbeat (T-53).
 *
 * The stores are sealed under the box key. One that will not open now starts empty rather than
 * taking its feature down, which means the control plane cannot tell "this organization holds no
 * Drive folders" from "this box cannot read the file its Drive folders are in" — and the second is
 * a firewall that has to be rebuilt. The box reports it on every beat and this is where it lands,
 * so the Firewall page can say which store and since when.
 *
 * Null on a box that has never reported it, which is every box built before the feature. An empty
 * array is a box saying all of its stores opened, which is the ordinary case.
 */
export type VmStoreHealth = { store: string; error: string; at: string }[];

/**
 * Who this firewall will send a six-digit confirmation code to, and who its agents say OpenClaw
 * will talk to but nobody has confirmed (T-83). From the firewall's heartbeat, mitm rows only.
 *
 * Two lists, and they must stay two. `approved` is the firewall's own: these people, and nobody
 * else, can confirm a change. `allowed` is what the agent boxes read out of OpenClaw's DM allow
 * list — and an agent box is untrusted, so a compromised agent could put an attacker there. The
 * console offers each one as something an owner may add; adding is itself a firewall change under
 * the normal consent rule. See `docs/security-design.md`.
 *
 * `approved: []` is meaningful and is the state the Firewall page exists to show: an organization
 * that cannot confirm anything. `allowed` is undefined until the firewall has managed to read a
 * box, which is not the same as there being nobody to add.
 *
 * Null on a box that has never reported it — every firewall built before the feature.
 */
export type VmCodeRecipient = {
  connectionId: string;
  type: string;
  connectionLabel: string | null;
  senderId: string;
  senderLabel: string | null;
  at: string | null;
  vmId: string | null;
  agentName: string | null;
};
export type VmCodeRecipients = {
  approved: VmCodeRecipient[];
  allowed?: VmCodeRecipient[];
  /** Why `allowed` is short, when a box could not be read. */
  allowedError?: { busy: boolean; message: string };
  /** When this was reported, so the console can say how fresh the agents' half is. */
  at: string;
  /**
   * Codes out with Telegram buttons (docs/plans/channel-approval-buttons.md). `code` is there only
   * after the right number was tapped, for the open code dialog to type in. Never sent to a page
   * whole: `app/(mitm)/lib/code-tap.server.ts` hands out one change's entry.
   */
  taps?: VmCodeTap[];
};
export type VmCodeTap = {
  changeId: string;
  number: string;
  state: "open" | "approved" | "refused" | "cancelled";
  expiresAt: string;
  code?: string;
};

/**
 * When the firewall last reached each of its agents (mitm rows only; docs/plans/health-check.md).
 * Keyed by the agent's vm id. Times are ISO strings; `error` is a fixed reason code.
 */
export type VmAgentReach = {
  ok: boolean;
  at: string;
  lastOkAt: string | null;
  /** When the current run of failures began. Absent from a firewall older than the field. */
  downSince?: string | null;
  error: "timeout" | "refused" | "dns" | "tls" | "service_down" | "error" | null;
};
export type VmAgentsReach = {
  at: string;
  agents: Record<string, VmAgentReach>;
  /** Agents whose Doctor key the firewall installed (doctor-key.ts). Absent from a firewall older than the field. */
  doctorKeys?: string[];
  /**
   * Agents whose address in the control plane's list is not the one the firewall pinned at first
   * sight, as of the last reach round. Absent when there is none.
   */
  moved?: Record<string, { pinned: string; now: string }>;
};

/** How an adopted agent paired with its firewall (the CLI's capture mode). */
export type AdoptionMode = "docker" | "host" | "remote" | "proxy";

/**
 * What stops an agent from going around the firewall (docs/plans/byoc.md §4). An adopted box has
 * what its pairing mode gives.
 */
export type AdoptionEgress = "docker-network" | "capture" | "proxy-only";

/**
 * A machine the organization runs: its last answer to an update. The firewall's comes as
 * `adopted.updated:<version>` on its beat; an agent's in its `/status` (`update`), read through
 * `agent.call status`. `version` is the release it was asked for.
 */
export type AdoptedLastUpdate = {
  version: string | null;
  ok: boolean;
  message: string | null;
  at: string;
  /**
   * What the host's update did (`data.outcome` on `adopted.updated:<version>`, a firewall from 0.15.1
   * on; PR 888): `installed`, `current` (on that release already) or `failed`. Absent from an older
   * firewall and from an agent's `/status`: then read from `ok` and an "Already on" message.
   */
  outcome?: "installed" | "current" | "failed";
};

/**
 * A box the console did not create (`provider = 'adopted'`). Null on every created box.
 * `level`: `limited` runs the vm-agent in unmanaged mode next to an OpenClaw installed another way;
 * `full` (not built yet) is a machine built by our Ansible role.
 */
export type VmAdoption = {
  level: "limited" | "full";
  mode?: AdoptionMode;
  egress?: AdoptionEgress;
  install?: "docker" | "host";
  os?: string;
  arch?: string;
  hostname?: string;
  /** The address the adoption request (a firewall) or the pairing (an agent) came from. */
  seenFrom?: string;
  /** False when `seenFrom` came from a header the console cannot check (off Vercel, `x-forwarded-for`). */
  seenFromTrusted?: boolean;
  /** sha256 of the box's public key (DER), hex, as the CLI prints it. */
  fingerprint?: string;
  /** A firewall only: when an owner or admin said "This is my machine". Until then it gets nothing. */
  confirmedAt?: string;
  confirmedBy?: string;
  /** A firewall that was standalone: whether it said so, and when its rules were imported. */
  standalone?: boolean;
  importedAt?: string;
  /**
   * The release it runs. A firewall: from every beat (`adopted.version`). An agent: the release its
   * last successful update named, since its `/status` does not say (null until it has updated once).
   */
  version?: string;
  /** A firewall: whether its host has the update unit (the beat's `adopted`). */
  updater?: boolean;
  /** An agent: the OpenClaw version its `/status` reports (`install.version`). */
  openclaw?: string;
  /** The machine's last answer to an update. */
  lastUpdate?: AdoptedLastUpdate;
  /** A firewall: the release its host's last successful update answer named. A later failure keeps it. */
  answeredRelease?: string;
  /** An agent: the firewall this row was handed to with `agents.pair-code`, and when the code expires. */
  pairingFirewallId?: string;
  pairingExpiresAt?: string;
  pairedAt?: string;
  /** An agent: its pairing code, encrypted, until the dialog shows it once; then when it was shown. */
  pairingCode?: { ciphertext: string; iv: string; authTag: string; expiresAt: string | null };
  pairingCodeShownAt?: string;
  /** An agent: the `agents.pair-code` command whose code is the one to keep (a later one replaces it). */
  pairingCommandId?: string;
  /**
   * A firewall: agents it paired itself (`origin: firewall`), as its beats sent them before it was
   * confirmed; added on confirmation, within the plan's limit.
   */
  pendingPaired?: Array<{ vm_id: string; public_key: string; agent_addr?: string | null; private_ip?: string | null; mode?: AdoptionMode | null; paired_at?: number | null; name?: string | null }>;
  /**
   * A firewall: agents it paired itself beyond the plan's included ones, waiting for an owner or
   * admin to add them (a new line on the bill), and the ids they said yes to.
   */
  waitingPaired?: Array<{ vm_id: string; public_key: string; agent_addr?: string | null; private_ip?: string | null; mode?: AdoptionMode | null; paired_at?: number | null }>;
  approvedPaired?: string[];
  /** A firewall: how many agents it paired itself were not added because of the plan's limit, and when. */
  notAdded?: { count: number; at: string };
  /** A firewall: when the console sent `adopted.imported`. */
  importAckedAt?: string;
  /** A firewall that was standalone: its rules as its beats sent them before it was confirmed. */
  pendingImport?: { rules: Array<Record<string, unknown> & { name: string; match_domain: string; effect: "allow" | "block" | "require_permission" | "tunnel" }> };
  /** An agent: what the firewall said at its last `agent.call status`. */
  lastStatus?: { at: string; state: string | null };
  /**
   * An agent: why the console's Update cannot reach it, when it cannot (F1): it does not report to
   * the console (paired without `--console`), its machine has no update unit, or the unit does not
   * know which vm-agent release runs there. Cleared by a status that says it is fixed, or an update
   * that went through.
   */
  updateBlocked?: AgentUpdateBlock | null;
  /**
   * An agent: when its firewall stopped listing it as paired (disconnected on its machine, or paired
   * again under a new id), and the new id its machine paired as, when one is seen (F3).
   */
  unpairedAt?: string;
  replacedBy?: string | null;
  /**
   * How `replacedBy` was found: at the same address (its machine, paired again), or the only agent
   * paired since (maybe another machine's: the page says so, review N4). Absent on rows marked before.
   */
  replacedHow?: "address" | "only-new" | null;
  /** An agent: when its firewall's list first left it out; marked unpaired a minute later (F3). */
  missingSince?: string;
};

/** Why an adopted agent cannot be updated from the console (`VmAdoption.updateBlocked`). */
export type AgentUpdateBlock = "not-reporting" | "no-unit" | "not-recorded";

export const vm = pgTable("vm", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /**
   * The domain the box's public hostname lives under, without a leading dot: the hostname is
   * `<name>.<domainSuffix>` (see `agentHostname`). Set once at create time from
   * `NEXT_PUBLIC_VM_DOMAIN_SUFFIX` and never changed, because a box's certificate, bookmarks,
   * channel webhooks and OAuth callbacks all carry the name it was born with. Rows from before
   * T-105 read `vm.controlclaw.com`, which is what the column default backfilled.
   */
  domainSuffix: text("domain_suffix").notNull().default("vm.controlclaw.com"),
  // A claimed pool box keeps its pre-issued certificate for console/API transport.
  transportName: text("transport_name"),
  handleCertificateReadyAt: timestamp("handle_certificate_ready_at"),
  provider: vmProviderEnum("provider").notNull(),
  status: vmStatusEnum("status").notNull(),
  // Why it is stopped, while it is (VmStopReason). Null on a running box and on a box stopped
  // before this existed.
  stopReason: jsonb("stop_reason").$type<VmStopReason>(),
  role: vmRoleEnum("role").notNull().default("openclaw"),
  // "secured" boxes get the full two-box egress topology + encryption + pinned ansible;
  // "false" = a dev/unsecured box (no security guarantee — must be surfaced to the user).
  secured: boolean("secured").notNull().default(true),
  // What cloud-init pulled the box's Ansible from (see VmAnsibleSource above). A non-production
  // repo here is what makes a pair "dev-secured" everywhere it is shown.
  ansibleSource: jsonb("ansible_source").$type<VmAnsibleSource>(),
  // Null on an adopted box: we do not know or bill its size.
  ramGb: integer("ram_gb"),
  /**
   * The box's REAL primary disk, in GB, as Hetzner reports it (`server.primary_disk_size`) — not
   * the nominal disk of `server_type`, because after a resize the two differ on purpose.
   *
   * A resize sets `upgrade_disk: false`, so the disk keeps the size it was created at while the
   * type around it changes. A `cx33` box that becomes `cx43` still has 80 GB, not the 160 GB the
   * `cx43` row in the catalogue advertises. That number is also what decides whether the box can be
   * resized at all — Hetzner only migrates to a type whose disk is at least as big — so it has to be
   * the measured one and not a lookup.
   *
   * Null on every row written before this column existed; filled from the live server the first
   * time somebody opens the resize dialog, and after every resize.
   */
  diskGb: integer("disk_gb"),
  zone: vmZoneEnum("zone"),
  internalZone: text("internal_zone"),
  serverType: vmServerTypeEnum("server_type"),
  hetznerServerId: integer("hetzner_server_id"),
  hetznerVolumeId: integer("hetzner_volume_id"),
  hetznerNetworkId: integer("hetzner_network_id"),
  // Egress-lockdown firewall applied to a secured OpenClaw box on /ready (replaces the
  // default allow-all firewall). Tracked so deleteVm can clean it up (no orphaned firewall).
  hetznerFirewallId: integer("hetzner_firewall_id"),
  ipv4: text("ipv4"),
  privateIp: text("private_ip"),
  /** An adopted agent: `ip:port` where its firewall calls its vm-agent (pairing's `agent_listen`). */
  agentAddr: text("agent_addr"),
  /** An adopted firewall: the hostname or IPv4 address browsers reach its pages at, over HTTPS. */
  pagesAddress: text("pages_address"),
  adoption: jsonb("adoption").$type<VmAdoption>(),
  /** A box in Docker (`provider: "docker"`): the host it is on. A host with boxes cannot be removed. */
  dockerHostId: text("docker_host_id").references(() => dockerHost.id, { onDelete: "restrict" }),
  /** A box in Docker: its container and where it sits (docs/plans/docker-provider.md §3.3). */
  docker: jsonb("docker").$type<VmDocker>(),
  // Public CA cert published by a mitm box (key stays on the box); OpenClaw boxes trust it.
  mitmCaCert: text("mitm_ca_cert"),
  // Detached Ed25519 signature over `mitmCaCert` (base64), produced by the mitm box's ON-BOX
  // vm private key. OpenClaw boxes verify it against the pinned mitm public key before trusting
  // the CA, so a control-plane/DB compromise can't substitute a forged CA (security-design.md).
  mitmCaSig: text("mitm_ca_sig"),
  // --- Encryption at rest (docs/plans/disk-encryption.md) ---------------------------------------
  //
  // Nothing here is a secret, by construction. The container's passphrase exists in two places and
  // neither is this table: inside the container it opens, and sealed to the organization's recovery
  // key — which the owner holds and we do not.
  diskState: vmDiskStateEnum("disk_state").notNull().default("none"),
  // This box's tang thumbprint, as the box itself reports it. What a PARTNER pins when it binds a
  // keyslot to this box; a bind against the wrong one is refused by clevis outright.
  diskTangThumbprint: text("disk_tang_thumbprint"),
  /**
   * When a NON-EMPTY thumbprint last arrived (T-97, T-100).
   *
   * `diskTangThumbprint` is only ever written when the box actually named one, so that a locked
   * box's report never blanks a value we already hold. The cost is that a box whose `tangd` has
   * died reports `thumbprint: ""` and the column keeps saying what it said yesterday — which is
   * exactly how T-97 stayed invisible until a partner rebooted days later. This timestamp is the
   * missing half: it moves only when the box served a thumbprint, so "has this box's tang answered
   * since its update started" is an exact question with an exact answer.
   *
   * `updateAllBatch` uses it as the gate between the firewall and the agents; nothing else does yet.
   */
  diskTangAt: timestamp("disk_tang_at"),
  /**
   * The box's passphrase, sealed to the org's recovery key (`@controlclaw/backup-envelope`'s
   * `sealPassphrase`). Ciphertext, and mirrored here on purpose: it is what lets the console offer an
   * unlock for a box that is locked and therefore cannot be asked for anything.
   */
  diskRecoveryBlob: jsonb("disk_recovery_blob").$type<SealedPassphrase>(),
  /**
   * The box's long-lived unlock identity, public half (PEM, Ed25519), generated on the box on first
   * boot and kept on its PLAIN root so a locked box can still prove who it is. It signs the per-boot
   * key an owner seals a passphrase to. The fingerprint is shown next to the recovery key, so there
   * is something to compare against that did not arrive at the moment of an attack.
   */
  diskUnlockIdentity: text("disk_unlock_identity"),
  diskUnlockFingerprint: text("disk_unlock_fingerprint"),
  /** When the box last said anything about its disk. */
  diskSeenAt: timestamp("disk_seen_at"),
  /**
   * How many partner boxes this box's disk is bound to, as the box last said while its disk was
   * open. 0: nobody but the owner's recovery key can open it after a restart, which is the state of
   * a new box for its first minutes (`app/(vm)/lib/disk-pairing.ts`). Null: the box's software does
   * not say, and it is treated as paired.
   */
  diskPartners: integer("disk_partners"),
  errorMessage: text("error_message"),
  // Firewall control channel (mitm boxes only; see app/(vm)/api/vm-agent/firewall/route.ts).
  // The box heartbeats every few seconds: when it last did and what the proxy service reported.
  // Commands for it queue in `firewall_command` below.
  lastSeenAt: timestamp("last_seen_at"),
  serviceStatus: text("service_status"),
  // Self-update state, mirrored from the same heartbeat (mitm rows only).
  updateState: jsonb("update_state").$type<VmUpdateState>(),
  // When this firewall was last left with no agents behind it, because the person who destroyed
  // the last one chose to keep it (mitm rows only; `apps/saas/docs/features/backups.md`). A kept
  // firewall still holds the channel tokens, the model keys and the CA, so the next agent reuses
  // it instead of getting a new one — which is the whole reason it is worth paying for. Cleared
  // when an agent comes back. Null on a firewall that has agents, and on every firewall created
  // before this existed.
  idleSince: timestamp("idle_since"),
  // Last heartbeat on which this firewall reported a working connector runtime (mitm rows only;
  // apps/saas/docs/features/integrations.md). Null on a box provisioned before the service
  // existed, which is what the Integrations page reads to say so instead of failing every change.
  connectorsSeenAt: timestamp("connectors_seen_at"),
  // Last heartbeat on which this firewall reported the `drive.*` commands (mitm rows only;
  // docs/plans/drive-folders.md). Null on a box provisioned before they existed, which is what the
  // Drive page reads to say "update your firewall" instead of failing every change.
  driveSeenAt: timestamp("drive_seen_at"),
  // Last heartbeat on which this firewall reported the `google.*` commands (mitm rows only;
  // docs/plans/google-account.md). Null on a box provisioned before they existed, which is what the
  // Google account card reads to say "update your firewall" instead of failing every change.
  agentmailSeenAt: timestamp("agentmail_seen_at"),
  phoneSeenAt: timestamp("phone_seen_at"),
  googleSeenAt: timestamp("google_seen_at"),
  // What the box last said it is running, and when it said it. Written only when the value
  // changed, so `softwareAt` is "since when this version", not "last heard from" — `lastSeenAt`
  // is the second question and already has a column. Null on a box that has never reported.
  software: jsonb("software").$type<VmSoftware>(),
  softwareAt: timestamp("software_at"),
  // When the console last received this agent's minute samples, by the console's clock (openclaw
  // rows only; T-famfix). The samples go out the agent's way out like everything it sends, so this
  // stopping while the firewall still reaches the agent is "it cannot reach the internet". Not the
  // samples' own time: a box whose clock runs slow (T-138) would look quiet while it reports. Null
  // on an agent that has never sent one.
  samplesSeenAt: timestamp("samples_seen_at"),
  // Encrypted stores this firewall could not decrypt, from the same heartbeat (mitm rows only;
  // T-53). Null on a box that has never reported it; `[]` on one that says they all opened.
  storeHealth: jsonb("store_health").$type<VmStoreHealth>(),
  // Who gets confirmation codes, and who the agents allowed but nobody confirmed (mitm rows only;
  // T-83). Null on a firewall that has never reported it.
  codeRecipients: jsonb("code_recipients").$type<VmCodeRecipients>(),
  // The browsers the firewall signs in, and whether it takes Opens at all (mitm rows only;
  // browser-enrollment.md). Null on a firewall that has never reported it.
  access: jsonb("access").$type<VmAccessState>(),
  // When the firewall last reached each agent behind it, from the heartbeat (mitm rows only;
  // docs/plans/health-check.md). Null on a firewall older than the health check.
  agentsReach: jsonb("agents_reach").$type<VmAgentsReach>(),
  /**
   * ControlClaw tools for this agent only (docs/plans/controlplane-mcp.md §9): null follows the
   * organization's setting; `read` or `off` narrows it for this agent. It can never widen it.
   */
  agentMcp: text("agent_mcp").$type<"off" | "read">(),
  doctorSshKey: jsonb("doctor_ssh_key").$type<{ pub: string; sig: string }>(),
  // Ed25519 keypairs for authenticated VM <-> SaaS communication.
  // For SECURED boxes the VM keypair is generated ON THE BOX and only `vmPublicKey` is ever
  // stored here (registered via /api/vm-agent/register with a one-time bootstrap token);
  // `vmPrivateKey` is null. Legacy/unsecured boxes still receive a control-plane-generated key.
  vmPublicKey: text("vm_public_key"),
  vmPrivateKey: text("vm_private_key"),
  // One-time bootstrap token (sha256 hex + expiry) used by a secured box to register its
  // self-generated public key exactly once. Consumed (nulled) on first successful registration.
  bootstrapTokenHash: text("bootstrap_token_hash"),
  bootstrapTokenExpiresAt: timestamp("bootstrap_token_expires_at"),
  // Provisioning progress channel: a second short-lived token (never consumed, unlike the
  // bootstrap token) that cloud-init uses to post Ansible progress and the failure log tail.
  provisionTokenHash: text("provision_token_hash"),
  provisionTokenExpiresAt: timestamp("provision_token_expires_at"),
  provision: jsonb("provision").$type<VmProvisionReport>(),
  saasPublicKey: text("saas_public_key"),
  saasPrivateKey: text("saas_private_key"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
}, (table) => ({
  // At most one mitm box per org. This partial unique index is the concurrency gate for
  // ensureOrgMitmBox: two overlapping secured createVm calls can't both provision a mitm
  // box/network — the second insert violates this and re-queries the winner.
  oneMitmPerOrg: uniqueIndex("vm_one_mitm_per_org")
    .on(table.organizationId)
    .where(sql`${table.role} = 'mitm'`),
  // The slug is a public hostname (<name>.<domain_suffix>), so it is unique across ALL
  // organisations, like a username — and across every suffix, not per suffix, so a handle never
  // means two boxes and moving the default suffix can never hand an old box's name to a new one.
  // Rows being deleted free the name for reuse.
  uniqueAgentName: uniqueIndex("vm_unique_agent_name")
    .on(table.name)
    .where(sql`${table.role} = 'openclaw' and ${table.status} <> 'deleting'`),
  // An organisation's boxes of one kind. The two indexes above look like they cover this and do
  // not: both are partial, one to `role = 'mitm'` and the other keyed on the name. So every
  // "this org's agents" read — `listAgents`, the Firewall page, and `reconcileAgentBindings` on
  // each firewall heartbeat — was a sequential scan of every VM of every organisation.
  orgRoleStatus: index("vm_org_role_idx").on(table.organizationId, table.role, table.status),
}));

export const vmRelations = relations(vm, ({ one }) => ({
  organization: one(organization, {
    fields: [vm.organizationId],
    references: [organization.id],
  }),
  config: one(vmConfig, {
    fields: [vm.id],
    references: [vmConfig.vmId],
  }),
}));

/**
 * Per-agent config. `template`, `note` and `channels` are what was chosen when the agent was
 * created. The `template*` fields below are written later: the apply an owner confirmed by
 * pressing Create, and what the agent reported about applying the template (metadata only, see
 * app/(templates)/lib/template-run.schema.ts).
 */
export type VmConfigMetadata = {
  template?: string;
  channels?: string[];
  displayName?: string;
  /** One line a person wrote about the agent ("for Anna, sales"). */
  note?: string;
  /**
   * Set when the agent is created by a console that applies templates. Agents made before that
   * also have a `template` stored (the old dialog always saved one), and must never have it applied.
   */
  templateApply?: boolean;
  /** The time zone of the browser the agent was created in (IANA name). Steps can use it. */
  timeZone?: string;
  /** The apply grant issued at create for the template's ControlClaw settings steps. */
  templateGrantId?: string;
  /** Settings steps an owner or admin has confirmed, at create or later. */
  templateSettingsConfirmed?: string[];
  /** Settings steps the SERVER has made for this agent. Written by the server only, never from a report. */
  templateSettingsMade?: string[];
  /** To-do items an owner or admin marked as done (the ones the console cannot check itself). */
  templateTodoDone?: string[];
  /**
   * Steps an owner or admin asked the agent to run again (Confirm, Set it again, Try again), with
   * the grant when they are settings steps. Good for 30 minutes.
   */
  templateRerun?: { grantId: string | null; steps: string[]; at: string };
  /**
   * Steps asked for again that the agent could not run: the files that were applied are not on it
   * and are no longer handed out. Kept until the next request or the next apply, so the card says it.
   */
  templateRerunFailed?: { steps: string[]; at: string };
  /** A mailbox step's narrowing that is on its way to the firewall (template-mailbox.server.ts). */
  templateMailboxChange?: { commandId: string; stepId: string; at: string };
  /**
   * A preview an owner or admin asked this running agent for (template-apply.server.ts). The agent
   * finds it when it asks; it is gone once answered.
   */
  /**
   * For the preview with this request id: the secrets its template refers to that the organization
   * does not have (asked of the firewall when the preview was), or that it could not be checked.
   */
  templatePreviewSecrets?: { requestId: string; missing?: string[]; unchecked?: true };
  templateRequest?: {
    id: string;
    kind: "preview";
    template: string;
    at: string;
    byUserId: string;
    /**
     * The browser's time zone of whoever asked, for an agent that has none yet. The agent applies
     * with the note, name and zone its preview was made with, so the preview has to carry it.
     */
    timeZone?: string;
    /**
     * A second look at a preview that is already shown: the earlier answer stays on the card until
     * this one arrives. `baseline` is when each kept file was last written at the first look.
     */
    refresh?: true;
    baseline?: Record<string, string>;
  };
  /**
   * An apply an owner or admin confirmed for this running agent. `template` above stays what the
   * agent has until the agent reports this run: cancelling it, or the agent never doing it, leaves
   * nothing to put back. Kept after it is cancelled or too old, so a run that happened all the same
   * is still recognised when its report arrives.
   */
  templateApplying?: {
    id: string;
    template: string;
    /** The template being applied is a bundle: it is recorded under `templateBundles`, and `template` above stays. */
    beside?: true;
    at: string;
    byUserId: string;
    /** Set once the grant is issued: only then is it handed to the agent. */
    ready: boolean;
    grantId: string | null;
    /** The settings steps the owner confirmed. */
    steps: string[];
    timeZone?: string;
    cancelledAt?: string;
    /** The preview it was confirmed from: what the firewall's ticket names, so the agent is told it. */
    preview?: string;
    /** No confirmation code was asked: nobody is approved on a channel, or the agent's software does not ask for one yet. */
    noCode?: "nobody" | "old-agent";
    /** The agent refused it: it asks for a confirmation code and was given none. */
    unconfirmed?: true;
  };
  /**
   * The latest test of this agent after a template was applied, as the firewall reported it on its
   * heartbeat (template-check.server.ts): a state, a verdict and findings from fixed lists. The
   * sentences of the report are on the firewall, never here.
   */
  templateCheck?: {
    checkId: string;
    at: string;
    state: "queued" | "running" | "done" | "unreadable" | "stopped" | "failed" | "limit";
    verdict: "works" | "works-with-notes" | "needs-attention" | null;
    findings: Array<{ probe: string; step: string | null; status: "ok" | "note" | "problem" }>;
    cli: string;
    model: string;
    /** No code was asked: nobody is approved on a channel. */
    noCode?: true;
  };
  /**
   * A test a person asked for that the firewall has not started yet: on its way there, or waiting
   * for its confirmation code (asked the first time with a kind of credential). The firewall holds
   * the code. For a batch the same `id` is on every agent of it.
   */
  templateCheckAsk?: {
    id: string;
    at: string;
    byUserId: string;
    credentialId: string;
    model: string;
    status: "queued" | "awaiting_code" | "failed";
    checking?: true;
    summary?: string;
    sentVia?: string;
    expiresAt?: string;
    attemptsLeft?: number;
    error?: string;
    batchId?: string;
  };
  /**
   * The confirmation code an apply to this running agent is waiting for (template-code.server.ts).
   * The firewall holds the code; this is only where the console is with it. `failed` stays until the
   * person applies again, asks for another preview or closes it, so they see why.
   */
  templateCode?: {
    /** The change's id on the firewall. */
    id: string;
    /** The preview being confirmed. */
    previewId: string;
    template: string;
    at: string;
    byUserId: string;
    timeZone?: string;
    status: "queued" | "awaiting_code" | "failed";
    /** A code was sent to the firewall and its answer is not here yet. */
    checking?: true;
    /** The line the firewall wrote for the code message. */
    summary?: string;
    sentVia?: string;
    expiresAt?: string;
    attemptsLeft?: number;
    error?: string;
  };
  /** The agent refused an apply for want of a code: it asks for one, whatever its software report said. */
  templateCodeAsked?: true;
  /** The answer to the last preview: the agent's check of its own steps, and this server's reading of the settings steps. */
  templatePreview?: import("@/app/(templates)/lib/template-run.schema").StoredTemplatePreview;
  /** The template this agent had before the one it has now. The last one only. `name` for one of the organization's. */
  templatePrevious?: { template: string; until: string; name?: string };
  /**
   * The organization's templates this agent has, is being shown or is applying, as they were when
   * they were chosen for it (system-templates.ts `TemplateSnapshot`). Steps without their content.
   */
  templateSnapshots?: Record<string, import("@/app/(templates)/lib/system-templates").TemplateSnapshot>;
  /**
   * Saving a skill the agent wrote into the organization's skills (docs/features/skills.md): the
   * request for one skill by name, then the draft of its files that nobody has saved yet. Kept for
   * an hour; removed when it is saved or discarded. `problems`: why there is no draft.
   */
  skillCapture?: {
    id: string;
    name: string;
    at: string;
    byUserId: string;
    state: "asked" | "ready" | "failed";
    draft?: import("@/app/(skills)/lib/skill-capture.schema").SkillCaptureDraft;
    problems?: string[];
  };
  /** When this agent was last asked for a skill: one ask a minute. */
  skillCaptureLast?: string;
  /** The last draft from this agent that was saved, so a second Save of it can say where it went. */
  skillCaptureSaved?: { id: string; name: string };
  /**
   * Save as template (template-capture.server.ts): an owner or admin asked this agent to read its
   * setup. `draft` is what it sent, with the ControlClaw settings added: the files of a template
   * nobody has saved yet. Kept for an hour; removed when it is saved or discarded.
   */
  templateCapture?: {
    id: string;
    at: string;
    byUserId: string;
    state: "asked" | "ready" | "failed";
    draft?: import("@/app/(templates)/lib/template-capture.schema").CaptureDraft;
    /** Why what the agent sent could not be made into a template. Nothing of it is kept. */
    problems?: string[];
    /**
     * The template a capture session wrote, sent by the firewall, while the agent is asked for its
     * facts: the draft is ControlClaw's own with this merged in. Gone once the draft is made.
     */
    session?: import("@/app/(templates)/lib/template-capture.schema").CaptureSessionPack;
  };
  /** How often this agent was asked for its setup in the current hour. */
  templateCaptureStarts?: { since: string; count: number; last: string };
  /** How many reports the agent sent in the current hour, so a looping agent is cut off. */
  templateReports?: { since: string; count: number };
  templateRun?: import("@/app/(templates)/lib/template-run.schema").StoredTemplateRun;
  /**
   * The bundles applied to this agent beside its template, by the bundle's id: the version that was
   * applied (kept as it was then), how the run went, and the agent's last check of it. Applying the
   * same bundle again replaces its entry. Nothing here changes `template`.
   */
  templateBundles?: Record<string, import("@/app/(templates)/lib/template-run.schema").StoredAppliedBundle>;
  templateVerify?: import("@/app/(templates)/lib/template-run.schema").StoredTemplateVerify;
  /** Steps a Doctor repair changed on this agent (docs/features/agent-templates.md, "Repairing a failed step"). Gone with the next apply. */
  templateRepaired?: import("@/app/(templates)/lib/template-run.schema").StoredTemplateRepaired;
};

export const vmConfig = pgTable("vm_config", {
  id: text("id").primaryKey(),
  vmId: text("vm_id")
    .notNull()
    .unique()
    .references(() => vm.id, { onDelete: "cascade" }),
  tailscaleEnabled: boolean("tailscale_enabled").default(false).notNull(),
  tailscaleAuthKey: text("tailscale_auth_key"),
  // Vestigial. The live browser is on for every agent box and the box learns that from the
  // Ansible role's defaults, not from the control plane — nothing reads this any more. Kept
  // because dropping it needs a migration and buys nothing. See docs/features/agent-browser.md.
  browserStreamEnabled: boolean("browser_stream_enabled").default(false).notNull(),
  // Agent config captured at creation ({ template, channels, displayName }) — from onboarding step 2
  // or the console's create-agent modal. `displayName` is the human name; `vm.name` is the hostname.
  // Stored as config only for now — provisioning still creates a standard secured OpenClaw box.
  metadata: jsonb("metadata").$type<VmConfigMetadata | null>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const vmConfigRelations = relations(vmConfig, ({ one }) => ({
  vm: one(vm, {
    fields: [vmConfig.vmId],
    references: [vm.id],
  }),
}));

/**
 * Where a queued command for the org's firewall box waits (queued → sent → done|failed|expired).
 * The control plane cannot reach a mitm box; the box heartbeats to `POST /api/vm-agent/firewall`
 * and takes the oldest queued command with it, one per beat. Service commands (start / stop /
 * restart of the proxy) and channel commands (`channels.*`, see lib/db/schema/channels.ts) share
 * the queue. A secret riding along (a bot token) is kept only in `payloadCiphertext`, decrypted
 * into the response at hand-out and wiped from the row in the same update.
 */
export type FirewallCommandStatus = "queued" | "sent" | "done" | "failed" | "expired";

export type FirewallCommandResult = {
  ok: boolean;
  status: string;
  message: string;
  data?: Record<string, unknown>;
};

export const firewallCommand = pgTable(
  "firewall_command",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    mitmVmId: text("mitm_vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    // JSON `{ ciphertext, iv, authTag }` (lib/secrets-crypto.ts) of the secret part of the payload.
    payloadCiphertext: text("payload_ciphertext"),
    status: text("status").$type<FirewallCommandStatus>().notNull().default("queued"),
    result: jsonb("result").$type<FirewallCommandResult>(),
    requestedByUserId: text("requested_by_user_id"),
    sentAt: timestamp("sent_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("firewall_command_box_status_idx").on(t.mitmVmId, t.status, t.createdAt)],
);
