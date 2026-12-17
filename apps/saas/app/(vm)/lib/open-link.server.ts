import { dockerPagesProblem } from "./docker/pages-state.server";
import "server-only";
import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm, type VmSoftware, type VmAccessState, type VmAgentsReach } from "@/lib/db/schema/vm";
import { agentHasDoctor } from "@/app/(health)/lib/health-rules";
import type { DoctorCredentialView } from "@/app/(doctor)/lib/doctor.schema";
import { agentPagesOrigin, handleCertificatePending } from "@/app/(agents)/lib/agent-domain";
import { signJwt } from "./crypto";
import { getVmStatus } from "./vm-command";
import { recordVmSoftware } from "./software.server";
import { tailnetPagesNames } from "@/app/(tailscale)/lib/tailnet-pages.server";

/**
 * How the console opens an agent: its chat, its live browser (Screen), its files, its log, or the
 * WhatsApp link code (docs/plans/browser-enrollment.md §3).
 *
 * There is one route. The control plane signs a 60 s *open intent* with the key on the org's
 * FIREWALL row and sends the browser to the agent's `/__cc/open`. The firewall checks the intent and
 * whether this browser is enrolled (or sends a code), and only then signs the ticket the box
 * accepts. The control plane's key signs nobody in: no box accepts a login or view ticket from it.
 *
 * A box or firewall that cannot do this is not opened some other way: the answer is to update it,
 * and the console says so. A firewall that is not answering pauses new sign-ins.
 */

export type OpenNext = "chat" | "screen" | "files" | "logs" | "whatsapp" | "meetings" | "phone" | "doctor" | "doctor-chat" | "team-chat" | "ai-review" | "firewall-logs" | "doctor-start" | "logins" | "content-rules";

/** How long an open intent lives. The firewall refuses one that claims more than 120 s. */
export const OPEN_INTENT_SECONDS = 60;
/** A firewall that has not beaten in this long is not going to answer an Open. It beats every 5 s. */
export const FIREWALL_STALE_MS = 2 * 60_000;

export class FirewallNotAnswering extends ORPCError<"SERVICE_UNAVAILABLE", undefined> {
  constructor() {
    super("SERVICE_UNAVAILABLE", {
      message: "Your firewall isn't answering, so new sign-ins are paused. Check it on the Firewall page; agents already open keep working.",
    });
  }
}

type BoxRow = typeof vm.$inferSelect;
type FirewallRow = { access: VmAccessState | null; lastSeenAt: Date | null; agentsReach?: VmAgentsReach | null };

/** Destinations served by the firewall about itself: the intent names the firewall row, never an agent. */
function onFirewall(next: OpenNext): boolean {
  return next === "team-chat" || next === "firewall-logs" || next === "doctor-start" || next === "content-rules";
}

/** What the box itself must serve for each destination, beyond the Open flow. */
const BOX_NEEDS: Partial<Record<OpenNext, string>> = { logs: "logs_page", whatsapp: "whatsapp_page", meetings: "meetings_page", phone: "phone_page" };

function hasFeatures(software: VmSoftware | null, next: OpenNext, doctor?: { vmId: string; reach: VmAgentsReach | null | undefined }): boolean {
  const features = software?.features ?? [];
  // Doctor reaches the agent over SSH from the firewall, so a key the firewall installed is enough.
  if (next === "doctor" || next === "doctor-chat") return agentHasDoctor(software, doctor);
  // The review history is served by the firewall; the agent box itself takes no part.
  if (next === "ai-review") return true;
  const needs = BOX_NEEDS[next];
  return features.includes("open_v1") && (!needs || features.includes(needs));
}

/**
 * Why this Open cannot happen, as the person should read it, or null when it can. Pure, for tests.
 * Checked in the order a person can act on: no firewall at all, the agent too old, the firewall too
 * old, the firewall down.
 */
