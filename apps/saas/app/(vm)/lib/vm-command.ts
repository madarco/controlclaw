import { signJwt } from "./crypto";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { readCapped } from "./read-capped";

const DEFAULT_TIMEOUT_MS = 5000;
/**
 * `POST /start|/stop|/restart`. The box runs `systemctl <action> openclaw` and blocks until the
 * unit reaches its target state, for at most `ACTION_TIMEOUT` (90 s) in
 * `rust/bins/vm-agent/src/platform/openclaw.rs` (and `platform/kill.rs`). This has to stay above
 * that limit, with room for the network and Caddy: below it, the console gives up first and tells
 * the person the restart failed while the box is still doing it. Every route that awaits one of
 * these needs a `maxDuration` above this (`vm-command.test.ts` checks both).
 */
export const SERVICE_ACTION_TIMEOUT_MS = 100_000;
/**
 * The quick reads: `GET /status`, `GET /update`. Deliberately NOT the service actions' budget —
 * these answer in milliseconds, and a box that accepts the connection and then says nothing
 * should stall a console page for fifteen seconds, not a hundred.
 */
export const CONTROL_TIMEOUT_MS = 15_000;
/**
 * `GET /tailscale/status`, which shells out to `cc-tailscale status` (20 s on the box). Its own
 * constant because it is the one read that is not quick.
 */
export const TAILSCALE_READ_TIMEOUT_MS = 25_000;

/**
 * Control-plane path on the box. Caddy strips the prefix and forwards to the vm-agent on
 * loopback; the bearer JWT is checked there. See docs/features/agent-access.md.
 */
const AGENT_PATH_PREFIX = "/__cc/agent";

interface VmRecord {
  id: string;
  name: string;
  domainSuffix: string;
  transportName?: string | null;
  saasPrivateKey: string | null;
  /** `adopted`: the call goes through the firewall (byoc.md §5). Left out by callers that build a partial row. */
  provider?: string;
  organizationId?: string | null;
  adoption?: { lastStatus?: { at: string; state: string | null } } | null;
}

export interface VmOpenClawResponse {
  ok: boolean;
  action: "start" | "stop" | "restart" | "status";
  active: boolean;
  status: string;
  message: string;
  /**
   * What the box is running, on `/status` only (`app/(vm)/lib/software.schema.ts`). Unknown shape here
   * on purpose: it is the box's word and is validated with zod before anything looks at it.
   * Absent from a box running an agent build older than the feature.
   */
  software?: unknown;
  /**
   * Drive folder counts, on `/status` only, and absent from a box whose role predates the feature.
   * A count and nothing else: the full picture (cache sizes, write-back queues, per-mount errors)
   * is `GET /drive/status`, because this endpoint is polled for every agent.
   */
  drive?: { folders: number; mounted: number; connected: boolean };
  /**
   * What to call OpenClaw (`running`, `starting`, `restarting`, `crashing`, `stopped`, `failed`), on
   * `/status` only, from a vm-agent that has it (T-107). `active` is the unit alone and says
   * "running" before the gateway answers; `app/(agents)/lib/openclaw-state.ts` reads this first.
   */
  state?: string;
  /** Whether the gateway has answered the vm-agent's handshake; absent where there is no socket. */
  gateway?: boolean;
}

export interface VmLogLine {
  time: string;
  level: string;
  subsystem: string;
  message: string;
}

export interface VmServiceState {
  active: string;
  subState: string;
  result: string;
  exitStatus: number | null;
  since: string | null;
  restarts: number;
}

export interface VmLogsResponse {
  service: VmServiceState;
  lines: VmLogLine[];
  warning?: string;
}

