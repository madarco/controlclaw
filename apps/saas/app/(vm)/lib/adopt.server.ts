import "server-only";
import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { adoptionCode } from "@/lib/db/schema/adoption";
import { contactRateLimit } from "@/lib/db/schema/contact";
import { egressRule } from "@/lib/db/schema/mitm";
import { firewallCommand, vm, vmConfig, type VmAdoption, type VmAgentReach } from "@/lib/db/schema/vm";
import { decryptSecret, encryptSecret, type EncryptedSecret } from "@/lib/secrets-crypto";
import { hashIp } from "@/lib/client-ip";
import { generateEd25519Keypair } from "./crypto";
import {
  ADOPT_CODE_TTL_MS,
  ADOPT_CODES_PENDING_MAX,
  ADOPT_FAILURES_PER_MINUTE,
  type AdoptRequest,
  hmacHex,
  newAdoptCode,
  normalizeAdoptCode,
  REQUEST_TAG,
  sameHex,
  signAdoption,
} from "./adopt-code";
import { agentHereView, connectCommandFor, egressOfMode, installCommandFor, pairUrlFor, pairedAddr, plainText, validPagesAddress } from "./adopted";
import { createHash, createPublicKey } from "node:crypto";

/**
 * The key's fingerprint as the firewall prints it for This is my machine (control-plane-contract.md
 * "POST /api/vm-agent/adopt"): sha256 of the SPKI DER, its first 16 bytes in lower-case hex, in
 * groups of four separated by spaces (`ab12 cd34 ef56 7890 ab12 cd34 ef56 7890`).
 */
export async function keyFingerprint(pem: string): Promise<string | null> {
  try {
    const der = createPublicKey(pem).export({ type: "spki", format: "der" });
    const hex = createHash("sha256").update(der).digest().subarray(0, 16).toString("hex");
    return hex.match(/.{4}/g)!.join(" ");
  } catch {
    return null;
  }
}
import { defaultDomainSuffix } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox, queueFirewallCommand, type FirewallResultInput } from "@/app/(mitm)/lib/firewall-commands.server";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { billing } from "@/lib/billing/server";
import { byocEnabled } from "@/lib/byoc";
import { isUniqueViolation } from "./provisioning";
import type { AdoptAgentView, AdoptCodeView, AdoptionStateView, PairCodeState } from "./adopt.schema";
import type { FirewallHeartbeat } from "@/app/(mitm)/lib/firewall.schema";

/**
 * Adopting a firewall and agents the console did not create (docs/plans/byoc.md). The firewall
 * side is `mitm-agent adopt` and pairing in SaaS mode; the wire shapes are in
 * docs/standalone/control-plane-contract.md, "Adopted firewalls (BYOC)".
 */

type VmRow = typeof vm.$inferSelect;

/** The most pending codes one adoption request tries (see `adoptFirewall`). */
const ADOPT_PENDING_SCAN_MAX = 5000;

export class AdoptRefused extends Error {
  constructor(
    message: string,
    readonly code: "CONFLICT" | "FORBIDDEN" | "BAD_REQUEST" | "NOT_FOUND" = "CONFLICT",
  ) {
    super(message);
  }
}

export function consoleUrl(): string {
  return (process.env.VM_CALLBACK_BASE_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "https://controlclaw.com").replace(/\/+$/, "");
}

/** Whether the organization has boxes we created (all created or all adopted, byoc.md §17). */
async function hasCreatedBoxes(organizationId: string): Promise<boolean> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), ne(vm.status, "deleting"), ne(vm.provider, "adopted")),
    columns: { id: true },
  });
  return !!row;
}

/** What the pages need to offer the two Add flows. */
export async function readAdoptionState(organizationId: string, memberRole: string | null | undefined): Promise<AdoptionStateView> {
  const [box, created] = await Promise.all([
    findOrgMitmBox(organizationId),
    db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting"), ne(vm.provider, "adopted")), columns: { id: true } }),
  ]);
  const canManage = hasPermission((memberRole ?? "") as MemberRole, "manageAgents");
  const waitingCount = canManage && box?.provider === "adopted" ? (box.adoption?.waitingPaired?.length ?? 0) : 0;
  let waiting: AdoptionStateView["waiting"] = null;
  if (waitingCount > 0) {
    // The adopted line's own price (`adopted_agent_solo`, `adopted_agent_team`), not a created agent's.
    const price = await billing.adoptedAgentPrice(organizationId).catch(() => null);
    waiting = { count: waitingCount, perAgent: price?.perAgent ?? null, currency: price?.currency ?? "USD" };
  }
  return {
    firewall: !box ? "none" : box.provider === "adopted" ? "adopted" : "created",
    confirmed: !!box && isConfirmed(box) && box.provider === "adopted",
    hasCreatedAgents: !!created,
    consoleUrl: consoleUrl(),
    // The firewall's address is for those who can add an agent with it (byoc.md §13).
    pairUrl: canManage && box && box.provider === "adopted" ? pairUrlOf(box) : null,
    here: box?.provider === "adopted" ? agentHereView(box.adoption?.install, consoleUrl()) : null,
    canManage,
    enabled: byocEnabled(),
    waiting,
    notAdded: box?.provider === "adopted" ? (box.adoption?.notAdded?.count ?? 0) : 0,
  };
}

/**
 * For a server page: the adoption state when this console adopts machines or the organization runs
 * its own firewall already, else null (no Add flows, and no state read in the browser).
 */
export async function adoptionStateForPage(organizationId: string, memberRole: string | null | undefined): Promise<AdoptionStateView | null> {
  if (!byocEnabled() && (await findOrgMitmBox(organizationId))?.provider !== "adopted") return null;
  return readAdoptionState(organizationId, memberRole);
}

// ---- Adopting a firewall: the code ------------------------------------------------------------

/** `controlclaw install` with the console's address. The code goes on stdin, never the command line. */
export function installCommand(url = consoleUrl()): string {
  return installCommandFor(url);
}

/**
 * Make a code to adopt a firewall. Refused when the organization already has a firewall, or boxes
 * ControlClaw created. The plain code is returned once and kept only encrypted.
 */
export async function createFirewallAdoptCode(organizationId: string, userId: string | null, now = new Date()): Promise<AdoptCodeView> {
  if (await findOrgMitmBox(organizationId)) throw new AdoptRefused("Your organization has a firewall already. Remove it before you add one you run.");
  // A firewall being removed still holds the organization's one firewall place until its row goes.
  const removing = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), eq(vm.status, "deleting")), columns: { id: true } });
  if (removing) throw new AdoptRefused("Your firewall is still being removed. Try again in a minute.");
  if (await hasCreatedBoxes(organizationId)) {
    throw new AdoptRefused("Your organization has agents ControlClaw created. An organization runs either agents ControlClaw creates or machines you run, not both.");
  }
  const [pending] = await db
    .select({ n: count() })
    .from(adoptionCode)
    .where(and(eq(adoptionCode.organizationId, organizationId), isNull(adoptionCode.usedAt), gt(adoptionCode.expiresAt, now)));
  if ((pending?.n ?? 0) >= ADOPT_CODES_PENDING_MAX) throw new AdoptRefused(`${ADOPT_CODES_PENDING_MAX} codes are waiting already. Use one, or wait 10 minutes.`);
  const code = newAdoptCode();
  const enc = encryptSecret(normalizeAdoptCode(code)!);
  const expiresAt = new Date(now.getTime() + ADOPT_CODE_TTL_MS);
  await db.insert(adoptionCode).values({
    id: cuid(),
    organizationId,
    role: "mitm",
    codeCiphertext: enc.ciphertext,
    codeIv: enc.iv,
    codeAuthTag: enc.authTag,
    expiresAt,
    createdBy: userId,
    createdAt: now,
  });
  return { code, expiresAt: expiresAt.toISOString(), command: installCommand(), consoleUrl: consoleUrl() };
}