export function openRefusal(
  box: { id?: string; role?: string; secured: boolean; software: VmSoftware | null },
  firewall: FirewallRow | null,
  next: OpenNext,
  now: Date,
): ORPCError<string, undefined> | null {
  // Team chat and the firewall's Logs run on the firewall itself: there is no agent box to check, only the firewall.
  if (onFirewall(next)) {
    const chat = next === "team-chat";
    if (!firewall) {
      return new ORPCError("PRECONDITION_FAILED", { message: chat ? "Your organization has no firewall yet, so Team chat can’t be opened." : next === "doctor-start" ? "Your organization has no firewall yet, so Doctor can’t run." : next === "content-rules" ? "Your organization has no firewall yet, so nothing was stopped." : "Your organization has no firewall yet, so it has no logs to open." });
    }
    const takes = chat ? firewall.access?.teamChat : next === "doctor-start" ? firewall.access?.doctorStart : next === "content-rules" ? firewall.access?.contentRules : firewall.access?.firewallLogs;
    if (firewall.access?.open !== true || takes !== true) {
      return new ORPCError("PRECONDITION_FAILED", { message: chat ? "Update your firewall to use Team chat. The Firewall page has the Update button." : next === "doctor-start" ? "Update your firewall to start Doctor there. The Firewall page has the Update button." : next === "content-rules" ? "Update your firewall to see what its content rules stopped. The Firewall page has the Update button." : "Update your firewall to open its logs. The Firewall page has the Update button." });
    }
    if (!firewall.lastSeenAt || now.getTime() - firewall.lastSeenAt.getTime() > FIREWALL_STALE_MS) return new FirewallNotAnswering();
    return null;
  }
  // Firewall Doctor's chat and terminal (docs/plans/doctor-rescue.md): the session's target is the firewall row itself.
  if (box.role === "mitm" && (next === "doctor" || next === "doctor-chat")) {
    const access = firewall?.access;
    if (!firewall || access?.open !== true || access.doctorFirewall !== true || (next === "doctor" ? access.doctor : access.doctorChat) !== true) {
      return new ORPCError("PRECONDITION_FAILED", { message: "Update your firewall to use Doctor on it. The Firewall page has the Update button." });
    }
    if (!firewall.lastSeenAt || now.getTime() - firewall.lastSeenAt.getTime() > FIREWALL_STALE_MS) return new FirewallNotAnswering();
    return null;
  }
  // Website logins are typed into a page on the firewall itself, like Team chat.
  if (next === "logins") {
    if (!firewall) return new ORPCError("PRECONDITION_FAILED", { message: "Your organization has no firewall yet, so logins can’t be added." });
    if (firewall.access?.open !== true || firewall.access.logins !== true) {
      return new ORPCError("PRECONDITION_FAILED", { message: "Update your firewall to add website logins. The Firewall page has the Update button." });
    }
    if (!firewall.lastSeenAt || now.getTime() - firewall.lastSeenAt.getTime() > FIREWALL_STALE_MS) return new FirewallNotAnswering();
    return null;
  }
  if (!box.secured || !firewall) {
    return new ORPCError("PRECONDITION_FAILED", { message: "This agent has no firewall to check your browser, so it can’t be opened." });
  }
  if (!hasFeatures(box.software, next, box.id ? { vmId: box.id, reach: firewall.agentsReach } : undefined)) {
    return new ORPCError("PRECONDITION_FAILED", { message: "Update this agent to open it. Its settings page has the Update button." });
  }
  const access = firewall.access;
  const takes = access?.open === true && (next === "doctor-chat" ? access.doctorChat === true : next === "doctor" ? access.doctor === true : next === "logs" ? access.logs === true : next === "whatsapp" ? access.whatsapp === true : next === "meetings" ? access.meetings === true : next === "phone" ? access.phone === true : next === "ai-review" ? access.aiReview === true : true);
  if (!takes) {
    return new ORPCError("PRECONDITION_FAILED", { message: "Update your firewall to open this. The Firewall page has the Update button." });
  }
  if (!firewall.lastSeenAt || now.getTime() - firewall.lastSeenAt.getTime() > FIREWALL_STALE_MS) return new FirewallNotAnswering();
  return null;
}