/** Signed request to the box's control-plane path. The caller owns the response. */
async function agentRequest(vm: VmRecord, path: string, method: "GET" | "POST", signal: AbortSignal, body?: unknown): Promise<Response> {
  // An adopted agent has no public hostname: its firewall makes the call (docs/plans/byoc.md §5).
  if (vm.provider === "adopted") return adoptedAgentRequest(vm, path, signal);
  if (!vm.name) throw new Error("VM has no hostname");
  if (!vm.saasPrivateKey) throw new Error("VM has no SaaS private key");
  const token = await signJwt({ vmId: vm.id }, vm.saasPrivateKey);
  // A box in Docker: the call is made inside the box, to its vm-agent on loopback (no public name
  // needed; docs/plans/docker-provider.md §3.4). A self-hosted console's only.
  if (vm.provider === "docker") {
    const { dockerAgentRequest } = await import("./docker/docker-provision.server");
    return dockerAgentRequest(vm.id, path, method, token, body);
  }
  return fetch(`https://${agentHostname(vm)}${AGENT_PATH_PREFIX}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
  });
}

/**
 * `agentRequest` for an adopted agent: through its firewall (`agent.call`), as a Response so every
 * caller reads it the same way. A path with no route through the firewall is a 501 with one line.
 */
async function adoptedAgentRequest(vm: VmRecord, path: string, signal: AbortSignal): Promise<Response> {
  const { adoptedAgentCall, agentCallRouteOf, AgentCallError } = await import("./agent-call.server");
  const route = agentCallRouteOf(path);
  // `/update` has no route: an update goes through the firewall's code (`runStartUpdate`).
  if (!route || !vm.organizationId) {
    return Response.json({ error: "Not available for an agent you run." }, { status: 501 });
  }
  try {
    const data = await adoptedAgentCall({ id: vm.id, organizationId: vm.organizationId }, route, ADOPTED_CALL_TIMEOUT_MS, signal);
    return Response.json(data);
  } catch (error) {
    const status = error instanceof AgentCallError ? error.status : 502;
    return Response.json({ error: error instanceof Error ? error.message : "The agent did not answer." }, { status });
  }
}

/** How long a console call to an adopted agent waits for its firewall: a beat or two, and the call. */
const ADOPTED_CALL_TIMEOUT_MS = 20_000;

export async function callVmAgent(
  vm: VmRecord,
  path: string,
  method: "GET" | "POST" = "GET",
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await agentRequest(vm, path, method, controller.signal);

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Agent error ${res.status}: ${body}`);
    }

    return res.json();
  } finally {
    clearTimeout(timeout);
  }
}

export async function startVm(vm: VmRecord): Promise<VmOpenClawResponse> {
  return callVmAgent(vm, "/start", "POST", SERVICE_ACTION_TIMEOUT_MS) as Promise<VmOpenClawResponse>;
}

export async function stopVm(vm: VmRecord): Promise<VmOpenClawResponse> {
  return callVmAgent(vm, "/stop", "POST", SERVICE_ACTION_TIMEOUT_MS) as Promise<VmOpenClawResponse>;
}

export async function restartVm(vm: VmRecord): Promise<VmOpenClawResponse> {
  return callVmAgent(vm, "/restart", "POST", SERVICE_ACTION_TIMEOUT_MS) as Promise<VmOpenClawResponse>;
}

/**
 * Run OpenClaw doctor on the box (`POST /openclaw/doctor`, docs/features/agent-doctor.md): the box
 * starts it in the background and answers at once. A refusal (one already running, OpenClaw stopped
 * on purpose) comes back as `{ ok: false, error }`, not as a throw.
 */
export type VmOpenClawDoctorResponse = { ok: boolean; error?: string; run?: unknown };

export async function startVmOpenClawDoctor(vm: VmRecord): Promise<VmOpenClawDoctorResponse> {
  return vmDoctorCall(vm, "POST");
}

export async function getVmOpenClawDoctor(vm: VmRecord): Promise<VmOpenClawDoctorResponse> {
  return vmDoctorCall(vm, "GET");
}

async function vmDoctorCall(vm: VmRecord, method: "GET" | "POST"): Promise<VmOpenClawDoctorResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CONTROL_TIMEOUT_MS);
  try {
    const res = await agentRequest(vm, "/openclaw/doctor", method, controller.signal);
    const body = (await res.json().catch(() => null)) as VmOpenClawDoctorResponse | null;
    if (res.status === 409 && body) return { ...body, ok: false };
    if (!res.ok || !body) throw new Error(`Agent error ${res.status}`);
    return body;
  } finally {
    clearTimeout(timeout);
  }
}