/** Spent and expired codes go after a day (the `adoption-codes` step of the `prune-stats` cron job). */
export async function sweepAdoptionCodes(now = new Date()): Promise<number> {
  const rows = await db
    .delete(adoptionCode)
    .where(or(lt(adoptionCode.expiresAt, new Date(now.getTime() - 24 * 60 * 60 * 1000)), lt(adoptionCode.usedAt, new Date(now.getTime() - 24 * 60 * 60 * 1000))))
    .returning({ id: adoptionCode.id });
  return rows.length;
}

// ---- Adopting a firewall: POST /api/vm-agent/adopt --------------------------------------------

export type AdoptAnswer = { status: number; body: Record<string, unknown> };

async function failuresFrom(ipHash: string, now: Date): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(contactRateLimit)
    .where(and(eq(contactRateLimit.ipHash, ipHash), gte(contactRateLimit.createdAt, new Date(now.getTime() - 60_000))));
  return row?.n ?? 0;
}

async function countFailure(ipHash: string, now: Date) {
  await db.insert(contactRateLimit).values({ id: cuid(), ipHash, createdAt: now });
}

function parseRequest(raw: unknown): AdoptRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1 || r.role !== "mitm") return null;
  if (typeof r.nonce !== "string" || !/^[0-9a-f]{64}$/i.test(r.nonce)) return null;
  if (typeof r.public_key !== "string" || !r.public_key.includes("BEGIN PUBLIC KEY") || r.public_key.length > 2000) return null;
  const facts = r.facts && typeof r.facts === "object" ? (r.facts as Record<string, unknown>) : {};
  const str = (v: unknown, max = 200) => (typeof v === "string" && v.length <= max ? v : null);
  return {
    v: 1,
    nonce: r.nonce.toLowerCase(),
    role: "mitm",
    public_key: r.public_key,
    ca_fingerprint: str(r.ca_fingerprint, 128),
    facts: {
      hostname: str(facts.hostname, 253),
      os: str(facts.os, 100),
      arch: str(facts.arch, 32),
      version: str(facts.version, 64),
      install: facts.install === "docker" || facts.install === "host" ? facts.install : null,
      standalone: facts.standalone === true,
    },
  };
}

/** An IPv4 address the firewall's pages could be reached at, as the default pages address. */
function ipv4Of(ip: string | null): string | null {
  if (!ip) return null;
  const v = ip.replace(/^::ffff:/, "");
  return /^(\d{1,3})(\.\d{1,3}){3}$/.test(v) && v.split(".").every((o) => Number(o) <= 255) ? v : null;
}

/**
 * The firewall's request: `{request, proof}` from `ip` → `{adoption, mac}`. Never throws for a bad
 * request; the status and body are the route's answer.
 */
export async function adoptFirewall(
  body: unknown,
  ip: string | null,
  now = new Date(),
  /** Whether `ip` came from the platform rather than a header anyone can set (`clientIpTrusted`). */
  opts: { ipTrusted?: boolean } = {},
): Promise<AdoptAnswer> {
  const ipTrusted = opts.ipTrusted ?? true;
  const ipHash = hashIp(ip ?? "unknown", "adopt");
  if ((await failuresFrom(ipHash, now)) >= ADOPT_FAILURES_PER_MINUTE) {
    return { status: 429, body: { error: "Too many tries. Wait a minute." } };
  }
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const requestText = typeof b?.request === "string" && b.request.length <= 16_384 ? b.request : null;
  const proof = typeof b?.proof === "string" ? b.proof.toLowerCase() : null;
  if (!requestText || !proof || !/^[0-9a-f]{64}$/.test(proof)) return { status: 400, body: { error: "request and proof required" } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(requestText);
  } catch {
    return { status: 400, body: { error: "request is not JSON" } };
  }
  const req = parseRequest(parsed);
  if (!req) return { status: 400, body: { error: "request is not a v1 adoption request" } };

  // The code this proof was made with: every pending, unexpired one is tried, in constant time each.
  // A code lives ten minutes and an organization has at most five waiting, so this is the codes made
  // in the last ten minutes across all organizations. Scaling: each is one decrypt and one HMAC (a
  // few microseconds); at the cap below that is tens of milliseconds a request. Past it, a public id
  // in the code would let the console look one up, which is a contract change for later.
  const pending = await db
    .select()
    .from(adoptionCode)
    .where(and(isNull(adoptionCode.usedAt), gt(adoptionCode.expiresAt, now)))
    .orderBy(desc(adoptionCode.createdAt))
    .limit(ADOPT_PENDING_SCAN_MAX);
  let match: { row: (typeof pending)[number]; code: string } | null = null;
  for (const row of pending) {
    let code: string;
    try {
      code = decryptSecret({ ciphertext: row.codeCiphertext, iv: row.codeIv, authTag: row.codeAuthTag } satisfies EncryptedSecret);
    } catch {
      continue;
    }
    if (sameHex(hmacHex(code, REQUEST_TAG, requestText), proof) && !match) match = { row, code };
  }
  if (!match) {
    await countFailure(ipHash, now);
    return { status: 401, body: { error: "Unauthorized" } };
  }
  const { row: codeRow, code } = match;

  // Spend it first: from here, any refusal has used the code up.
  const spent = await db
    .update(adoptionCode)
    .set({ usedAt: now })
    .where(and(eq(adoptionCode.id, codeRow.id), isNull(adoptionCode.usedAt)))
    .returning({ id: adoptionCode.id });
  if (spent.length === 0) {
    await countFailure(ipHash, now);
    return { status: 401, body: { error: "Unauthorized" } };
  }
  const organizationId = codeRow.organizationId;
  const refuse = async (message: string): Promise<AdoptAnswer> => {
    await countFailure(ipHash, now);
    return { status: 409, body: { error: message } };
  };
  if (await findOrgMitmBox(organizationId)) return refuse("This organization has a firewall already.");
  if (await hasCreatedBoxes(organizationId)) return refuse("This organization has boxes ControlClaw created.");

  const org = await db.query.organization.findFirst({ where: eq(organization.id, organizationId), columns: { name: true } });
  const id = cuid();
  const keys = generateEd25519Keypair();
  const seenFrom = ip ?? null;
  // Not from a header the console cannot check: an address anyone could have written is not offered
  // as where the firewall's pages are (the admin sets one on the Firewall page instead).
  const pagesAddress = ipTrusted ? ipv4Of(ip) : null;
  const adoption: VmAdoption = {
    level: "limited",
    install: req.facts?.install ?? undefined,
    os: req.facts?.os ?? undefined,
    arch: req.facts?.arch ?? undefined,
    hostname: req.facts?.hostname ?? undefined,
    version: req.facts?.version ?? undefined,
    seenFrom: seenFrom ?? undefined,
    seenFromTrusted: ipTrusted,
    fingerprint: (await keyFingerprint(req.public_key)) ?? undefined,
    standalone: req.facts?.standalone === true,
  };
  try {
    await db.transaction(async (tx) => {
      await tx.insert(vm).values({
        id,
        organizationId,
        name: `mitm-${id.slice(0, 8)}`,
        domainSuffix: defaultDomainSuffix(),
        provider: "adopted",
        status: "running",
        role: "mitm",
        secured: true,
        ramGb: null,
        zone: null,
        serverType: null,
        vmPublicKey: req.public_key.trim() + "\n",
        vmPrivateKey: null,
        saasPublicKey: keys.publicKey,
        saasPrivateKey: keys.privateKey,
        pagesAddress,
        adoption,
        createdAt: now,
      });
      await tx.insert(vmConfig).values({ id: cuid(), vmId: id });
      await tx.update(adoptionCode).set({ usedByVmId: id }).where(eq(adoptionCode.id, codeRow.id));
    });
  } catch (error) {
    // `vm_one_mitm_per_org`: another adoption won the race.
    console.error("[adopt] could not record the firewall", { organizationId, error });
    return refuse("This organization has a firewall already.");
  }
  console.info("[adopt] firewall adopted", { organizationId, vmId: id });
  return {
    status: 200,
    body: signAdoption(code, {
      v: 1,
      nonce: req.nonce,
      vm_id: id,
      organization_id: organizationId,
      organization_name: org?.name ?? "",
      saas_public_key: keys.publicKey,
      console_url: consoleUrl(),
      pages_address: pagesAddress,
    }),
  };
}