export interface OpenActor {
  userId: string;
  email: string | null;
  canWrite: boolean;
  /** The person's display name. Only sent with `team-chat`, where it becomes their chat name. */
  name?: string | null;
}

/** The `name` claim of a team-chat intent: trimmed, at most 80 characters, null when empty. */
export function intentName(name: string | null | undefined): string | null {
  const trimmed = (name ?? "").trim().slice(0, 80);
  return trimmed || null;
}

/**
 * `doctor-start` only: the credentials the firewall's start page offers, and the agent it selects
 * first (the one whose Doctor tab opened it). The caller checks that the agent is the organization's.
 */
export interface DoctorStartIntent {
  choices: DoctorCredentialView[];
  agent?: string;
}

/** What Open says for a limited agent the organization runs (byoc.md §8). */
export const ADOPTED_OPEN_HINT =
  "This agent runs on a machine you run, so ControlClaw has no page for it. Open OpenClaw's own Control UI where it runs: http://127.0.0.1:18789 on that machine, or from another computer with ssh -L 18789:127.0.0.1:18789 <the machine>. OpenClaw's gateway token signs you in there.";

/** The pages served on the firewall's own host (its name, or an adopted firewall's pages address). */
function onFirewallHost(next: OpenNext): boolean {
  return ["team-chat", "logins", "doctor-chat", "doctor", "doctor-start", "firewall-logs", "content-rules", "ai-review"].includes(next);
}