export async function getVmStatus(vm: VmRecord): Promise<VmOpenClawResponse> {
  // An adopted agent: the page polls this for every agent, and each call would be a firewall
  // command. The last status its firewall reported is answered at once, and a fresh one is asked
  // for when it is older than half a minute (byoc.md §5).
  if (vm.provider === "adopted" && vm.organizationId) {
    const last = vm.adoption?.lastStatus ?? null;
    if (!last || Date.now() - new Date(last.at).getTime() > ADOPTED_STATUS_FRESH_MS) {
      const { queueAgentCall } = await import("./agent-call.server");
      await queueAgentCall({ id: vm.id, organizationId: vm.organizationId }, "status").catch(() => {});
    }
    const state = last?.state ?? "unknown";
    return { ok: !!last, action: "status", active: state === "running", status: state, message: last ? "" : "Waiting for the firewall to read this agent." };
  }
  return callVmAgent(vm, "/status", "GET", CONTROL_TIMEOUT_MS) as Promise<VmOpenClawResponse>;
}

const ADOPTED_STATUS_FRESH_MS = 30_000;

/**
 * Ask a box to read the org firewall's CA again and install it if it has changed.
 *
 * It is the check the box already makes at every boot, asked for out of band: the box fetches the
 * CA from the control plane and installs it ONLY if the detached signature verifies against the
 * mitm public key it pinned at provisioning. So this grants the control plane nothing — it cannot
 * forge that signature — and the one caller is the reconcile after a firewall has been put back
 * from a backup, where the CA reverts to the one the old box had and the agents would otherwise
 * keep trusting the new one until they next rebooted.
 *
 * Generous timeout: installing a CA runs `update-ca-certificates` and restarts OpenClaw.
 */
const CA_REFRESH_TIMEOUT_MS = 60_000;

export type VmMitmCaResponse = { ok: boolean; installed: boolean; message: string };

export async function refreshVmMitmCa(vm: VmRecord): Promise<VmMitmCaResponse> {
  return callVmAgent(vm, "/mitm-ca/refresh", "POST", CA_REFRESH_TIMEOUT_MS) as Promise<VmMitmCaResponse>;
}

/**
 * How a box-software update is going (docs/features/agent-updates.md). Read-only: starting one
 * goes through the org firewall, because it needs the person's confirmation code.
 */
export type VmUpdateResponse = {
  reboot?: boolean;
  ok: boolean;
  pinned: boolean;
  phase: "idle" | "resolving" | "installing" | "running" | "done" | "failed";
  detail: string | null;
  ref: string | null;
  at: string | null;
};

export async function getVmUpdate(vm: VmRecord): Promise<VmUpdateResponse> {
  // An adopted agent's update is a call through its firewall (`runStartUpdate`); there is no run to
  // read on it: `GET /update` there starts one. Its change row carries how it went.
  if (vm.provider === "adopted") return { ok: true, pinned: false, phase: "idle", detail: null, ref: null, at: null };
  return callVmAgent(vm, "/update", "GET", CONTROL_TIMEOUT_MS) as Promise<VmUpdateResponse>;
}

// The agent's log is read on the box itself (/__cc/logs, browser-enrollment.md §7); the control
// plane's key is refused on /logs.

// ---- Channels (docs/features/channels.md): reads only. Writes come from the org firewall. ----