// ---- vm.adoption, merged in SQL ----------------------------------------------------------------

/**
 * Merge `patch` into a row's `adoption` and drop `remove`, in one statement: several writers touch
 * this record (the beat, This is my machine, a pairing code, a status call), and a whole-object
 * write from a row read earlier would drop another writer's fields, such as `confirmedAt`.
 */
export async function patchAdoption(
  vmId: string,
  patch: Partial<VmAdoption>,
  opts: { remove?: readonly (keyof VmAdoption)[]; where?: ReturnType<typeof sql> } = {},
): Promise<boolean> {
  let expr = sql`coalesce(${vm.adoption}, '{"level":"limited"}'::jsonb) || ${JSON.stringify(patch)}::jsonb`;
  for (const key of opts.remove ?? []) expr = sql`(${expr}) - ${key as string}`;
  const rows = await db
    .update(vm)
    .set({ adoption: sql`${expr}` as unknown as VmAdoption })
    .where(opts.where ? and(eq(vm.id, vmId), opts.where) : eq(vm.id, vmId))
    .returning({ id: vm.id });
  return rows.length > 0;
}

// ---- After adoption: This is my machine, the pages address ------------------------------------

/** The org's firewall when it is an adopted one; refused otherwise. */
export async function adoptedFirewallOf(organizationId: string): Promise<VmRow> {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.provider !== "adopted") throw new AdoptRefused("Your organization has no firewall you run.", "NOT_FOUND");
  return box;
}

export function isConfirmed(box: Pick<VmRow, "provider" | "adoption">): boolean {
  return box.provider !== "adopted" || !!box.adoption?.confirmedAt;
}

/** "This is my machine": the firewall gets its store, commands and rules from now on. */
export async function confirmAdoptedFirewall(organizationId: string, userId: string, now = new Date()): Promise<void> {
  const box = await adoptedFirewallOf(organizationId);
  if (box.adoption?.confirmedAt) return;
  const took = await patchAdoption(box.id, { confirmedAt: now.toISOString(), confirmedBy: userId }, { where: sql`not (coalesce(${vm.adoption}, '{}'::jsonb) ? 'confirmedAt')` });
  if (!took) return;
  const confirmed: VmRow = { ...box, adoption: { ...(box.adoption ?? { level: "limited" }), confirmedAt: now.toISOString(), confirmedBy: userId } };
  // A standalone firewall's rules, kept from the beats it sent before anybody confirmed it.
  const pending = box.adoption?.pendingImport;
  if (pending && box.adoption?.standalone && !box.adoption.importedAt) {
    // The claim first, as on the beat: a beat landing now imports the same rules otherwise.
    const claimed = await patchAdoption(box.id, { importedAt: now.toISOString() }, { remove: ["pendingImport"], where: sql`not (coalesce(${vm.adoption}, '{}'::jsonb) ? 'importedAt')` });
    if (claimed) {
      await importStandaloneRules(box, pending.rules);
      await ackImport(confirmed, now);
    }
  }
  // The agents it paired itself, held from those beats too: added now, within the plan's limit.
  const held = box.adoption?.pendingPaired;
  if (held?.length) {
    await takePairedAgents(confirmed, held.map((p) => ({ ...p, origin: "firewall" as const })), now);
    await patchAdoption(box.id, {}, { remove: ["pendingPaired"] });
  }
}

/**
 * `adopted.imported`: the firewall stops sending `import` (control-plane-contract.md). Queued once
 * the rules are stored, and again if the firewall still sends it and no ack is on its way.
 */
async function ackImport(box: VmRow, now: Date): Promise<void> {
  const open = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "adopted.imported"), inArray(firewallCommand.status, ["queued", "sent"])),
    columns: { id: true },
  });
  if (open) return;
  await queueFirewallCommand({ organizationId: box.organizationId, mitmVmId: box.id, action: "adopted.imported", payload: {}, now });
  await patchAdoption(box.id, { importAckedAt: now.toISOString() });
}

/**
 * Not my machine: the firewall row goes, and with it the code's use. Whatever is running on that
 * machine keeps its key but the console no longer answers it.
 */
export async function rejectAdoptedFirewall(organizationId: string): Promise<void> {
  const box = await adoptedFirewallOf(organizationId);
  const confirmedAlready = new AdoptRefused("This firewall is confirmed already. Remove it from the Firewall page instead.");
  if (box.adoption?.confirmedAt) throw confirmedAlready;
  // In the delete itself: a confirmation landing between the read and here keeps the firewall.
  const gone = await db
    .delete(vm)
    .where(and(eq(vm.id, box.id), sql`not (coalesce(${vm.adoption}, '{}'::jsonb) ? 'confirmedAt')`))
    .returning({ id: vm.id });
  if (gone.length === 0) throw confirmedAlready;
}

/**
 * "Remove this firewall" (owner or admin): the organization stops using a firewall it runs. Its
 * agents go with it when `withAgents` (each removed as an agent is, which tells the firewall to
 * forget it), and are a refusal otherwise. The machine itself is left as it is.
 *
 * The row is marked `deleting` and goes once the firewall has taken its `agents.unpair` commands
 * (its next beats, `beatOfRemovedFirewall`), or after ten minutes in the nightly sweep. Until then
 * nothing else is handed to it, and the organization has no firewall: a new one can be added, or
 * agents ControlClaw creates.
 */