/** The URL the console opens in a new tab: `https://<box>/__cc/open#i=<intent>`. */
export async function openLink(box: BoxRow, actor: OpenActor, next: OpenNext, now = new Date(), sessionId?: string, doctorStart?: DoctorStartIntent): Promise<{ url: string }> {
  const doctorChoices = doctorStart?.choices;
  if (next === "content-rules" && !actor.canWrite) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can see what the content rules stopped." });
  if (next === "doctor-start" && (!actor.canWrite || !doctorChoices)) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can start Doctor." });
  }
  if ((next === "doctor" || next === "doctor-chat") && ((next === "doctor" && !actor.canWrite) || !sessionId || !/^[a-zA-Z0-9_-]{1,80}$/.test(sessionId))) {
    throw new ORPCError("FORBIDDEN", { message: "Open a confirmed Doctor session as an owner or admin." });
  }
  const firewall = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, box.organizationId), eq(vm.role, "mitm")),
    columns: { id: true, saasPrivateKey: true, lastSeenAt: true, access: true, agentsReach: true, name: true, domainSuffix: true, provider: true, pagesAddress: true, dockerHostId: true },
  });
  // A limited agent on a machine the organization runs serves none of these pages, and has no
  // public name (byoc.md §8). Open goes to OpenClaw's own Control UI where it runs.
  if ((box as { provider?: string }).provider === "adopted" && box.role !== "mitm") {
    throw new ORPCError("PRECONDITION_FAILED", { message: ADOPTED_OPEN_HINT });
  }
  // A firewall on the organization's own machine: its pages are at the address the admin set.
  const adoptedFirewall = firewall?.provider === "adopted";
  if (adoptedFirewall && onFirewallHost(next) && !firewall?.pagesAddress) {
    throw new ORPCError("PRECONDITION_FAILED", { message: "Set where your browser reaches your firewall's pages, on the Firewall page, then try again." });
  }
  // A team-chat, firewall-logs, content-rules or doctor-start intent is about the firewall itself: `box` has to be that row.
  if (onFirewall(next) && firewall && box.role !== "mitm") throw new ORPCError("BAD_REQUEST", { message: "This opens on the firewall." });
  if (next === "logins" && (!actor.canWrite || (firewall && box.role !== "mitm"))) throw new ORPCError("FORBIDDEN", { message: "Only an owner or admin can add website logins." });
  let refusal = openRefusal(box, firewall ?? null, next, now);
  // What a box can do is recorded at boot and when its page is read, and `open_v1` arrives after
  // boot (when the firewall tells it where it is). So before telling someone to update an agent that
  // may well be up to date, ask it once and decide again.
  if (refusal && !onFirewall(next) && next !== "logins" && box.role !== "mitm" && box.secured && firewall && !hasFeatures(box.software, next, { vmId: box.id, reach: firewall.agentsReach })) {
    try {
      const stored = await recordVmSoftware(box, (await getVmStatus(box)).software, now);
      refusal = openRefusal({ ...box, software: stored.software }, firewall, next, now);
    } catch {
      /* unreachable box: the refusal already on hand is the answer */
    }
  }
  if (refusal) throw refusal;
  // A Docker box whose host's front proxy could not take its port: the page would be another
  // program's. Said here, where Open, Chat, Screen and the MCP tools all come through.
  const pagesProblem = await dockerPagesProblem(onFirewallHost(next) ? (firewall ?? {}) : box);
  if (pagesProblem) throw new ORPCError("PRECONDITION_FAILED", { message: pagesProblem });
  if (next === "chat" && handleCertificatePending(box)) {
    throw new ORPCError("PRECONDITION_FAILED", { message: "Your agent is ready, but its public address is still getting a certificate. Try Open again in a few minutes." });
  }
  const intent = await signJwt(
    {
      purpose: "open-intent",
      orgId: box.organizationId,
      vmId: box.id,
      userId: actor.userId,
      email: actor.email,
      canWrite: actor.canWrite,
      next,
      ...((next === "doctor" || next === "doctor-chat") ? { sessionId } : {}),
      ...(next === "team-chat" ? { name: intentName(actor.name) } : {}),
      // The credentials Doctor may use, as the console offers them. Labels and ids; the firewall holds the keys.
      ...(next === "doctor-start" ? { doctorChoices: doctorChoices!.map(({ id, label, provider, clis, models }) => ({ id, label, provider, clis, models })) } : {}),
      // Which agent the page selects first. Only a preselection: the person can still pick another.
      ...(next === "doctor-start" && doctorStart?.agent ? { doctorAgent: doctorStart.agent } : {}),
      jti: randomUUID(),
    },
    firewall!.saasPrivateKey!,
    OPEN_INTENT_SECONDS,
  );
  // Remote access on a self-hosted console: a box Tailscale Serves is opened at its tailnet name.
  const tailnet = await tailnetPagesNames(box.organizationId, [box.id, firewall!.id]);
  // The firewall's own pages: its `<name>.ccl.bot`, or for one the organization runs, the pages address.
  const fwHost = adoptedFirewall ? `https://${firewall!.pagesAddress!}` : agentPagesOrigin(firewall!, { tailnet: tailnet.get(firewall!.id) });
  if (next === "team-chat") return { url: `${fwHost}/__cc/team-chat/open#i=${encodeURIComponent(intent)}` };
  if (next === "logins") return { url: `${fwHost}/__cc/logins/open#i=${encodeURIComponent(intent)}` };
  if (next === "doctor-chat") return { url: `${fwHost}/__cc/doctor/chat/open#i=${encodeURIComponent(intent)}` };
  if (next === "doctor") return { url: `${fwHost}/__cc/doctor/open#i=${encodeURIComponent(intent)}` };
  if (next === "doctor-start") return { url: `${fwHost}/__cc/doctor/start/open#i=${encodeURIComponent(intent)}` };
  if (next === "firewall-logs") return { url: `${fwHost}/__cc/doctor/logs/open#i=${encodeURIComponent(intent)}` };
  if (next === "content-rules") return { url: `${fwHost}/__cc/doctor/content-rules/open#i=${encodeURIComponent(intent)}` };
  if (next === "ai-review") return { url: `${fwHost}/__cc/doctor/ai-review/open#i=${encodeURIComponent(intent)}` };
  return { url: `${agentPagesOrigin(box, { name: next === "chat" ? "handle" : "agent", tailnet: tailnet.get(box.id) })}/__cc/open#i=${encodeURIComponent(intent)}` };
}