/** `setup` is present only while the channel's OpenClaw plugin is being installed, or if it failed. */
export type VmChannelSetup = { state: "installing" | "failed"; message: string };
export type VmChannelStatus = { configured: boolean; running: boolean; connected: boolean; lastError: string | null; label?: string | null; setup?: VmChannelSetup | null; /** WhatsApp: the linked number, once known. */ self?: string | null };
export type VmChannelsStatusResponse = {
  channels: Partial<Record<"telegram" | "slack" | "whatsapp", VmChannelStatus>>;
  pairings: Array<{ type: "telegram" | "slack" | "whatsapp"; code: string; senderId: string; label: string | null; createdAt: string | null }>;
  /** Why the listing is short, when it is: an empty list and an unreadable one look the same. */
  pairingsError?: { busy: boolean; message: string } | null;
  /** Who the box itself recorded as approved. Read by the firewall, not by the console. */
  approved?: Array<{ type: "telegram" | "slack" | "whatsapp"; senderId: string; code: string; at: string }>;
  whatsappLogin: { state: VmWhatsappLoginState } | null;
};
export type VmWhatsappLoginState = "idle" | "installing" | "qr" | "connected" | "failed" | "expired";
export type VmWhatsappLoginResponse = {
  state: VmWhatsappLoginState;
  qrDataUrl?: string | null;
  message?: string | null;
};

// `channels.status` asks every channel plugin; give it a little room.
/**
 * The channel and model reads. The box's own budget for `channels.status` is 8 s
 * (`CHANNELS_STATUS_MS`), and this has to stay above it or a box that answers is shown as
 * unreachable — which is how a page that polls every few seconds flickers.
 */
export const CHANNELS_TIMEOUT_MS = 15_000;

export async function getVmChannelsStatus(vm: VmRecord): Promise<VmChannelsStatusResponse> {
  return callVmAgent(vm, "/channels/status", "GET", CHANNELS_TIMEOUT_MS) as Promise<VmChannelsStatusResponse>;
}


// ---- Model providers (docs/features/llm-providers.md): reads only. Writes come from the org firewall. ----

export type VmLlmStatusResponse = {
  model: { primary: string | null; fallbacks: string[] };
  providers: string[];
  profiles: Array<{ profileId: string; provider: string; mode: string | null }>;
  auth: Array<{ provider: string; status: string | null; profiles: number }>;
  /** Absent on a box running an agent build from before memory search. */
  memory?: { provider: string | null; model: string | null; dreaming: boolean; indexError?: string | null };
  /** Each provider block's models and caching switches. Absent on an agent build from before 2026-10-15. */
  blocks?: Array<{ provider: string; models: Array<{ id: string; compat: Record<string, unknown> | null }> }>;
};
export type VmLlmModelsResponse = { models: Array<{ id: string; name: string }> };

export async function getVmLlmStatus(vm: VmRecord): Promise<VmLlmStatusResponse> {
  return callVmAgent(vm, "/llm/status", "GET", CHANNELS_TIMEOUT_MS) as Promise<VmLlmStatusResponse>;
}

/** `provider` is OpenClaw's provider id (`openai`, `anthropic`, `openai-codex`, …). */
export async function getVmLlmModels(vm: VmRecord, provider: string, timeoutMs = CHANNELS_TIMEOUT_MS): Promise<VmLlmModelsResponse> {
  return callVmAgent(vm, `/llm/models?provider=${encodeURIComponent(provider)}`, "GET", timeoutMs) as Promise<VmLlmModelsResponse>;
}

// ---- Tailscale (apps/saas/docs/features/tailscale.md): reads only. Joining and leaving come
// from the org firewall, which is the only thing that ever holds the owner's auth key. ----

export type VmTailscaleStatusResponse = {
  /** `joined` once the box has an address on the tailnet; `off` when tailscaled is not logged in. */
  state: "joined" | "off" | "starting" | "unavailable";
  name: string | null;
  ip: string | null;
  ssh: boolean;
  /** Tailscale's own word for what the daemon is doing, for the error line when state is not `joined`. */
  backendState: string | null;
  message: string | null;
};

export async function getVmTailscaleStatus(vm: VmRecord): Promise<VmTailscaleStatusResponse> {
  return callVmAgent(vm, "/tailscale/status", "GET", TAILSCALE_READ_TIMEOUT_MS) as Promise<VmTailscaleStatusResponse>;
}