export async function removeAdoptedFirewall(organizationId: string, actorUserId: string, opts: { withAgents?: boolean } = {}, now = new Date()): Promise<{ removedAgents: number }> {
  const box = await adoptedFirewallOf(organizationId);
  const agents = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.provider, "adopted"), inArray(vm.role, ["openclaw", "gbrain"]), ne(vm.status, "deleting")),
  });
  if (agents.length && !opts.withAgents) {
    throw new AdoptRefused(`This firewall has ${agents.length} agent${agents.length === 1 ? "" : "s"} you run behind it. Remove ${agents.length === 1 ? "it" : "them"} first, or remove ${agents.length === 1 ? "it" : "them"} with the firewall.`);
  }
  // Out of `findOrgMitmBox` first: nothing new is queued for it from here on.
  await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, box.id));
  const { teardownAgentVm } = await import("./vm-teardown");
  for (const agent of agents) {
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, agent.id));
    // Queues `agents.unpair` to the firewall (by id, as it is `deleting` now) and removes the row.
    await teardownAgentVm({ ...agent, status: "deleting" }, actorUserId, { firewallId: box.id });
  }
  // What the firewall held (channel tokens, model keys, app connections) is out of the console's
  // reach from here on: marked gone and listed once on the overview, as when a firewall ControlClaw
  // created is torn down. Without it a channel stayed `active` with no agent and no firewall.
  const { forgetFirewallHeldSecrets } = await import("@/app/(mitm)/lib/firewall-forgotten.server");
  await forgetFirewallHeldSecrets(organizationId).catch((error) => console.error("[adopt] forget sweep failed", { organizationId, error }));
  const open = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.mitmVmId, box.id), inArray(firewallCommand.status, ["queued", "sent"]), eq(firewallCommand.action, "agents.unpair")), columns: { id: true } });
  // Nothing to tell it: the row goes now.
  if (!open) await db.delete(vm).where(eq(vm.id, box.id));
  console.info("[adopt] firewall removed", { organizationId, vmId: box.id, agents: agents.length, at: now.toISOString() });
  return { removedAgents: agents.length };
}

/**
 * The beat of a firewall being removed: it is handed its `agents.unpair` commands and nothing else,
 * and its row goes once none is left to hand out.
 */
export async function beatOfRemovedFirewall(box: VmRow, now: Date): Promise<{ command: { id: string; action: string; payload: Record<string, unknown> } | null }> {
  const { handoutNextCommand } = await import("@/app/(mitm)/lib/firewall-commands.server");
  const command = await handoutNextCommand(box.id, now, { only: ["agents.unpair"] });
  if (!command) {
    const left = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.status, "queued"), eq(firewallCommand.action, "agents.unpair")), columns: { id: true } });
    if (!left) await db.delete(vm).where(and(eq(vm.id, box.id), eq(vm.status, "deleting")));
  }
  return { command };
}

/** Removed firewalls whose beats never came to take their commands: gone after ten minutes. */
export async function sweepRemovedFirewalls(now = new Date()): Promise<number> {
  const rows = await db
    .delete(vm)
    .where(and(eq(vm.provider, "adopted"), eq(vm.role, "mitm"), eq(vm.status, "deleting"), lt(vm.updatedAt, new Date(now.getTime() - 10 * 60_000))))
    .returning({ id: vm.id });
  return rows.length;
}

/** Where browsers reach the firewall's pages. Written on the row and on the firewall (`pages.address`). */
export async function setPagesAddress(organizationId: string, name: string, userId: string | null): Promise<{ commandId: string }> {
  const box = await adoptedFirewallOf(organizationId);
  const n = name.trim().toLowerCase();
  if (!validPagesAddress(n)) throw new AdoptRefused("Use a hostname or an IPv4 address, with no port and no https://.", "BAD_REQUEST");
  await db.update(vm).set({ pagesAddress: n }).where(eq(vm.id, box.id));
  const { id } = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "pages.address", payload: { name: n }, requestedByUserId: userId });
  return { commandId: id };
}

// ---- Adopting an agent ------------------------------------------------------------------------

/** Where `controlclaw connect` reaches the firewall's pairing endpoint (`:8801`). */
export function pairUrlOf(box: Pick<VmRow, "pagesAddress" | "adoption">): string | null {
  // As the pages address: an address from a header the console cannot check is not offered.
  return pairUrlFor(box.pagesAddress, box.adoption?.seenFromTrusted === false ? null : box.adoption?.seenFrom);
}

/**
 * An adopted agent is removed: its firewall's yes for it (`approvedPaired`) and any wait for one go,
 * so the same id reported again is a new question, not an agent added and billed again.
 */
export async function forgetPairedApproval(firewallId: string, vmId: string): Promise<void> {
  const box = await db.query.vm.findFirst({ where: eq(vm.id, firewallId), columns: { adoption: true } });
  const a = box?.adoption;
  if (!a) return;
  const approved = (a.approvedPaired ?? []).filter((id) => id !== vmId);
  const waiting = (a.waitingPaired ?? []).filter((w) => w.vm_id !== vmId);
  if (approved.length === (a.approvedPaired ?? []).length && waiting.length === (a.waitingPaired ?? []).length) return;
  await patchAdoption(firewallId, { approvedPaired: approved, ...(waiting.length ? { waitingPaired: waiting } : {}) }, { remove: waiting.length ? [] : ["waitingPaired"] });
}

/** The command for an agent on another machine (byoc.md, "Where the agent can be"). */
export function connectCommand(firewall: string | null, url = consoleUrl()): string {
  return connectCommandFor(firewall, url);
}

/**
 * The pairing view's command, and what to do for an OpenClaw on the firewall's own machine, which
 * gets no code (`agentHereView`).
 */
function agentCommands(box: Pick<VmRow, "pagesAddress" | "adoption">): Pick<AdoptAgentView, "command" | "here" | "firewallAddress"> {
  const address = pairUrlOf(box);
  return { command: connectCommand(address), here: agentHereView(box.adoption?.install, consoleUrl()), firewallAddress: address };
}

/**
 * "Add an agent you run": the agent's row, then a pairing code from the firewall
 * (`agents.pair-code`). The code arrives on a later beat; `readAgentPairCode` shows it once.
 */