// ---- Paired devices (apps/saas/docs/features/mac-app.md): reads only. Approving, rejecting and
// removing come from the org firewall, because an approved device is an operator of the agent. ----

/**
 * `GET /devices`. Longer than the other quick reads because the box may have to fall back to the
 * `openclaw devices` CLI when its gateway bridge is down, and that is 20 s of Node start-up on the
 * smallest box we sell (`DEVICES_LIST_CLI_MS`). `budgets.test.ts` holds the two together.
 */
export const DEVICES_READ_TIMEOUT_MS = 25_000;

export type VmDevicesResponse = {
  pending: Array<{
    requestId: string;
    deviceId: string;
    displayName: string | null;
    platform: string | null;
    deviceFamily: string | null;
    clientId: string | null;
    clientMode: string | null;
    role: string | null;
    scopes: string[];
    remoteIp: string | null;
    at: number | null;
  }>;
  paired: Array<{
    deviceId: string;
    displayName: string | null;
    label: string | null;
    platform: string | null;
    deviceFamily: string | null;
    clientId: string | null;
    clientMode: string | null;
    role: string | null;
    scopes: string[];
    approvedVia: string | null;
    browserOrigin: string | null;
    connected: boolean;
    approvedAt: number | null;
    lastSeenAt: number | null;
  }>;
  /** Set when the box could not read its own list, rather than finding it empty. */
  error: { busy: boolean; message: string } | null;
};

export async function getVmDevices(vm: VmRecord): Promise<VmDevicesResponse> {
  return callVmAgent(vm, "/devices", "GET", DEVICES_READ_TIMEOUT_MS) as Promise<VmDevicesResponse>;
}

/**
 * `GET /health/summary` (docs/plans/health-check.md): numbers, states and reason codes only.
 * Short budget: it is read on page load, and a box that does not answer in 4 s is the answer.
 */
export const HEALTH_SUMMARY_TIMEOUT_MS = 4_000;
/**
 * `POST /health/model`: the agent gives the provider 30 s, or 55 s for a ChatGPT sign-in, plus a
 * few seconds to read its config and answer (vm-agent `routes/health-summary.ts`).
 */
export const HEALTH_MODEL_TIMEOUT_MS = 70_000;

export class VmAgentHttpError extends Error {
  /** `body`: the agent's JSON answer, when it sent one. Its words are the agent's, not a person's. */
  constructor(
    readonly status: number,
    readonly body: unknown = null,
  ) {
    super(`Agent error ${status}`);
  }
}

/** Like `callVmAgent`, but a refusal keeps its status so the caller can tell "old agent" from "down". */
export async function callVmAgentStatus(vm: VmRecord, path: string, method: "GET" | "POST", timeoutMs: number, body?: unknown): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await agentRequest(vm, path, method, controller.signal, body);
    if (!res.ok) throw new VmAgentHttpError(res.status, await res.json().catch(() => null));
    return res.json();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * `GET /screen/thumb`: the agent's 320 px picture of its screen (docs/plans/screen-thumbnail.md).
 * The bytes are handed straight back to the caller and never kept or logged here. A body over
 * `maxBytes` is refused without being read whole.
 */
export async function getVmScreenThumb(vm: VmRecord, timeoutMs: number, maxBytes: number): Promise<{ jpeg: Buffer; capturedAt: string | null }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await agentRequest(vm, "/screen/thumb", "GET", controller.signal);
    if (!res.ok) {
      const body = await readCapped(res, 4096);
      let parsed: unknown = null;
      try {
        parsed = body ? JSON.parse(body.toString("utf8")) : null;
      } catch {
        /* not JSON: the status is what matters */
      }
      throw new VmAgentHttpError(res.status, parsed);
    }
    if (res.headers.get("content-type") !== "image/jpeg") {
      await res.body?.cancel();
      throw new VmAgentHttpError(502);
    }
    // Over the cap is not a thumbnail: refused before it is read whole, by its length or as it streams.
    const jpeg = await readCapped(res, maxBytes);
    if (!jpeg) throw new VmAgentHttpError(502);
    return { jpeg, capturedAt: res.headers.get("x-captured-at") };
  } finally {
    clearTimeout(timeout);
  }
}