export async function createAdoptedAgent(
  organizationId: string,
  userId: string | null,
  input: { name: string; slug: string },
  now = new Date(),
): Promise<AdoptAgentView> {
  const box = await adoptedFirewallOf(organizationId);
  if (!box.adoption?.confirmedAt) throw new AdoptRefused("Confirm your firewall first: This is my machine, on the Firewall page.", "FORBIDDEN");
  // Past the included agents it is a line of its own: only when there is a price to bill it on.
  const { runGetAgentQuota } = await import("@/app/(agents)/lib/agent-quota.server");
  const quota = await runGetAgentQuota(organizationId);
  if (quota.remaining !== null && quota.remaining <= 0) await assertAdoptedPriceAvailable(organizationId);
  const clash = await db.query.vm.findFirst({
    where: and(eq(vm.name, input.slug), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    columns: { id: true },
  });
  if (clash) throw new AdoptRefused("That name is taken. Pick another one.");
  const id = cuid();
  const keys = generateEd25519Keypair();
  const expires = new Date(now.getTime() + ADOPT_CODE_TTL_MS);
  const commandId = cuid();
  try {
  await db.transaction(async (tx) => {
    await tx.insert(vm).values({
      id,
      organizationId,
      name: input.slug,
      domainSuffix: defaultDomainSuffix(),
      provider: "adopted",
      status: "creating",
      role: "openclaw",
      secured: true,
      ramGb: null,
      zone: null,
      serverType: null,
      saasPublicKey: keys.publicKey,
      saasPrivateKey: keys.privateKey,
      adoption: { level: "limited", pairingFirewallId: box.id, pairingExpiresAt: expires.toISOString(), pairingCommandId: commandId },
      createdAt: now,
    });
    await tx.insert(vmConfig).values({ id: cuid(), vmId: id, metadata: { displayName: input.name } });
  });
  } catch (error) {
    // `vm_unique_agent_name`: somebody took the name between the check and the insert.
    if (isUniqueViolation(error)) throw new AdoptRefused("That name is taken. Pick another one.");
    throw error;
  }
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "agents.pair-code",
    // The short name (plain and unique in the organization): the firewall names the agent by it in a
    // confirmation code's message (byoc.md), so the person sees the machine they know.
    payload: { vmId: id, name: input.slug, ttlMin: 10 },
    requestedByUserId: userId,
    now,
    id: commandId,
  });
  return { vmId: id, name: input.name, commandId, ...agentCommands(box) };
}

type PairingCodeStash = EncryptedSecret & { expiresAt: string | null };

/**
 * A pairing code coming back on a beat: taken out of the result before it is stored, kept
 * encrypted on the agent's row until the dialog shows it once. Returns the result to settle.
 */
export async function stashPairCode(box: Pick<VmRow, "id" | "organizationId">, result: FirewallResultInput): Promise<FirewallResultInput> {
  const code = typeof result.data?.code === "string" ? result.data.code : null;
  if (!code) return result;
  const command = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.id, result.command_id), eq(firewallCommand.mitmVmId, box.id)),
    columns: { action: true, payload: true, status: true },
  });
  if (command?.action !== "agents.pair-code") return result;
  // A result for a command that is settled already is a replayed beat: its code was handled.
  const unsettled = command.status === "sent" || command.status === "queued";
  const vmId = typeof command.payload?.vmId === "string" ? command.payload.vmId : null;
  const { code: _code, ...rest } = result.data ?? {};
  void _code;
  if (vmId && unsettled) {
    // Only the code of the newest request is kept: an older one the firewall answers late was
    // replaced on the firewall already (`renewAgentPairCode`). A code shown once is never shown again.
    const stash: PairingCodeStash = { ...encryptSecret(code), expiresAt: pairCodeExpiry(result.data?.expiresAt) };
    await patchAdoption(vmId, { pairingCode: stash, ...(stash.expiresAt ? { pairingExpiresAt: stash.expiresAt } : {}) }, {
      where: and(eq(vm.organizationId, box.organizationId), sql`${vm.adoption}->>'pairingCommandId' = ${result.command_id}`, sql`not (${vm.adoption} ? 'pairingCodeShownAt')`),
    });
  }
  return { ...result, data: rest };
}

/**
 * The firewall's `expiresAt` for a pairing code (epoch seconds, control-plane-contract.md) as an ISO
 * time, or null when it is not a number within the next hour: a code lives at most 60 minutes.
 */
export function pairCodeExpiry(raw: unknown, now = Date.now()): string | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const ms = raw * 1000;
  if (ms < now - 60_000 || ms > now + 61 * 60_000) return null;
  return new Date(ms).toISOString();
}

/** The agent's pairing code, once: read, it is wiped. */
export async function readAgentPairCode(organizationId: string, vmId: string, commandId: string): Promise<PairCodeState> {
  const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.provider, "adopted")) });
  if (!agent) throw new AdoptRefused("Agent not found.", "NOT_FOUND");
  if (agent.status !== "creating") return { state: "paired" };
  const stash = (agent.adoption as (VmAdoption & { pairingCode?: PairingCodeStash }) | null)?.pairingCode;
  if (stash) {
    const took = await patchAdoption(vmId, { pairingCodeShownAt: new Date().toISOString() }, { remove: ["pairingCode"], where: sql`${vm.adoption} ? 'pairingCode'` });
    if (!took) return { state: "shown" };
    return { state: "ready", code: decryptSecret(stash), expiresAt: stash.expiresAt };
  }
  if ((agent.adoption as { pairingCodeShownAt?: string } | null)?.pairingCodeShownAt) return { state: "shown" };
  // The newest request is the one that brings the code: a dialog holding an older id reads that one.
  const current = agent.adoption?.pairingCommandId ?? commandId;
  const command = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.id, current), eq(firewallCommand.organizationId, organizationId)),
    columns: { status: true, result: true },
  });
  if (!command) return { state: "failed", message: "Your firewall was not asked for a code. Try again." };
  if (command.status === "failed") return { state: "failed", message: command.result?.message || "Your firewall could not make a code." };
  if (command.status === "expired") return { state: "failed", message: "Your firewall did not answer. Check that it is running, then try again." };
  return { state: "waiting" };
}

/** A new code for an agent row still waiting to be paired (the first expired, or was lost). */
export async function renewAgentPairCode(organizationId: string, vmId: string, userId: string | null, now = new Date()): Promise<AdoptAgentView> {
  const box = await adoptedFirewallOf(organizationId);
  const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.provider, "adopted"), eq(vm.role, "openclaw")) });
  if (!agent) throw new AdoptRefused("Agent not found.", "NOT_FOUND");
  if (agent.status !== "creating") throw new AdoptRefused("This agent is paired already.");
  const cfg = await db.query.vmConfig.findFirst({ where: eq(vmConfig.vmId, vmId), columns: { metadata: true } });
  const name = cfg?.metadata?.displayName ?? agent.name;
  // A request still on its way is the answer: asking again would only replace the code it brings.
  const openId = agent.adoption?.pairingCommandId;
  if (openId && !agent.adoption?.pairingCode && !agent.adoption?.pairingCodeShownAt) {
    const open = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.id, openId), inArray(firewallCommand.status, ["queued", "sent"])), columns: { id: true } });
    if (open) return { vmId, name, commandId: open.id, ...agentCommands(box) };
  }
  const expires = new Date(now.getTime() + ADOPT_CODE_TTL_MS);
  const commandId = cuid();
  await patchAdoption(vmId, { pairingFirewallId: box.id, pairingExpiresAt: expires.toISOString(), pairingCommandId: commandId }, { remove: ["pairingCode", "pairingCodeShownAt"] });
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "agents.pair-code",
    payload: { vmId, name: agent.name, ttlMin: 10 },
    requestedByUserId: userId,
    now,
    id: commandId,
  });
  return { vmId, name, commandId, ...agentCommands(box) };
}

// ---- The beat ---------------------------------------------------------------------------------

/**
 * What an adopted firewall says on its beat: how it runs (`adopted`), the agents it paired
 * (`agents_paired`), and a standalone firewall's rules (`import`). Paired agents and the rules are
 * taken only once an owner or admin has said This is my machine; rules sent before that are kept
 * and imported when they say it (`confirmAdoptedFirewall`), since the firewall sends them only
 * until a beat is answered.
 */
export async function adoptedFromBeat(box: VmRow, beat: FirewallHeartbeat, now: Date): Promise<void> {
  if (box.provider !== "adopted") return;
  const a = box.adoption ?? { level: "limited" as const };
  if (beat.adopted) {
    const patch = {
      ...(beat.adopted.version != null && beat.adopted.version !== a.version ? { version: beat.adopted.version } : {}),
      ...(beat.adopted.install != null && beat.adopted.install !== a.install ? { install: beat.adopted.install } : {}),
      ...(beat.adopted.updater != null && beat.adopted.updater !== a.updater ? { updater: beat.adopted.updater } : {}),
    };
    if (Object.keys(patch).length) await patchAdoption(box.id, patch);
  }
  const confirmed = !!a.confirmedAt;
  if (beat.import && a.standalone && !a.importedAt) {
    if (confirmed) {
      // Once: the claim on `importedAt` is the gate, so two beats at once import one copy.
      const claimed = await patchAdoption(box.id, { importedAt: now.toISOString() }, { remove: ["pendingImport"], where: sql`not (coalesce(${vm.adoption}, '{}'::jsonb) ? 'importedAt')` });
      if (claimed) {
        await importStandaloneRules(box, beat.import.rules);
        await ackImport(box, now);
      }
    } else if (!a.pendingImport) {
      // Parked on the row until confirmation: only the fields the import reads, and only while it
      // stays small. A larger one is not parked; the firewall sends it again after confirmation.
      const rules = beat.import.rules.map(importRuleFields);
      if (JSON.stringify(rules).length <= PENDING_IMPORT_MAX_BYTES) await patchAdoption(box.id, { pendingImport: { rules } });
    }
  } else if (beat.import && confirmed && a.importedAt) {
    // Taken already, and the firewall still sends it: its ack was lost or has not gone yet.
    await ackImport(box, now);
  }
  // Agents the firewall paired itself, before anybody confirmed it: held, and added on confirmation.
  if (!confirmed && beat.agents_paired?.length) {
    const own = beat.agents_paired
      .filter((p) => p.origin === "firewall")
      .map((p) => ({ vm_id: p.vm_id, public_key: p.public_key, agent_addr: p.agent_addr ?? null, private_ip: p.private_ip ?? null, mode: p.mode ?? null, paired_at: p.paired_at ?? null, name: p.name ?? null }));
    const before = JSON.stringify(a.pendingPaired ?? []);
    if (own.length && JSON.stringify(own) !== before) await patchAdoption(box.id, { pendingPaired: own.slice(0, PAIRED_HELD_MAX) });
  }
  // A beat lists every agent the firewall has paired, so a row it leaves out was unpaired on its
  // machine (F3), an empty list included (control-plane-contract.md). Before the newcomers get rows,
  // so one is still told from the rows there were. A beat with no list says nothing: the firewall
  // leaves it out when its own store cannot be read, and a firewall before 0.15.2 left out an empty one.
  if (confirmed && Array.isArray(beat.agents_paired)) await markUnpairedAgents(box, beat.agents_paired, now);
  else if (confirmed) await forgetFirstMisses(box);
  if (confirmed && beat.agents_paired?.length) {
    const fresh = await db.query.vm.findFirst({ where: eq(vm.id, box.id), columns: { adoption: true } });
    await takePairedAgents({ ...box, adoption: fresh?.adoption ?? a }, beat.agents_paired, now);
  }
}

type PairedFromBeat = NonNullable<FirewallHeartbeat["agents_paired"]>[number];

/**
 * Agent rows of this firewall it no longer lists as paired get `unpairedAt`, and the id their machine
 * paired again as (`replacedBy`): an agent the firewall paired itself after the row was paired, with
 * no row yet, at the same address (host and port), or the only such newcomer. A row listed again
 * loses both. Run before `takePairedAgents`, so the newcomers have no rows yet. The agent's page then
 * says what happened and offers Remove (F3): the firewall no longer has its key, so the row can do
 * nothing, and while it stays it may hold the plan's place the new pairing waits for.
 */
export async function markUnpairedAgents(box: VmRow, paired: PairedFromBeat[], now: Date): Promise<void> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, box.organizationId), eq(vm.provider, "adopted"), eq(vm.role, "openclaw"), eq(vm.status, "running"), isNotNull(vm.vmPublicKey)),
    columns: { id: true, adoption: true, agentAddr: true, privateIp: true, createdAt: true },
  });
  const mine = rows.filter((r) => r.adoption?.pairingFirewallId === box.id);
  const listed = new Set(paired.map((p) => p.vm_id));
  // Any row of the organization's, in any state, is not a newcomer.
  const ids = paired.map((p) => p.vm_id);
  const known = new Set(ids.length ? (await db.query.vm.findMany({ where: and(eq(vm.organizationId, box.organizationId), inArray(vm.id, ids)), columns: { id: true } })).map((r) => r.id) : []);
  for (const r of mine) {
    const a = r.adoption!;
    if (listed.has(r.id)) {
      if (a.unpairedAt || a.missingSince || a.replacedBy) await patchAdoption(r.id, {}, { remove: ["unpairedAt", "replacedBy", "replacedHow", "missingSince"] });
      continue;
    }
    if (a.unpairedAt) continue;
    const since = Date.parse(a.pairedAt ?? r.createdAt.toISOString());
    // Newcomers: paired by the firewall itself after this row, and not a row yet.
    const newer = paired.filter((p) => p.origin === "firewall" && !known.has(p.vm_id) && (p.paired_at ? p.paired_at * 1000 : now.getTime()) >= since);
    const same = newer.filter((p) => !!r.agentAddr && pairedAddr(p) === r.agentAddr);
    // Else the only newcomer, in the same mode: a guess (another machine may have paired meanwhile),
    // which the page words as one (review N4).
    const alike = newer.filter((p) => !a.mode || !p.mode || p.mode === a.mode);
    const found = same[0] ? { by: same[0].vm_id, how: "address" as const } : alike.length === 1 ? { by: alike[0]!.vm_id, how: "only-new" as const } : null;
    // What an earlier beat named stays only while the firewall still lists it: that newcomer has its own
    // row by now, so it is no longer found as one. A match at its address is never replaced by a guess
    // (another machine paired meanwhile, review 899, 2). An earlier guess with another newcomer next to
    // it is one of several: then none is named.
    const earlier = a.replacedBy && listed.has(a.replacedBy) ? { by: a.replacedBy, how: a.replacedHow ?? null } : null;
    const severalGuesses = !!earlier && (alike.some((p) => p.vm_id !== earlier.by) || (!!found && found.by !== earlier.by));
    const pick = found?.how === "address" ? found : earlier?.how === "address" ? earlier : earlier ? (severalGuesses ? null : earlier) : found;
    const by = pick?.by ?? null;
    const how = pick?.how ?? null;
    // Marked only when a second beat, a minute or more later, leaves it out too: one beat built
    // before a pairing was written (or arriving out of order) never marks a working agent. The new
    // pairing is told on the first miss, before it gets a row.
    const missing = a.missingSince ? Date.parse(a.missingSince) : NaN;
    if (!Number.isFinite(missing)) {
      await patchAdoption(r.id, { missingSince: now.toISOString(), replacedBy: by, replacedHow: how });
      continue;
    }
    if (now.getTime() - missing < UNPAIRED_AFTER_MS) continue;
    await patchAdoption(r.id, { unpairedAt: now.toISOString(), replacedBy: by, replacedHow: how });
    console.info("[adopt] an agent is no longer paired on its firewall", { organizationId: box.organizationId, vmId: r.id, replacedBy: by });
  }
}