export function getVmHealthSummary(vm: VmRecord): Promise<unknown> {
  return callVmAgentStatus(vm, "/health/summary", "GET", HEALTH_SUMMARY_TIMEOUT_MS);
}

export function runVmModelProbe(vm: VmRecord): Promise<unknown> {
  return callVmAgentStatus(vm, "/health/model", "POST", HEALTH_MODEL_TIMEOUT_MS);
}

/** `GET /health/patches`: runs the meeting patch script's read-only check, so allow it some time. */
export function getVmPatchReport(vm: VmRecord): Promise<unknown> {
  return callVmAgentStatus(vm, "/health/patches", "GET", 25_000);
}

/** `GET /skills`: the agent's skills report. It runs OpenClaw's own list, so allow it some time. */
export function getVmSkills(vm: VmRecord): Promise<unknown> {
  return callVmAgentStatus(vm, "/skills", "GET", 50_000);
}

/** `POST /skills/enabled`: switch one skill on or off. Answers once OpenClaw took it; the agent tries up to four times. */
export function setVmSkillEnabled(vm: VmRecord, name: string, enabled: boolean): Promise<unknown> {
  return callVmAgentStatus(vm, "/skills/enabled", "POST", 120_000, { name, enabled });
}

/** `POST /brain/capture` on an agent: "Save what it learns automatically" (T-217). A file write on the box. */
export function setVmBrainCapture(vm: VmRecord, enabled: boolean): Promise<unknown> {
  return callVmAgentStatus(vm, "/brain/capture", "POST", 15_000, { enabled });
}

/** `POST /brain/model` on a brain: the model GBrain uses for its own calls (T-217). Restarts GBrain on a change. */
export function setVmBrainModel(vm: VmRecord, model: string, timeoutMs = 120_000): Promise<unknown> {
  return callVmAgentStatus(vm, "/brain/model", "POST", timeoutMs, { model });
}

/** `POST /notes/remove`: remove a set of shared notes from the agent's notes folder. */
export function removeVmNotes(vm: VmRecord, name: string): Promise<unknown> {
  return callVmAgentStatus(vm, "/notes/remove", "POST", 90_000, { name });
}

/** `POST /skills/restore`: put a skill back as the organization installed it. The agent takes only the version its own record names, with this hash. */
export function restoreVmSkill(vm: VmRecord, name: string, expectedHash: string, payload: string): Promise<unknown> {
  return callVmAgentStatus(vm, "/skills/restore", "POST", 120_000, { name, expectedHash, payload });
}

/** `POST /notes/restore`: put a set back as the agent was given it. The agent takes only the version in its own record, with this hash. */
export function restoreVmNotes(vm: VmRecord, name: string, expectedHash: string): Promise<unknown> {
  return callVmAgentStatus(vm, "/notes/restore", "POST", 120_000, { name, expectedHash });
}

/** `POST /skills/remove`: remove a skill the skills directory installed. `{ ok: false, changed: true }` when the agent changed its copy and was not told to remove it anyway. */
export function removeVmSkill(vm: VmRecord, name: string, expectedHash: string, evenIfChanged: boolean): Promise<unknown> {
  return callVmAgentStatus(vm, "/skills/remove", "POST", 120_000, { name, expectedHash, evenIfChanged });
}

/** `GET /storage`: the sizes of the agent's own storage and the largest size its box allows. */
export function getVmStorage(vm: VmRecord): Promise<unknown> {
  return callVmAgentStatus(vm, "/storage", "GET", 20_000);
}

/**
 * `POST /storage/grow`: make the agent's own storage `targetGb` GiB. About three seconds on the
 * box; it may wait up to 90 s for its own lock, and the agent gives up after 150 s.
 */
export function growVmStorage(vm: VmRecord, targetGb: number): Promise<unknown> {
  return callVmAgentStatus(vm, "/storage/grow", "POST", 160_000, { targetGb });
}