/**
 * A beat with no list between two that leave a row out: the misses are no longer one after the other,
 * so the next miss counts as a first one again (review N5). Only rows with a first miss are touched.
 */
export async function forgetFirstMisses(box: VmRow): Promise<void> {
  await db
    .update(vm)
    // The replacement named on that miss stays: by the next miss that newcomer has its own row and is
    // not found again, and it is kept only while the firewall still lists it (markUnpairedAgents).
    .set({ adoption: sql`${vm.adoption} - 'missingSince'` as unknown as VmAdoption })
    .where(
      and(
        eq(vm.organizationId, box.organizationId),
        eq(vm.provider, "adopted"),
        sql`${vm.adoption}->>'pairingFirewallId' = ${box.id}`,
        sql`(${vm.adoption}->>'missingSince') is not null`,
        sql`(${vm.adoption}->>'unpairedAt') is null`,
      ),
    );
}

/** How long an agent must be left out of its firewall's list, over two beats or more, to be marked unpaired. */
export const UNPAIRED_AFTER_MS = 60_000;

/** The most a not-yet-confirmed firewall may park on its row as rules to import. */
const PENDING_IMPORT_MAX_BYTES = 256 * 1024;

type ImportRule = NonNullable<FirewallHeartbeat["import"]>["rules"][number];

/** The fields the import reads, and nothing else a firewall sent with them. */
function importRuleFields(r: ImportRule): ImportRule {
  return {
    name: r.name,
    match_domain: r.match_domain,
    ...(r.match_path != null ? { match_path: r.match_path } : {}),
    ...(r.match_method != null ? { match_method: r.match_method } : {}),
    ...(r.match_port != null ? { match_port: r.match_port } : {}),
    effect: r.effect,
    ...(r.priority != null ? { priority: r.priority } : {}),
    ...(r.ai_review != null ? { ai_review: r.ai_review } : {}),
    ...(r.ai_policy != null ? { ai_policy: r.ai_policy } : {}),
  };
}

async function importStandaloneRules(box: VmRow, rules: NonNullable<FirewallHeartbeat["import"]>["rules"]): Promise<void> {
  if (rules.length === 0) return;
  await db.insert(egressRule).values(
    rules.map((r) => ({
      id: cuid(),
      organizationId: box.organizationId,
      vmId: null,
      name: r.name,
      matchDomain: r.match_domain,
      matchPath: r.match_path ?? null,
      matchMethod: r.match_method ?? null,
      matchPort: r.effect === "tunnel" ? (r.match_port ?? null) : null,
      effect: r.effect,
      priority: r.priority ?? 1000,
      aiReview: r.ai_review === true && (r.effect === "allow" || r.effect === "require_permission"),
      aiPolicy: r.effect === "require_permission" ? (r.ai_policy ?? null) : null,
    })),
  );
  console.info("[adopt] imported a standalone firewall's rules", { organizationId: box.organizationId, count: rules.length });
}

/** A handle for an agent the firewall paired itself: from its id, unique across ControlClaw. */
function firewallAgentHandle(vmId: string, attempt: number): string {
  const tail = vmId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-8);
  return attempt === 0 ? `agent-${tail}` : `agent-${tail}-${cuid().slice(0, 4).toLowerCase()}`;
}

/**
 * Add an agent the firewall paired itself (`origin: firewall`) as an adopted agent. The caller has
 * decided the plan has room (`takePairedAgents`). False when no free handle was found.
 */
async function addFirewallAgent(box: VmRow, p: NonNullable<FirewallHeartbeat["agents_paired"]>[number], facts: Partial<VmAdoption>, now: Date): Promise<boolean> {
  const keys = generateEd25519Keypair();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const inserted = await db
        .insert(vm)
        .values({
          id: p.vm_id,
          organizationId: box.organizationId,
          name: firewallAgentHandle(p.vm_id, attempt),
          domainSuffix: defaultDomainSuffix(),
          provider: "adopted",
          status: "running",
          role: "openclaw",
          secured: true,
          vmPublicKey: p.public_key,
          agentAddr: pairedAddr(p),
          privateIp: p.private_ip ?? null,
          saasPublicKey: keys.publicKey,
          saasPrivateKey: keys.privateKey,
          adoption: { level: "limited", pairingFirewallId: box.id, ...facts },
          createdAt: now,
        })
        .onConflictDoNothing({ target: vm.id })
        .returning({ id: vm.id });
      if (inserted.length) {
        await db.insert(vmConfig).values({ id: cuid(), vmId: p.vm_id, metadata: { displayName: plainText(p.name, 64) || p.vm_id } }).onConflictDoNothing();
        console.info("[adopt] added an agent the firewall paired itself", { organizationId: box.organizationId, vmId: p.vm_id });
      }
      return true;
    } catch (error) {
      // `vm_unique_agent_name`: the handle is somebody's already; try another.
      if (!isUniqueViolation(error)) throw error;
    }
  }
  // Three handles taken: not added, and counted with those the limit stopped.
  console.warn("[adopt] no free handle for an agent the firewall paired itself", { vmId: p.vm_id });
  return false;
}

/**
 * `agents_paired`: a key is taken only for an agent row this firewall was asked to pair, still
 * waiting (`creating`), and only once. A standalone firewall's agents from before adoption become
 * rows of their own, in the ten minutes after its rules were imported.
 */
async function takePairedAgents(box: VmRow, paired: NonNullable<FirewallHeartbeat["agents_paired"]>, now: Date): Promise<void> {
  const ids = paired.map((p) => p.vm_id);
  const rows = await db.query.vm.findMany({ where: and(inArray(vm.id, ids), eq(vm.organizationId, box.organizationId)) });
  const byId = new Map(rows.map((r) => [r.id, r]));
  let notAdded = 0;
  let changed = false;
  /** Agents beyond the included ones, waiting for a person (`approvePairedAgents`). */
  const waiting: PairedEntry[] = [];
  const approved = new Set(box.adoption?.approvedPaired ?? []);
  const { runGetAgentQuota } = await import("@/app/(agents)/lib/agent-quota.server");
  for (const p of paired) {
    const row = byId.get(p.vm_id);
    const mode = p.mode ?? null;
    const facts = {
      ...(mode ? { mode, egress: egressOfMode(mode) ?? undefined } : {}),
      seenFrom: p.private_ip ?? undefined,
      fingerprint: (await keyFingerprint(p.public_key)) ?? undefined,
      pairedAt: p.paired_at ? new Date(p.paired_at * 1000).toISOString() : now.toISOString(),
    };
    if (!row) {
      // Only an agent the firewall paired itself becomes a row here: one paired with a console
      // code has its row already, and a console code for a row that is gone adds nothing.
      if (p.origin !== "firewall") continue;
      // Within the included places it is added; past them, on a plan that bills extras, a person
      // says yes first (it is a new line on the bill); with no room at all it is not added.
      const quota = await runGetAgentQuota(box.organizationId);
      if (!quota.canCreate) notAdded++;
      else if (quota.remaining === null || quota.remaining > 0 || approved.has(p.vm_id)) {
        if (await addFirewallAgent(box, p, facts, now)) changed = true;
        else notAdded++;
      } else waiting.push(pairedEntry(p));
      continue;
    }
    if (row.provider !== "adopted" || row.role !== "openclaw" || row.adoption?.pairingFirewallId !== box.id) continue;
    if (row.vmPublicKey) {
      // Write-once: the same key may move address (a WireGuard address handed out again); a
      // different key is never taken.
      if (row.vmPublicKey.trim() !== p.public_key.trim()) {
        console.warn("[adopt] a paired agent came back with another key; ignored", { vmId: row.id });
        continue;
      }
      if (pairedAddr(p) !== row.agentAddr || (p.private_ip ?? null) !== row.privateIp) {
        await db.update(vm).set({ agentAddr: pairedAddr(p), privateIp: p.private_ip ?? null }).where(eq(vm.id, row.id));
      }
      continue;
    }
    if (row.status !== "creating") continue;
    const paired = await db
      .update(vm)
      .set({ vmPublicKey: p.public_key, agentAddr: pairedAddr(p), privateIp: p.private_ip ?? null, status: "running" })
      .where(and(eq(vm.id, row.id), eq(vm.status, "creating"), isNull(vm.vmPublicKey)))
      .returning({ id: vm.id });
    if (paired.length === 0) continue;
    changed = true;
    await patchAdoption(row.id, facts, { remove: ["pairingCode"] });
    console.info("[adopt] agent paired", { organizationId: box.organizationId, vmId: row.id, mode });
  }
  // Said on the Firewall page: "N agents paired on the firewall are not added: your plan's limit".
  const had = box.adoption?.notAdded?.count ?? 0;
  if (notAdded !== had) {
    if (notAdded > 0) await patchAdoption(box.id, { notAdded: { count: notAdded, at: now.toISOString() } });
    else await patchAdoption(box.id, {}, { remove: ["notAdded"] });
  }
  // Said on the Agents page: "N agents paired on your firewall are waiting: Add them".
  const before = JSON.stringify(box.adoption?.waitingPaired ?? []);
  const after = waiting.slice(0, PAIRED_HELD_MAX);
  if (JSON.stringify(after) !== before) {
    if (after.length) await patchAdoption(box.id, { waitingPaired: after });
    else await patchAdoption(box.id, {}, { remove: ["waitingPaired"] });
  }
  // The bill follows the agents at once, not at the next unrelated change (byoc.md §12).
  if (changed) await billing.syncAgentBilling(box.organizationId).catch((error) => console.error("[adopt] billing sync failed", { organizationId: box.organizationId, error }));
}

type PairedEntry = NonNullable<VmAdoption["waitingPaired"]>[number];
/** At most this many held or waiting agents are kept on the firewall's row. */
const PAIRED_HELD_MAX = 50;

function pairedEntry(p: NonNullable<FirewallHeartbeat["agents_paired"]>[number]): PairedEntry {
  return { vm_id: p.vm_id, public_key: p.public_key, agent_addr: p.agent_addr ?? null, private_ip: p.private_ip ?? null, mode: p.mode ?? null, paired_at: p.paired_at ?? null };
}

/**
 * An agent past the plan's included ones is billed on the adopted line; without its Stripe price it
 * would run unbilled, so it is not added (the live prices are the owner's step before BYOC is turned
 * on in the cloud, byoc.md).
 */
export async function assertAdoptedPriceAvailable(organizationId: string): Promise<void> {
  const price = await billing.adoptedAgentPrice(organizationId);
  if (price && !price.available) {
    throw new AdoptRefused("ControlClaw can't bill an agent you run past your plan's included ones yet. Contact support.", "FORBIDDEN");
  }
}

/**
 * "Add them": an owner or admin says yes to the agents the firewall paired itself beyond the plan's
 * included ones. They are added now and billed as agents you run.
 */
export async function approvePairedAgents(organizationId: string, now = new Date()): Promise<{ added: number }> {
  const box = await adoptedFirewallOf(organizationId);
  if (!box.adoption?.confirmedAt) throw new AdoptRefused("Confirm your firewall first: This is my machine, on the Firewall page.", "FORBIDDEN");
  const waiting = box.adoption.waitingPaired ?? [];
  if (!waiting.length) return { added: 0 };
  // Past the included places they are billed on the adopted line: only with its price.
  const { runGetAgentQuota } = await import("@/app/(agents)/lib/agent-quota.server");
  const quota = await runGetAgentQuota(organizationId);
  if (quota.remaining !== null && quota.remaining < waiting.length) await assertAdoptedPriceAvailable(organizationId);
  const approvedPaired = [...new Set([...(box.adoption.approvedPaired ?? []), ...waiting.map((w) => w.vm_id)])].slice(-PAIRED_HELD_MAX * 4);
  await patchAdoption(box.id, { approvedPaired });
  const before = await db.select({ id: vm.id }).from(vm).where(inArray(vm.id, waiting.map((w) => w.vm_id)));
  await takePairedAgents({ ...box, adoption: { ...box.adoption, approvedPaired } }, waiting.map((w) => ({ ...w, origin: "firewall" as const })), now);
  const after = await db.select({ id: vm.id }).from(vm).where(inArray(vm.id, waiting.map((w) => w.vm_id)));
  return { added: after.length - before.length };
}

/** What the org's firewall last said about reaching one agent (`agents_reach`). */
export async function adoptedReach(organizationId: string, vmId: string): Promise<VmAgentReach | null> {
  const box = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")), columns: { agentsReach: true } });
  return box?.agentsReach?.agents[vmId] ?? null;
}

/** Agent rows whose pairing code was never used, an hour after it expired (the nightly `prune-stats` job). */
export async function sweepUnpairedAgents(now = new Date()): Promise<number> {
  const rows = await db
    .delete(vm)
    .where(
      and(
        eq(vm.provider, "adopted"),
        eq(vm.role, "openclaw"),
        eq(vm.status, "creating"),
        isNull(vm.vmPublicKey),
        lt(vm.createdAt, new Date(now.getTime() - 70 * 60_000)),
        // Only a well-formed time is cast: one bad value must not throw the whole sweep. A row with
        // none (or a bad one) goes by when it was made.
        sql`coalesce(case when ${vm.adoption}->>'pairingExpiresAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$' then (${vm.adoption}->>'pairingExpiresAt')::timestamptz end, ${vm.createdAt}) < ${new Date(now.getTime() - 60 * 60_000)}`,
      ),
    )
    .returning({ id: vm.id });
  return rows.length;
}
