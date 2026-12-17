import { phoneAccount } from "@/lib/db/schema/phone";
import { agentmailOrg, agentmailInbox } from "@/lib/db/schema/agentmail";
import { poolLabels } from "./ready-pool";
import { acmeEmailVars, firstProvisionVars } from "./provisioning-vars";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { vm, vmConfig, type VmAnsibleSource, type VmRole } from "@/lib/db/schema/vm";
import { brain } from "@/lib/db/schema/brain";
import { egressRule } from "@/lib/db/schema/mitm";
import { generateEd25519Keypair, generateBootstrapToken } from "./crypto";
import { PROD_ANSIBLE_BRANCH, ansibleUpdateAllowUnverified } from "./ansible-source";
import { consoleCallbackUrl } from "./callback-url";
import { assertCreatePrerequisites } from "./create-preflight";
import { isProductionDeployment, protectionOffSwitch } from "@/lib/runtime-env";
import {
  DEFAULT_ANSIBLE_REPO,
  PROD_ANSIBLE_REPO,
  type CloudInitOpts,
  HetznerApiError,
  applyFirewallToServer,
  buildMitmCloudInit,
  createEgressFirewall,
  createNetwork,
  createServer,
  deleteNetwork,
  deleteFirewall,
  deleteFirewallWithRetry,
  deleteServer,
  egressFirewallRules,
  firewallRulesMatch,
  getFirewall,
  getFirewallId,
  getProxyIp,
  getServer,
  probeNetwork,
  probeServer,
  removeFirewallFromServer,
  setFirewallRules,
} from "./hetzner";
import { agentHostname, defaultDomainSuffix, hostLabels } from "@/app/(agents)/lib/agent-domain";
import { isReservedAgentSlug } from "@/app/(agents)/lib/agents.schema";
import { releaseSshFirewallsFor } from "@/app/(ssh)/lib/ssh-access.server";
import { killSwitchRulesFor } from "@/app/(kill)/lib/kill-switch.server";
import { forgetFirewallHeldSecrets } from "@/app/(mitm)/lib/firewall-forgotten.server";
import { BRAIN_RULE_PRIORITY_ALLOW, BRAIN_RULE_PRIORITY_BLOCK } from "@/app/(mitm)/lib/brain-rules";
import { assertRecoveryKeyForFirstBox, luksVars, orgRecoveryPublicKey } from "./disk-encryption";
import {
  DEFAULT_BOX_SIZE,
  DEFAULT_LOCATION,
  FIREWALL_BOX_SIZE,
  type BoxSizeId,
  type HetznerLocation,
  type NetworkZone,
  type ServerTypeName,
  LOCATIONS,
  boxSize,
  isHetznerLocation,
  locationLabel,
  locationsInZone,
  networkZoneOf,
  regionOf,
  sizesForPlan,
} from "./box-sizes";
import { placementAlternatives, serverTypeCandidatesFor } from "./capacity.server";
export { IDLE_FIREWALL_USD_PER_DAY } from "@/app/(vm)/rpc/vm.schema";

// Defined in a leaf module so `disk-encryption.ts` can throw it without importing this file;
// re-exported here because every existing caller imports it from provisioning.
export { ProvisioningError } from "./provisioning-error";
import { ProvisioningError } from "./provisioning-error";

/** Shown to the person who picked the name; the hostname is unique across every organisation. */
export const AGENT_NAME_TAKEN = "This agent name is already in use. Pick another one.";

/** Postgres unique_violation (23505), whichever driver wrapped it. */
export function isUniqueViolation(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; e && typeof e === "object" && depth < 5; depth++) {
    if ((e as { code?: string }).code === "23505") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

export async function writeProvisionRow(values: typeof vm.$inferInsert, reuse: boolean) {
  if (!reuse) { await db.insert(vm).values(values); return; }
  const rows = await db.update(vm).set(values).where(and(eq(vm.id, values.id),
    eq(vm.organizationId, values.organizationId), eq(vm.role, values.role!), isNull(vm.hetznerServerId))).returning({ id: vm.id });
  if (rows.length !== 1) throw new ProvisioningError("pool_cold_row_scope");
}

const ORG_NET_RANGE = "10.0.0.0/16";

/**
 * Where an organisation's boxes live, and how much of that is already settled.
 *
 * The constraint this exists to enforce: the org's agents and its firewall share one private
 * network (`cc-<orgId>`), a Hetzner subnet belongs to exactly one network zone, and a server can
 * only join a network with a subnet in its own zone. So the FIRST box an org creates picks the zone
 * for good, and every later box is confined to the locations in it.
 *
 * `zone` is null only for an organisation with no boxes at all — then any location is open.
 */
export type OrgPlacement = {
  zone: NetworkZone | null;
  /** Where the box that fixed the zone lives, so the UI can say which one did it. */
  pinnedBy: { location: HetznerLocation; role: VmRole; name: string } | null;
};

/**
 * Read the zone an org is pinned to, preferring the firewall (it is the box that owns the network)
 * and falling back to any agent for an org that predates the two-box model.
 *
 * `internal_zone` holds the Hetzner location and has since the column existed, so every row written
 * before this feature reads back as `nbg1` → eu-central. A row with neither a usable location nor a
 * recognisable region is treated as unpinned rather than guessed at: refusing to create an agent
 * over a column we cannot read would be worse than letting Hetzner reject the network attach.
 */
export async function orgPlacement(organizationId: string): Promise<OrgPlacement> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), ne(vm.status, "deleting")),
    columns: { role: true, name: true, internalZone: true, zone: true },
  });
  // The firewall owns the network, so it is the authority when there is one.
  const ordered = [...rows].sort((a, b) => (a.role === "mitm" ? -1 : 0) - (b.role === "mitm" ? -1 : 0));
  for (const row of ordered) {
    const location = row.internalZone;
    if (location && isHetznerLocation(location)) {
      return { zone: networkZoneOf(location), pinnedBy: { location, role: row.role, name: row.name } };
    }
    // Pre-location rows: the coarse region is the only thing recorded. "eu" only ever meant nbg1,
    // and the other regions go through the same map the firewall rebuild uses — reading them as
    // unpinned would let the next agent default to Nuremberg, pass the zone check, and only fail at
    // Hetzner's subnet attach, after the server is paid for.
    const fromRegion = firstLocationOfRegion(row.zone);
    if (fromRegion) {
      return { zone: networkZoneOf(fromRegion), pinnedBy: { location: fromRegion, role: row.role, name: row.name } };
    }
  }
  return { zone: null, pinnedBy: null };
}

/**
 * A location for a row that recorded only the coarse region. Used by the firewall rebuild, which must
 * land in the org's existing network zone or not happen at all. Null for a region we do not map.
 */
function firstLocationOfRegion(region: string | null): HetznerLocation | null {
  if (!region) return null;
  return LOCATIONS.find((l) => l.region === region)?.id ?? null;
}

/**
 * Refuse a location outside the zone the organisation is already pinned to, with a message that
 * says which box pinned it and what is still open. The oRPC handler filters the picker to the same
 * set, so reaching this means a hand-made call or a race with the org's first agent.
 */
function assertLocationInZone(location: HetznerLocation, placement: OrgPlacement): void {
  if (!placement.zone || networkZoneOf(location) === placement.zone) return;
  const open = locationsInZone(placement.zone).map((l) => l.city).join(", ");
  throw new ProvisioningError(
    `Your agents share one private network with your firewall, so they all have to be in the same region. ` +
      `${placement.pinnedBy ? `"${placement.pinnedBy.name}" is in ${locationLabel(placement.pinnedBy.location)}` : "This organization is already placed"}, ` +
      `so a new agent can go in: ${open}. ${locationLabel(location)} would need a separate firewall.`,
  );
}

/**
 * Turn Hetzner's 412 `resource_unavailable` into something a person can act on: the size and place
 * they asked for, and where that size IS in stock inside their zone.
 *
 * Deliberately a refusal and not a substitution. Quietly building a different size, or building in
 * a different city, would be a box the customer did not ask for — with different specs, a different
 * price to us, and (across zones) one that cannot even join their network.
 */
async function outOfStockError(opts: {
  size: BoxSizeId;
  location: HetznerLocation;
  plan: BoxSizeId[];
  zoneLocked: boolean;
  cause: unknown;
}): Promise<ProvisioningError> {
  const label = boxSize(opts.size)?.label ?? opts.size;
  const where = locationLabel(opts.location);
  let suggestion = "Try another size, or the same size in a different city.";
  try {
    const alt = await placementAlternatives({
      size: opts.size,
      location: opts.location,
      sizes: opts.plan,
      zoneLocked: opts.zoneLocked,
    });
    const parts: string[] = [];
    if (alt.sameSizeElsewhere.length) {
      parts.push(`${label} is available in ${alt.sameSizeElsewhere.map((l) => locationLabel(l)).join(" or ")}`);
    }
    if (alt.otherSizesHere.length) {
      parts.push(`${alt.otherSizesHere.map((sizeId) => boxSize(sizeId)?.label ?? sizeId).join(" and ")} ${alt.otherSizesHere.length === 1 ? "is" : "are"} available in ${where}`);
    }
    if (parts.length) suggestion = `${parts.join(", and ")}.`;
  } catch (error) {
    // Suggestions are a nicety; the refusal itself is the point.
    console.warn("[provisioning] could not work out placement alternatives", error);
  }
  // "cannot give us", not "has none left": every candidate being refused can mean sold out (412) or
  // not sold there at all (422), and the customer does not need to know which.
  return new ProvisioningError(
    `Hetzner cannot give us a ${label} machine in ${where} right now. Nothing was created and you were not charged. ${suggestion}`,
    { cause: opts.cause },
  );
}

/**
 * "Hetzner will not build this type here, right now." Two distinct answers mean it, both measured
 * (see the table in `capacity.server.ts`):
 *
 * - **412 `resource_unavailable`** — sold out. `cx23`/`cx33`/`cx43` in `hel1` on 2026-09-28.
 * - **422 `invalid_input`, "unsupported location for server type"** — not sold there at all:
 *   withdrawn from the location, though still listed for it. `cpx21`/`cpx31`/`cpx41` in `nbg1`.
 *
 * Both are pre-creation refusals: nothing was built, so trying the next candidate is safe. Any other
 * 422 `invalid_input` is a real bug in our request and must not be swallowed, which is why the
 * message is checked and not just the code.
 */
export function isUnbuildableHere(error: unknown): boolean {
  if (!(error instanceof HetznerApiError)) return false;
  if (error.code === "resource_unavailable") return true;
  return error.code === "invalid_input" && /unsupported location for server type/i.test(error.message);
}

/**
 * Create the server for a size, trying the tier's candidate types in catalogue order and stopping at
 * the first Hetzner actually builds.
 *
 * This loop is the whole answer to "is it in stock", because Hetzner's own metadata is not: its
 * `available` flag under-reports (it called the entire `cx` line empty in `nbg1` and `fsn1` while
 * building every one of them) and its `supported` list over-reports. Believing the flag would have
 * moved every EU customer off a €6.49 `cx23` and onto a €22.99 `cpx22` for the same 4 GB size, so the
 * cheapest candidate is always attempted first and only a real refusal moves on.
 *
 * Not a substitution of what the user picked: every candidate for a tier has the same RAM, and the
 * catalogue orders them so a later one is never worse (at least as much vCPU and disk). What they
 * chose was a size in a city, and that is what they get.
 *
 * Rethrows the LAST refusal when every candidate is refused, so the caller can turn it into an
 * out-of-stock message.
 */
async function createServerForSize(
  candidates: ServerTypeName[],
  make: (serverType: ServerTypeName) => Promise<CreateServerResult>,
): Promise<{ result: CreateServerResult; serverType: ServerTypeName }> {
  let last: unknown;
  for (const serverType of candidates) {
    try {
      return { result: await make(serverType), serverType };
    } catch (error) {
      if (!isUnbuildableHere(error)) throw error;
      console.warn(`[provisioning] ${serverType} refused here, trying the next candidate`, (error as Error).message);
      last = error;
    }
  }
  throw last ?? new ProvisioningError("no server type was available for this size");
}

/** What `createServer` resolves to. Named so `createServerForSize` can be generic over the callers. */
type CreateServerResult = Awaited<ReturnType<typeof createServer>>;

/**
 * Where a DEV-SECURED pair gets its Ansible: the public test mirror by default, or whatever
 * `DEV_SECURED_ANSIBLE_REPO` names — an agent box that cannot push to GitHub serves the staged
 * repo over its own tunnel instead (`scripts/dev-stage-bundles.sh --serve`).
 *
 * The one thing it may never be is the production repo. Not because another URL is safer, but
 * because the whole mode is "this is not a production box": a pair built from the production repo
 * IS a production box, and calling it a dev one would be the lie the label exists to prevent.
 */
export function devSecuredRepo(): string {
  return process.env.DEV_SECURED_ANSIBLE_REPO?.trim() || DEFAULT_ANSIBLE_REPO;
}

/**
 * A DEV-SECURED pair: a full agent + firewall pair, disk encryption, mitm egress routing, on-box
 * keygen — everything a secured pair has — built from a branch of `devSecuredRepo()` instead of
 * the pinned production repo. It is how a box tests vm-agent / mitm-agent changes on
 * real hardware before they are merged, which a secured pair cannot do (pinned to prod main) and
 * an unsecured box cannot do either (no firewall at all).
 *
 * `DEV_SECURED_ANSIBLE_BRANCH=<branch>` turns it on for every box the deployment creates. Same
 * blast radius as `ALLOW_UNSECURED_AGENTS`: ignored on Vercel production, so a stray env var on
 * the production control plane cannot build a customer's pair from an unaudited branch.
 *
 * Returns null when the mode is off — every caller then falls through to the production pin.
 */
export function devSecuredSource(): { repoUrl: string; branch: string } | null {
  const branch = process.env.DEV_SECURED_ANSIBLE_BRANCH?.trim();
  if (!branch) return null;
  if (isProductionDeployment()) {
    console.error("DEV_SECURED_ANSIBLE_BRANCH is set in production or on a self-hosted console — ignoring, provisioning from the pinned repo");
    return null;
  }
  if (branch === "main" || branch === "prod") {
    // Those two are the repo's own published refs; a dev round belongs on a branch of its own so
    // `scripts/dev-stage-bundles.sh` never has to force-push over something a box may be pulling.
    throw new ProvisioningError("DEV_SECURED_ANSIBLE_BRANCH cannot be 'main' or 'prod' — use a dev branch");
  }
  const repoUrl = devSecuredRepo();
  console.warn(`DEV_SECURED_ANSIBLE_BRANCH=${branch} on ${repoUrl} — provisioning DEV-SECURED pairs (dev only)`);
  return { repoUrl, branch };
}

/**
 * Enforce the secured/unsecured invariant (security-design.md → "Development & unsecured
 * VPSes"): a secured/production box can NEVER be pointed at @unstable, an alternate repo,
 * or an unencrypted disk. Dev boxes may opt out (no guarantee — surfaced to the user).
 *
 * `devSecured` is the third mode, and it moves exactly two things: the repo may be any repo that
 * is not the production one, and the branch may be anything but that repo's published refs. Disk
 * encryption is still mandatory, and the flag comes from `devSecuredSource()`, which is already
 * off on Vercel production. A caller's own `repoUrl` / `branch` never arrives here as
 * `devSecured`: those are checked against the secured rules exactly as before.
 */
export function assertSecuredProvisioning(opts: {
  secured: boolean;
  repoUrl?: string;
  branch?: string;
  skipEncryption?: boolean;
  devSecured?: boolean;
}): void {
  if (!opts.secured) return;
  if (opts.skipEncryption) {
    throw new ProvisioningError("secured boxes cannot disable disk encryption");
  }
  if (opts.devSecured) {
    if (isProductionDeployment()) {
      throw new ProvisioningError("dev-secured boxes cannot be provisioned from production");
    }
    if (!opts.repoUrl || opts.repoUrl === PROD_ANSIBLE_REPO) {
      throw new ProvisioningError("dev-secured boxes must name a repo, and never the production one");
    }
    if (opts.branch === "main" || opts.branch === "prod") {
      throw new ProvisioningError("dev-secured boxes must name a dev branch");
    }
    return;
  }
  if (opts.repoUrl && opts.repoUrl !== PROD_ANSIBLE_REPO) {
    throw new ProvisioningError("secured boxes must use the production ansible repo");
  }
  if (opts.branch && opts.branch !== "main") {
    throw new ProvisioningError("secured boxes must use the pinned 'main' branch");
  }
}

/**
 * Whether the agent-creation paths (the console's `createAgent` and the onboarding Inngest
 * function) provision a secured box. Neither has a UI toggle, so `ALLOW_UNSECURED_AGENTS=true`
 * is the switch.
 *
 * Why it exists: a secured box is pinned to `PROD_ANSIBLE_REPO`, which is private/absent in
 * local dev, so `ansible-pull` dies at clone time and the box never calls back. Unsecured
 * boxes fall through to the public dev repo (`DEFAULT_ANSIBLE_REPO`).
 *
 * This DOWNGRADES SECURITY — no pinned ansible repo, no disk encryption, no mitm egress
 * routing. It is ignored on Vercel production so a stray env var cannot ship unsecured
 * customer agents; preview and local deployments honor it.
 */
export function agentSecuredDefault(): boolean {
  if (process.env.ALLOW_UNSECURED_AGENTS !== "true") return true;
  if (isProductionDeployment()) {
    console.error("ALLOW_UNSECURED_AGENTS is set in production or on a self-hosted console — ignoring, provisioning secured");
    return true;
  }
  console.warn("ALLOW_UNSECURED_AGENTS=true — provisioning an UNSECURED agent (dev only)");
  return false;
}

/**
 * What `self-update.yml` writes onto the box, so a later update pulls from where this box actually
 * came from. Both values mirror `buildCloudInit` exactly: an empty branch means cloud-init passed
 * no `-C` and cloned the repo's default branch, and the box then asks GitHub for that same default
 * rather than guessing `main` and silently resolving commits on a branch it never booted from.
 *
 * `update_allow_unverified` relaxes the 24h aged-commit rule to plain branch HEAD. It is read once
 * here, at provisioning, so no later command can flip it on a box that is already running.
 */
export function ansibleUpdatePin(opts: { secured: boolean }): Record<string, string> {
  const source = resolveAnsibleSource(opts);
  return {
    ansible_repo_url: source.repoUrl ?? DEFAULT_ANSIBLE_REPO,
    ansible_branch: source.branch ?? "",
    update_allow_unverified: ansibleUpdateAllowUnverified() ? "true" : "false",
  };
}

/**
 * Resolve the ansible source for a box, honoring the secured/dev distinction.
 *
 * `DEV_ANSIBLE_REPO_URL` / `DEV_ANSIBLE_BRANCH` point an UNSECURED box at a repo that is not the
 * public dev one — the only way to try a role change on a real box before it is merged and
 * pushed, which is otherwise a merge-and-hope. Same shape and same blast radius as
 * `ALLOW_UNSECURED_AGENTS`: ignored on Vercel production, and `assertSecuredProvisioning` below
 * refuses it outright for a secured box, so it can never redirect a customer's agent.
 */
export function resolveAnsibleSource(opts: { secured: boolean; repoUrl?: string; branch?: string }): {
  repoUrl?: string;
  branch?: string;
} {
  assertSecuredProvisioning(opts);
  if (opts.secured) {
    // DEV-SECURED: same pair, same encryption, same routing, built from a test branch. Decided
    // here rather than at each call site so the firewall and every agent of a pair agree — half a
    // pair on one branch and half on another is the bug this function exists to make impossible.
    const dev = devSecuredSource();
    if (dev) {
      assertSecuredProvisioning({ secured: true, devSecured: true, ...dev });
      return dev;
    }
    return { repoUrl: PROD_ANSIBLE_REPO, branch: PROD_ANSIBLE_BRANCH };
  }
  // The caller's pair wins whole, or the env's does. Mixing them would pair one repo with a
  // branch name from the other, and ansible-pull would clone a ref that does not exist.
  if (opts.repoUrl || opts.branch) return { repoUrl: opts.repoUrl, branch: opts.branch };
  if (isProductionDeployment()) return {};
  return { repoUrl: process.env.DEV_ANSIBLE_REPO_URL, branch: process.env.DEV_ANSIBLE_BRANCH };
}

/**
 * The resolved source as the `vm.ansible_source` column wants it: both halves filled in, since an
 * absent repo means the default and an absent branch means that repo's default branch, and a row
 * that says so is more use to whoever reads it than one that says nothing.
 */
export function ansibleSourceRow(opts: { secured: boolean }): VmAnsibleSource {
  const source = resolveAnsibleSource(opts);
  return {
    repoUrl: source.repoUrl ?? DEFAULT_ANSIBLE_REPO,
    branch: source.branch ?? "",
    // The same value `ansibleUpdatePin` writes onto the box, stored so the console can apply the
    // rule this box actually obeys rather than whatever the flag says later. Read from the same
    // expression, not from the pin object, so the two cannot drift.
    allowUnverified: ansibleUpdateAllowUnverified(),
  };
}

/** Read the box's private-net IP from a Hetzner server payload (create or get). */
function privateIpOf(server: { private_net?: Array<{ ip?: string }> }): string | null {
  return server.private_net?.[0]?.ip ?? null;
}

/**
 * Hetzner often omits the private-net IP on the create response. Poll the server until it
 * appears so callers (the OpenClaw box wiring) always get a non-null mitm private IP.
 */
async function waitForPrivateIp(serverId: number, tries = 20, delayMs = 3000): Promise<string | null> {
  for (let i = 0; i < tries; i++) {
    const r = await getServer(serverId);
    const ip = privateIpOf(r.server as { private_net?: Array<{ ip?: string }> });
    if (ip) return ip;
    await new Promise((res) => setTimeout(res, delayMs));
  }
  return null;
}

/** A mitm box is usable for egress wiring once it has both a network and a private IP. */
function isMitmReady(row: typeof vm.$inferSelect): boolean {
  return !!row.hetznerNetworkId && !!row.privateIp;
}

/**
 * Wait for a concurrently-provisioning mitm row to become ready (network + private IP
 * populated by the winning ensureOrgMitmBox call). Throws if the row is rolled back
 * (provisioning failed) or doesn't become ready in time, so callers fail loud rather than
 * wiring a secured box without egress.
 */
async function waitForMitmReady(organizationId: string, tries = 40, delayMs = 3000): Promise<typeof vm.$inferSelect> {
  for (let i = 0; i < tries; i++) {
    const row = await db.query.vm.findFirst({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")),
    });
    if (!row) throw new ProvisioningError("mitm box provisioning failed (rolled back)");
    if (isMitmReady(row)) return row;
    await new Promise((res) => setTimeout(res, delayMs));
  }
  throw new ProvisioningError("timed out waiting for the mitm box to become ready");
}

/**
 * Lazily ensure the org has a READY mitm box (+ private network), returning its row with
 * `hetznerNetworkId` + `privateIp` populated. The org's OpenClaw box(es) route egress
 * through it.
 *
 * Concurrency + failure handling:
 * - The `vm_one_mitm_per_org` partial unique index is the gate — only one caller provisions.
 * - A caller that loses the race (or finds an in-flight row) WAITS for the winner to finish
 *   rather than returning an incomplete row.
 * - If the Hetzner calls fail, the claimed row is rolled back so the org can retry instead
 *   of being permanently stuck with a server-less mitm row.
 *
 * NOTE: this performs LIVE Hetzner calls (network + server creation = cloud spend).
 */
export async function ensureOrgMitmBox(
  organizationId: string,
  opts: { location: HetznerLocation; controlclawUrl: string; provisionId?: string; poolRecovery?: { environment: string; pairId: string } },
): Promise<typeof vm.$inferSelect> {
  const findMitm = () =>
    db.query.vm.findFirst({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")),
    });

  const existing = await findMitm();
  if (existing && !(opts.poolRecovery && opts.provisionId === existing.id && !existing.hetznerServerId)) {
    // Reusing a kept firewall: it is no longer idle, so it stops saying so (and stops being
    // offered a "Tear it down now" button that would take this new agent's egress with it).
    if (existing.idleSince) await db.update(vm).set({ idleSince: null }).where(eq(vm.id, existing.id));
    return isMitmReady(existing) ? existing : waitForMitmReady(organizationId);
  }
  // A new firewall: refuse before the row is claimed when a self-hosted console is missing a create setting.
  assertCreatePrerequisites();

  const id = opts.provisionId ?? cuid();
  // SECURED box → on-box keygen: the mitm box generates its OWN vm keypair and registers the
  // public key (with the bootstrap token below). We never generate/store/ship its private key.
  const saasKeys = generateEd25519Keypair();
  // The bootstrap token is minted LATER (just before createServer) so its short TTL isn't eroded by
  // the Hetzner network/server setup before the box can call /register.
  // The firewall goes wherever the agent that is being created goes — it is the box that creates
  // the private network, so its location fixes the org's zone. Always the smallest tier, resolved
  // per location because `cx23` does not exist outside eu-central.
  const location = opts.location;
  const networkZone = networkZoneOf(location);
  // The candidates to try, cheapest first; which one actually builds is known only after the call.
  const fwCandidates = await serverTypeCandidatesFor(FIREWALL_BOX_SIZE, location);
  const name = `mitm-${id.slice(0, 8)}`;
  // The firewall's hostname carries webhook URLs that providers keep, so it is fixed on the row
  // now and never follows a later change of the default.
  const host = { name, domainSuffix: defaultDomainSuffix() };

  // Claim the org's single mitm slot FIRST. If a parallel secured createVm already inserted a
  // mitm row, the `vm_one_mitm_per_org` unique index makes this insert fail — then we WAIT for
  // that winner to finish (never a duplicate box/network, never an incomplete row). Any OTHER
  // insert error (FK violation, transient DB error) is a real failure: only treat it as a race
  // if a mitm row actually now exists, otherwise rethrow.
  try {
    await writeProvisionRow({
      id,
      organizationId,
      name,
      domainSuffix: host.domainSuffix,
      provider: "hetzner",
      status: "creating",
      role: "mitm",
      secured: true,
      ansibleSource: ansibleSourceRow({ secured: true }),
      ramGb: boxSize(FIREWALL_BOX_SIZE)!.ramGb,
      zone: regionOf(location),
      internalZone: location,
      // Provisional: the row is claimed before the server exists, so this is the type we will try
      // first. The one that actually built is written back with the server id below.
      serverType: fwCandidates[0]!,
      // vmPublicKey is populated when the box registers (POST /api/vm-agent/register); the
      // private key never leaves the box.
      vmPublicKey: null,
      vmPrivateKey: null,
      // Bootstrap token is minted + persisted in the post-create update (TTL clock starts near
      // server creation, not slot-claim).
      saasPublicKey: saasKeys.publicKey,
      saasPrivateKey: saasKeys.privateKey,
    }, !!opts.poolRecovery);
  } catch (error) {
    if (!opts.poolRecovery && await findMitm()) return waitForMitmReady(organizationId);
    throw new ProvisioningError("failed to claim mitm box slot", { cause: error });
  }

  // From here we own the row. Roll back BOTH the DB rows and any created Hetzner resources on
  // failure — a leftover network (named cc-{org}) would fail a retry on duplicate name, and a
  // leftover server would just burn money.
  let networkId: number | undefined;
  let serverId: number | undefined;
  try {
    if (!opts.poolRecovery) await db.insert(vmConfig).values({ id: cuid(), vmId: id });

    // Full org id in the network name — an 8-char prefix collides across orgs in one Hetzner
    // project, which would fail createNetwork and block the later org's mitm provisioning.
    const network = await createNetwork({ name: `cc-${organizationId}`, ipRange: ORG_NET_RANGE, networkZone,
      labels: opts.poolRecovery ? poolLabels(opts.poolRecovery.environment, opts.poolRecovery.pairId) : undefined });
    networkId = network.network.id;
    // Mint the bootstrap token now (right before the box is created) so its TTL starts near server
    // creation; persisted in the post-create update below, before the box could ever register.
    const boot = generateBootstrapToken();
    const progress = await armProvisionReports(id, opts.controlclawUrl);
    // Fetched once, outside the retry: it is the same for every attempt.
    const fwRecoveryPublicKey = await orgRecoveryPublicKey(organizationId);
    const { result: server, serverType: builtType } = await createServerForSize(fwCandidates, (serverType) =>
      createServer({
      name,
      serverType,
      location,
      networkId,
      // The firewall box gets a hostname through the same blind SNI proxy the agent boxes use, so
      // inbound webhooks can reach it (docs/plans/webhooks.md §1.4). Labels have to be set at
      // create time: the proxy box rebuilds its route map from them every 20 s with a read-only
      // token.
      //
      // `cc-domain` is the suffix the proxy appends (agent-domain.ts `hostLabels`); a proxy that
      // predates it ignores the label and routes the name under the legacy suffix.
      labels: { ...(opts.poolRecovery ? poolLabels(opts.poolRecovery.environment, opts.poolRecovery.pairId) : {}), "cc-role": "mitm", ...hostLabels(host) },
      // Mitm boxes are always secured → pin to the production (audited) ansible repo/branch.
      cloudInit: buildMitmCloudInit(
        firstProvisionVars({ role: "mitm", vmId: id, organizationId, hostname: agentHostname(host),
          appUrl: opts.controlclawUrl, bootstrapToken: boot.token, saasPublicKey: saasKeys.publicKey,
          proxyIp: getProxyIp(), updatePin: ansibleUpdatePin({ secured: true }),
          encryption: luksVars({ secured: true, recoveryPublicKey: fwRecoveryPublicKey }),
        }),
        { ...resolveAnsibleSource({ secured: true }), progress },
      ),
      }),
    );
    serverId = server.server.id;

    // Persist the bootstrap token hash IMMEDIATELY (before the up-to-60s waitForPrivateIp poll) so a
    // fast-booting mitm box never calls /register before its hash exists. Also record the server id
    // now so the catch can roll it back even if the IP poll throws — and the type that really built,
    // which is not necessarily the one we tried first.
    await db
      .update(vm)
      .set({
        hetznerServerId: serverId,
        serverType: builtType,
        bootstrapTokenHash: boot.hash,
        bootstrapTokenExpiresAt: boot.expiresAt,
      })
      .where(eq(vm.id, id));

    // Backfill the private IP, polling Hetzner if the create response omitted it (common), so
    // the OpenClaw box wiring always sees a populated mitm_box_private_ip.
    const privateIp =
      privateIpOf(server.server as { private_net?: Array<{ ip?: string }> }) ?? (await waitForPrivateIp(serverId));
    if (!privateIp) {
      throw new ProvisioningError("mitm box never reported a private IP");
    }
    const [updated] = await db
      .update(vm)
      .set({
        hetznerNetworkId: networkId,
        ipv4: server.server.public_net.ipv4?.ip ?? null,
        privateIp,
        status: "initializing",
      })
      .where(eq(vm.id, id))
      .returning();
    return updated;
  } catch (error) {
    // Best-effort cleanup of any Hetzner resources we created, then the claimed DB rows, so a
    // later call re-provisions cleanly (no orphaned server/network, no stuck zombie row).
    if (serverId !== undefined) {
      await deleteServer(serverId).catch(() => {});
    }
    if (networkId !== undefined) {
      await deleteNetwork(networkId).catch(() => {});
    }
    if (opts.poolRecovery) {
      await db.update(vm).set({ hetznerServerId: null, hetznerNetworkId: null, ipv4: null, privateIp: null,
        status: "creating", bootstrapTokenHash: null, bootstrapTokenExpiresAt: null }).where(eq(vm.id, id));
    } else {
      await db.delete(vmConfig).where(eq(vmConfig.vmId, id));
      await db.delete(vm).where(eq(vm.id, id));
    }
    // A 412 here is the FIREWALL's size being out of stock, not the agent's, so it is turned into
    // its own message: the caller's out-of-stock handler would otherwise name the size the customer
    // picked, which was never the one Hetzner refused.
    if (isUnbuildableHere(error)) {
      throw new ProvisioningError(
        `Hetzner has no machines left in ${locationLabel(location)} to build your firewall on right now. ` +
          `Nothing was created. Pick another city and your agent and firewall will both go there.`,
        { cause: error },
      );
    }
    throw new ProvisioningError("failed to provision mitm box", { cause: error });
  }
}

/**
 * Re-create the Hetzner server behind an org's mitm row whose server no longer exists (deleted
 * out of band). The row keeps its id, name and SaaS keypair, and in practice its private IP (see
 * below); the box generates a fresh on-box keypair and CA on boot. The row's box identity is reset (public key, bootstrap token, CA) so the new
 * box can register once, exactly like a first provision.
 *
 * Caveat, by design: agent boxes pin the mitm box's on-box public key and never accept another,
 * so agents created before the rebuild will not trust the new CA. They keep routing but their
 * TLS through the proxy fails until they are re-created. The caller says so to the user.
 */
export async function rebuildOrgMitmBox(
  organizationId: string,
  opts: { controlclawUrl: string; replaceExisting?: boolean },
): Promise<typeof vm.$inferSelect> {
  // Refuse before anything is deleted or written when a self-hosted console is missing a create setting.
  assertCreatePrerequisites();
  const box = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), ne(vm.status, "deleting")),
  });
  if (!box) throw new ProvisioningError("this organisation has no mitm box to rebuild");
  // An adopted firewall runs on the organization's own machine: there is no server of ours to rebuild.
  if (box.provider === "adopted") throw new ProvisioningError("an adopted firewall runs on your own machine and cannot be rebuilt here");
  if (box.hetznerServerId && (await probeServer(box.hetznerServerId)) !== "missing") {
    if (!opts.replaceExisting) {
      throw new ProvisioningError("the mitm server still exists; only a missing server can be rebuilt");
    }
    // The caller decided the existing server is useless (provisioning failed or stalled).
    await deleteServer(box.hetznerServerId);
  }
  if (!box.saasPublicKey) throw new ProvisioningError("mitm row has no SaaS keypair");

  // The rebuild stays exactly where the old box was: the org's private network has a subnet in one
  // zone, and the agents that already trust this firewall are in it.
  //
  // The fallback goes through the recorded REGION, never a hard-coded EU location. A row with an
  // unreadable `internal_zone` and `zone = "usa"` rebuilt in Nuremberg would be created, paid for, and
  // only then refused when it tried to join the org's us-east subnet — a loud failure turned into an
  // expensive one. An unrecognisable region is refused up front for the same reason.
  const location = box.internalZone && isHetznerLocation(box.internalZone) ? box.internalZone : firstLocationOfRegion(box.zone);
  if (!location) {
    throw new ProvisioningError(
      `this firewall's location cannot be read (zone "${box.zone}"), so rebuilding it could put it in the wrong region`,
    );
  }
  const serverType = box.serverType;
  if (!serverType) throw new ProvisioningError("mitm row has no server type");

  // The private network usually outlives the server; recreate it only when it is gone too.
  let networkId = box.hetznerNetworkId ?? null;
  if (networkId && (await probeNetwork(networkId)) === "missing") networkId = null;
  let createdNetwork = false;
  if (!networkId) {
    const network = await createNetwork({
      name: `cc-${organizationId}`,
      ipRange: ORG_NET_RANGE,
      networkZone: networkZoneOf(location),
    });
    networkId = network.network.id;
    createdNetwork = true;
  }

  // The rebuild re-runs cloud-init, so the row's recorded source is whatever it is being rebuilt
  // from now, not what the box that just died was built from.
  await db
    .update(vm)
    .set({ status: "creating", errorMessage: null, ansibleSource: ansibleSourceRow({ secured: true }) })
    .where(eq(vm.id, box.id));

  let serverId: number | undefined;
  try {
    const boot = generateBootstrapToken();
    const progress = await armProvisionReports(box.id, opts.controlclawUrl);
    // Attached to the network AT creation: cloud-init only configures a private NIC that exists
    // on first boot (a network attached afterwards leaves the box without its 10.x address and
    // the mitm role fails at dnsmasq). Hetzner hands out the lowest free address, which is the
    // old one in practice: the proxy is the first box on the org network and its address frees
    // up when the old server goes.
    const server = await createServer({
      name: box.name,
      serverType,
      location,
      networkId,
      // The same labels and hostname the firewall was created with, from its own row. Without them
      // the proxy drops the rebuilt box's route and Caddy has no name to get a certificate for, so
      // every webhook URL the organization handed out stops answering.
      labels: { "cc-role": "mitm", ...hostLabels(box) },
      cloudInit: buildMitmCloudInit(
        {
          vm_id: box.id,
          vm_bootstrap_token: boot.token,
          register_api_url: `${opts.controlclawUrl}/api/vm-agent/register`,
          saas_public_key: box.saasPublicKey,
          ready_api_url: `${opts.controlclawUrl}/api/vm-agent/ready`,
          controlclaw_url: opts.controlclawUrl,
          org_id: organizationId,
          mitm_private_subnet: ORG_NET_RANGE,
          vm_hostname: agentHostname(box),
          // The update pin, so this box can be fixed in place instead of replaced. Without it
          // self-update.yml writes nothing and the box reports `supported: false` — which is
          // exactly what every firewall created before this change does.
          ...ansibleUpdatePin({ secured: true }),
          ...acmeEmailVars(),
          // The firewall is encrypted like every other secured box. Note the ordering consequence in
          // docs/plans/disk-encryption.md §7.1: it exists for a few minutes before the org's first
          // agent does, so for that window it has no partner and a reboot would need the recovery key.
          // Creating the first agent closes the window, and the recovery key is guaranteed to exist
          // because createVm refuses without one.
          ...luksVars({ secured: true, recoveryPublicKey: await orgRecoveryPublicKey(organizationId) }),
        },
        { ...resolveAnsibleSource({ secured: true }), progress },
      ),
    });
    serverId = server.server.id;

    // New box, new identity: clear everything the old box owned so /register and /ca accept
    // the replacement exactly once. Persist the token hash before the box can possibly boot.
    await db
      .update(vm)
      .set({
        hetznerServerId: serverId,
        hetznerNetworkId: networkId,
        ipv4: server.server.public_net.ipv4?.ip ?? null,
        bootstrapTokenHash: boot.hash,
        bootstrapTokenExpiresAt: boot.expiresAt,
        vmPublicKey: null,
        mitmCaCert: null,
        mitmCaSig: null,
        lastSeenAt: null,
        serviceStatus: null,
      })
      .where(eq(vm.id, box.id));

    const privateIp =
      privateIpOf(server.server as { private_net?: Array<{ ip?: string }> }) ?? (await waitForPrivateIp(serverId));
    if (!privateIp) throw new ProvisioningError("rebuilt mitm box never reported a private IP");
    if (box.privateIp && privateIp !== box.privateIp) {
      console.warn("[mitm] rebuilt box got a different private IP", {
        vmId: box.id,
        was: box.privateIp,
        now: privateIp,
      });
    }

    const [updated] = await db
      .update(vm)
      .set({ privateIp, status: "initializing" })
      .where(eq(vm.id, box.id))
      .returning();
    return updated;
  } catch (error) {
    // Roll back what this call created; the row stays (its server was already missing) but reads
    // as error so the page can say so and offer another try.
    if (serverId !== undefined) await deleteServer(serverId).catch(() => {});
    if (createdNetwork && networkId) await deleteNetwork(networkId).catch(() => {});
    await db
      .update(vm)
      .set({ status: "error", errorMessage: "rebuild failed; try again from the Firewall page" })
      .where(eq(vm.id, box.id));
    throw new ProvisioningError("failed to rebuild the mitm box", { cause: error });
  }
}

/** The callback origin boxes use to reach this deployment (ngrok in local dev). See `callback-url.ts`. */
export function vmCallbackBaseUrl(): string {
  return consoleCallbackUrl();
}

/**
 * Mint the provisioning-progress token for a row and persist its hash BEFORE the server exists,
 * so the box's first report never races the write. Returns the cloud-init `progress` option.
 */
export async function armProvisionReports(vmId: string, controlclawUrl: string): Promise<CloudInitOpts["progress"]> {
  const tok = generateBootstrapToken();
  await db
    .update(vm)
    .set({ provisionTokenHash: tok.hash, provisionTokenExpiresAt: tok.expiresAt, provision: null })
    .where(eq(vm.id, vmId));
  return { url: `${controlclawUrl}/api/vm-agent/provision`, token: tok.token, vmId };
}

/**
 * The two-box (mitm) topology is the default for secured boxes (decision 2026-09-09): the first
 * secured agent of an org also provisions the shared mitm box + private network, and the box is
 * locked down to egress-through-proxy on /ready (LIVE Hetzner calls = cloud spend). Set
 * ENABLE_MITM_PROVISIONING=false to fall back to single-box secured provisioning (ignored on a
 * self-hosted console that is not a dev one; single-box agents a dev console made would then be
 * treated as two-box ones, and none exist outside development, since SELF_HOSTED arrived with this).
 */
export function mitmProvisioningEnabled(): boolean {
  return !protectionOffSwitch("ENABLE_MITM_PROVISIONING");
}
const ENABLE_MITM_PROVISIONING = mitmProvisioningEnabled();

/**
 * Delete the org's mitm box once its last OpenClaw box is gone (called from `deleteVm`): Hetzner
 * server, then the private network (retried: the detach races the server delete), then the rows.
 * Nothing to do while another OpenClaw box (not being deleted) still exists. Returns what it
 * removed so the caller can emit an event.
 *
 * `keep` is the choice made in the destroy dialog. A firewall holds the org's channel tokens, its
 * model keys and the certificate authority every agent trusts, and none of that survives a rebuild
 * — so someone who is about to create another agent is better off paying for the box than putting
 * it all back from a backup afterwards. Keeping it stamps `idleSince` and does nothing else: the
 * row stays, the next agent reuses it, and the console offers a "Tear it down now" button.
 */
/**
 * Why the firewall outlives an organization's last agent, or null when it goes with it. The one
 * rule both the teardown below and the delete preview a tool shows use (docs/plans/mcp-parity.md).
 */
export type FirewallStays = "other_boxes" | "kept" | "agentmail" | "phone";
export function firewallStaysBecause(input: { otherBoxes: boolean; keep: boolean; retainMail: boolean; retainPhone: boolean }): FirewallStays | null {
  if (input.otherBoxes) return "other_boxes";
  if (input.keep) return "kept";
  if (input.retainMail) return "agentmail";
  if (input.retainPhone) return "phone";
  return null;
}

/**
 * What deleting this agent would do to the firewall, read without changing anything: `goes` when
 * `teardownOrgMitmBoxIfIdle` would delete it afterwards.
 */
export async function firewallAfterDelete(organizationId: string, vmId: string, keep: boolean): Promise<{ hasFirewall: boolean; stays: FirewallStays | null }> {
  const [box, others, mail, phone] = await Promise.all([
    db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")), columns: { id: true } }),
    db.query.vm.findFirst({ where: and(eq(vm.organizationId, organizationId), inArray(vm.role, ["openclaw", "gbrain"]), ne(vm.status, "deleting"), ne(vm.id, vmId)), columns: { id: true } }),
    db.query.agentmailOrg.findFirst({ where: eq(agentmailOrg.organizationId, organizationId) }),
    db.query.phoneAccount.findFirst({ where: eq(phoneAccount.organizationId, organizationId) }),
  ]);
  return {
    hasFirewall: !!box,
    stays: firewallStaysBecause({ otherBoxes: !!others, keep, retainMail: !!(mail?.agentmailOrgId || mail?.status === "signup_uncertain"), retainPhone: !!phone?.accountSid }),
  };
}

export async function teardownOrgMitmBoxIfIdle(
  organizationId: string,
  opts: { keep?: boolean; now?: Date; discardAgentMail?: boolean; /** A firewall in Docker whose host is gone for good: its row only. */ skipDocker?: boolean } = {},
): Promise<{ vmId: string; name: string } | null> {
  // A brain keeps the firewall as surely as an agent does: its disk is opened by the firewall's tang
  // and its egress goes through the firewall (docs/plans/gbrain.md §4). Deleting the last agent of an
  // org that still has a brain therefore leaves the firewall running and NOT idle.
  // Decided and claimed under a row lock on the firewall, the one `provisionGbrainBox` takes while it
  // inserts a brain: without it a brain created in the same moment could land on a network this
  // teardown is about to delete.
  const mitmBox = await db.transaction(async (tx) => {
    const box = await tx.query.vm.findFirst({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm")),
    });
    if (!box) return null;
    // An adopted firewall runs on the organization's own machine: it never goes with the last
    // agent. The owner removes it from the Firewall page (byoc.md §10).
    if (box.provider === "adopted") return null;
    await tx.execute(sql`select id from ${vm} where ${vm.id} = ${box.id} for update`);
    const remaining = await tx.query.vm.findFirst({
      where: and(eq(vm.organizationId, organizationId), inArray(vm.role, ["openclaw", "gbrain"]), ne(vm.status, "deleting")),
      columns: { id: true },
    });
    if (remaining) return null;
    // Retain the only copy of the AgentMail organization key when its last agent is deleted.
    const mail = await tx.query.agentmailOrg.findFirst({ where: eq(agentmailOrg.organizationId, organizationId) });
    const retainMail = !opts.discardAgentMail && !!(mail?.agentmailOrgId || mail?.status === "signup_uncertain");

    const phone = await tx.query.phoneAccount.findFirst({
      where: eq(phoneAccount.organizationId, organizationId),
    });
    const retainPhone = !opts.discardAgentMail && !!phone?.accountSid;
    if (firewallStaysBecause({ otherBoxes: false, keep: !!opts.keep, retainMail, retainPhone })) {
      // Stamped only the first time it went idle: a second agent destroyed a week later must not
      // reset the clock the console is showing, and `ensureOrgMitmBox` is what clears it.
      if (!box.idleSince) {
        await tx.update(vm).set({ idleSince: opts.now ?? new Date() }).where(eq(vm.id, box.id));
      }
      return null;
    }

    await tx.update(vm).set({ status: "deleting" }).where(eq(vm.id, box.id));
    return box;
  });
  if (!mitmBox) return null;

  try {
    // Any port-22 firewall a rescue grant opened on this box, while the grant rows are still
    // readable: they cascade with the `vm` row below and take the provider id with them. Same
    // reason it happens in `teardownAgentVm`; a grant on the firewall box is an ordinary one.
    await releaseSshFirewallsFor(mitmBox.id);
    if (mitmBox.hetznerServerId) await deleteServer(mitmBox.hetznerServerId);
    // A firewall in Docker: its container, then the organization's networks once nothing is on them.
    if (mitmBox.provider === "docker" && !opts.skipDocker) {
      const { teardownDockerBox } = await import("./docker/docker-provision.server");
      await teardownDockerBox(mitmBox);
    }
    if (mitmBox.hetznerFirewallId) {
      for (let i = 0; i < 8; i++) {
        try {
          await deleteFirewall(mitmBox.hetznerFirewallId);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    }
    if (mitmBox.hetznerNetworkId) {
      let lastError: unknown;
      for (let i = 0; i < 10; i++) {
        try {
          await deleteNetwork(mitmBox.hetznerNetworkId);
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
          await new Promise((r) => setTimeout(r, 4000));
        }
      }
      if (lastError) throw lastError;
    }
  } catch (error) {
    await db
      .update(vm)
      .set({ status: "error", errorMessage: "mitm box teardown failed; retry by deleting an agent again" })
      .where(eq(vm.id, mitmBox.id));
    throw new ProvisioningError("failed to tear down the org's mitm box", { cause: error });
  }
  // The channel tokens live on this box and nowhere else, so they go with it. Marked while the
  // row is still here: once it is gone there are no more beats, and the console would keep showing
  // cards for bots nothing can reach.
  // Everything else the box held goes with it too (T-109): model provider keys, the web search
  // key, app connections, the Google account, Drive, the residential exit. Marked `removed` so the
  // console offers Add again, and listed once on the overview. The channel sweep
  // (`orphanOrgChannelConnections`) runs inside it, so it can list exactly the ones it orphaned.
  await forgetFirewallHeldSecrets(organizationId).catch((error) => console.error("[firewall] forget sweep failed", { organizationId, error }));
  await db.delete(agentmailInbox).where(eq(agentmailInbox.organizationId, organizationId));
  await db
    .delete(phoneAccount)
    .where(eq(phoneAccount.organizationId, organizationId));
  await db.delete(agentmailOrg).where(eq(agentmailOrg.organizationId, organizationId));
  await db.delete(vmConfig).where(eq(vmConfig.vmId, mitmBox.id));
  await db.delete(vm).where(eq(vm.id, mitmBox.id));
  return { vmId: mitmBox.id, name: mitmBox.name };
}

/** The Hetzner label that carries an agent's row id, so a server can be found by whose it is and not by its name. */
export const AGENT_ID_LABEL = "cc-vm";

export type ProvisionOpenclawVmInput = {
  /** Internal recovery ids; never accepted from an RPC input. */
  provisionIds?: { agent: string; firewall: string; environment: string; pairId: string };
  /**
   * The id the new agent's row gets, chosen by a caller that must find this agent again without
   * going by its name (a batch's row). Never accepted from an RPC input.
   */
  agentId?: string;
  organizationId: string;
  name: string;
  /** Catalogue size (`box-sizes.ts`). Defaults to the recommended tier. */
  size?: BoxSizeId;
  /** Hetzner location. Defaults to the org's pinned zone, or `DEFAULT_LOCATION` for a first box. */
  location?: HetznerLocation;
  /**
   * Sizes the caller's plan allows, used only to suggest alternatives when Hetzner is out of stock.
   * The entitlement itself is enforced by the oRPC handler, which is where the plan is known.
   */
  allowedSizes?: BoxSizeId[];
  secured?: boolean;
  /** Agent config stored on vm_config.metadata (config only, no wiring yet). */
  config?: { template?: string; channels?: string[]; displayName?: string; note?: string; timeZone?: string; templateApply?: boolean; templateSnapshots?: Record<string, import("@/app/(templates)/lib/system-templates").TemplateSnapshot> } | null;
};

/**
 * Provision an OpenClaw agent box. Shared core used by both the interactive `createVm` oRPC and the
 * onboarding payment flow (Inngest `agent/provision.requested`). Inserts the `vm` + `vmConfig` rows,
 * (for secured boxes, when opted in) wires egress through the org's shared mitm box, creates the
 * Hetzner server, and leaves the box in "initializing" until its agent calls /api/vm-agent/ready.
 * Rolls back the Hetzner server + marks the row "error" on failure.
 */
/**
 * All created or all adopted (byoc.md §17): an agent created at Hetzner needs the firewall's private
 * network, which a firewall on the organization's own machine does not have. Why not, or false.
 * A removed adopted firewall blocks until its row is gone (`removeAdoptedFirewall`): the org's one
 * firewall slot is still taken until then.
 */
export async function adoptedFirewallBlocksCreate(organizationId: string): Promise<string | false> {
  const orgFirewall = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), eq(vm.provider, "adopted")),
    columns: { status: true },
  });
  if (!orgFirewall) return false;
  return orgFirewall.status === "deleting"
    ? "Your firewall is being removed. Try again in a minute."
    : "Your firewall runs on a machine you run, so ControlClaw cannot create agents behind it. Add an agent you run instead.";
}

export async function provisionOpenclawVm(input: ProvisionOpenclawVmInput): Promise<typeof vm.$inferSelect> {
  // Every path that creates an agent comes through here (the create dialog, onboarding, the legacy
  // createVm), and only the dialog's schema checked this. A firewall's or a brain's hostname taken
  // by an agent would share its route on the proxy box with somebody else's box.
  if (isReservedAgentSlug(input.name)) {
    throw new ProvisioningError("Firewall, brain and generated pool names are reserved. Pick another one.");
  }
  // Before anything is written or paid for: a self-hosted console with no address to call back
  // refuses here, rather than after the row and the server exist.
  const appUrl = assertCreatePrerequisites();
  const blocked = await adoptedFirewallBlocksCreate(input.organizationId);
  if (blocked) throw new ProvisioningError(blocked);
  const id = input.provisionIds?.agent ?? input.agentId ?? cuid();
  const secured = input.secured ?? true;
  const size = input.size ?? DEFAULT_BOX_SIZE;
  const sizeDef = boxSize(size);
  if (!sizeDef) throw new ProvisioningError(`Unknown agent size "${size}".`);

  // The zone is settled by whatever the org already has, so an explicit location is checked against
  // it and an absent one lands inside it rather than on the global default. The default is the city
  // the org is actually IN, not merely the first one in its zone: the picker tells the user "<box> is
  // already there, so that is where this one goes too", and that has to be true.
  const placement = await orgPlacement(input.organizationId);
  const location = input.location ?? placement.pinnedBy?.location ?? DEFAULT_LOCATION;
  assertLocationInZone(location, placement);

  const allowedSizes = input.allowedSizes ?? sizesForPlan(null);
  // Cheapest-and-most-likely first; which one actually builds is known only after the call.
  const candidates = await serverTypeCandidatesFor(size, location);

  // Secured boxes can never be pointed at @unstable / an alternate repo / unencrypted disk.
  assertSecuredProvisioning({ secured });

  // On-box keygen for the secured two-box path: the box generates its OWN vm keypair and registers
  // the public key (POST /api/vm-agent/register) with a one-time bootstrap token, so the control
  // plane never holds the box private key. Gated behind ENABLE_MITM_PROVISIONING; legacy/dev/
  // unsecured boxes keep control-plane keygen.
  const onBoxKeys = secured && ENABLE_MITM_PROVISIONING;
  const saasKeys = generateEd25519Keypair();
  const vmKeys = onBoxKeys ? null : generateEd25519Keypair();
  // The suffix is decided once, here, and lives on the row: the box keeps this hostname whatever the
  // default becomes later (agent-domain.ts).
  const host = { name: input.name, domainSuffix: defaultDomainSuffix() };

  try {
    await writeProvisionRow({
      id,
      organizationId: input.organizationId,
      name: input.name,
      domainSuffix: host.domainSuffix,
      provider: "hetzner",
      status: "creating",
      role: "openclaw",
      secured,
      ansibleSource: ansibleSourceRow({ secured }),
      // `ram_gb` stays the tier's RAM rather than the resolved machine's: it is what the customer
      // was shown and what the size promises. Every candidate has at least that much.
      ramGb: sizeDef.ramGb,
      zone: regionOf(location),
      internalZone: location,
      // Provisional: the row is inserted before the server exists, so this is what we will try
      // first. The type that actually built is written back with the server id below.
      serverType: candidates[0]!,
      vmPublicKey: vmKeys?.publicKey ?? null,
      vmPrivateKey: vmKeys?.privateKey ?? null,
      saasPublicKey: saasKeys.publicKey,
      saasPrivateKey: saasKeys.privateKey,
    }, !!input.provisionIds);
  } catch (error) {
    // The partial unique index vm_unique_agent_name: the hostname belongs to another agent.
    if (isUniqueViolation(error)) throw new ProvisioningError(AGENT_NAME_TAKEN, { cause: error });
    throw error;
  }

  if (!input.provisionIds) await db.insert(vmConfig).values({ id: cuid(), vmId: id, metadata: input.config ?? null });

  const configApiUrl = `${appUrl}/api/vm-agent/config`;
  const readyApiUrl = `${appUrl}/api/vm-agent/ready`;

  let serverId: number | undefined;
  try {
    // For a secured box, ensure the org's shared mitm box (+ private network) exists and wire this
    // OpenClaw box's egress through it. The restrictive egress firewall is applied LATER (on /ready)
    // so the box can reach GitHub/apt during cloud-init.
    // BEFORE ensureOrgMitmBox, not after. The firewall is created in there, and it is encrypted with
    // the same recovery key — so checking afterwards meant an org with no recovery key got a firewall
    // with a PLAIN disk, then a refusal, then (once they added a key) an encrypted agent behind a
    // permanently unencrypted firewall that nothing would ever rebuild. The assert has to come first
    // for a refusal to genuinely cost the org nothing.
    const luksRecoveryKey = await assertRecoveryKeyForFirstBox(input.organizationId, { secured });

    const mitmVars: Record<string, string> = {};
    let networkId: number | undefined;
    const firewallIds: number[] | undefined = undefined;
    if (secured && ENABLE_MITM_PROVISIONING) {
      const mitmBox = await ensureOrgMitmBox(input.organizationId, { location, controlclawUrl: appUrl, provisionId: input.provisionIds?.firewall, poolRecovery: input.provisionIds });
      if (!mitmBox.privateIp || !mitmBox.hetznerNetworkId) {
        throw new ProvisioningError("mitm box is not ready — refusing to provision an unwired secured box");
      }
      networkId = mitmBox.hetznerNetworkId;
      mitmVars.mitm_box_private_ip = mitmBox.privateIp;
      mitmVars.mitm_vm_public_key = mitmBox.vmPublicKey ?? "";
    }

    // Mint the one-time bootstrap token now (after ensureOrgMitmBox, right before the box is
    // created) so its short TTL starts close to when the box will actually use it.
    const boot = onBoxKeys ? generateBootstrapToken() : null;
    const progress = await armProvisionReports(id, appUrl);

    const { result: serverResult, serverType: builtType } = await createServerForSize(candidates, (serverType) =>
      createServer({
      name: input.name,
      serverType,
      location,
      networkId,
      firewallIds,
      labels: { ...(input.provisionIds ? poolLabels(input.provisionIds.environment, input.provisionIds.pairId) : {}), "cc-role": "agent", [AGENT_ID_LABEL]: id, ...hostLabels(host) },
      cloudInitOpts: { ...resolveAnsibleSource({ secured }), progress },
      ansibleVars: onBoxKeys ? firstProvisionVars({ role: "openclaw", vmId: id, organizationId: input.organizationId,
        hostname: agentHostname(host), appUrl, bootstrapToken: boot!.token, saasPublicKey: saasKeys.publicKey,
        proxyIp: getProxyIp(), firewallPrivateIp: mitmVars.mitm_box_private_ip, firewallPublicKey: mitmVars.mitm_vm_public_key,
        updatePin: ansibleUpdatePin({ secured }), encryption: luksVars({ secured, recoveryPublicKey: luksRecoveryKey }),
      }) : {
        vm_id: id, vm_hostname: agentHostname(host), proxy_ip: getProxyIp(), ...ansibleUpdatePin({ secured }),
        vm_private_key: vmKeys!.privateKey, saas_public_key: saasKeys.publicKey,
        config_api_url: configApiUrl, ready_api_url: readyApiUrl, ...mitmVars, ...acmeEmailVars(),
        ...luksVars({ secured, recoveryPublicKey: luksRecoveryKey }),
      },
      }),
    );

    serverId = serverResult.server.id;
    const ipv4 = serverResult.server.public_net.ipv4?.ip ?? null;
    // The private-net IP is what the org proxy uses to attribute traffic and vm-scoped rules to
    // this box (P8.1 identities). Hetzner often omits it on the create response; we take it when
    // present and backfill it on /ready (applyEgressLockdown) otherwise, without polling here.
    const privateIp = networkId ? privateIpOf(serverResult.server as { private_net?: Array<{ ip?: string }> }) : null;

    const [updatedVm] = await db
      .update(vm)
      .set({
        hetznerServerId: serverId,
        // The type that really built, which is not necessarily the one we tried first.
        serverType: builtType,
        ipv4,
        privateIp,
        status: "initializing",
        bootstrapTokenHash: boot?.hash ?? null,
        bootstrapTokenExpiresAt: boot?.expiresAt ?? null,
      })
      .where(eq(vm.id, id))
      .returning();
    // The row was removed while the server was being ordered (a batch that was ended as stuck).
    // The server has no row to belong to, so it is rolled back below like any failed provision.
    if (!updatedVm) throw new ProvisioningError("The agent was removed while it was being created. Nothing was kept.");

    return updatedVm;
  } catch (error) {
    // Roll back any Hetzner server we created so a failed provision doesn't orphan a paid server,
    // then remove the row: an "error" row would keep the hostname (partial unique index) and the
    // org's included-agent slot reserved forever, and no UI path deletes it. The failure is
    // reported to the caller and logged here.
    console.error(`provisionOpenclawVm failed for ${input.name}:`, error);
    if (serverId !== undefined) {
      await deleteServer(serverId).catch((e) => console.error("provisionOpenclawVm cleanup: deleteServer failed", e));
    }
    if (input.provisionIds) {
      await db.update(vm).set({ hetznerServerId: null, ipv4: null, privateIp: null, status: "creating",
        bootstrapTokenHash: null, bootstrapTokenExpiresAt: null }).where(eq(vm.id, id));
    } else {
      await db.delete(vmConfig).where(eq(vmConfig.vmId, id)).catch(() => {});
      await db.delete(vm).where(eq(vm.id, id))
        .catch((e) => console.error("provisionOpenclawVm cleanup: delete row failed", e));
    }

    // Hetzner server names are unique per project. The DB check for the hostname can't see servers
    // created outside this database (another environment sharing the project), so say so plainly
    // instead of the generic message.
    if (error instanceof ProvisioningError) throw error;
    if (error instanceof HetznerApiError && error.code === "uniqueness_error") {
      throw new ProvisioningError(AGENT_NAME_TAKEN, { cause: error });
    }
    // Out of stock (412). Says so plainly and points at what IS available — never substitutes.
    if (isUnbuildableHere(error)) {
      throw await outOfStockError({
        size,
        location,
        plan: allowedSizes,
        zoneLocked: placement.zone !== null,
        cause: error,
      });
    }
    throw new Error("Failed to create VM", { cause: error });
  }
}

/**
 * What a brain may reach through the firewall, as rules on its own `vm_id` (docs/plans/gbrain.md §6).
 *
 * The proxy allows what no rule matches, which is right for an agent whose owner decides what it
 * may browse and wrong for a brain, which has three things to talk to: the AI Gateway (its model
 * calls, on the included key), the two ACME CAs Caddy renews its certificate from, and the Ubuntu
 * package mirrors its daily security updates come from. Everything else is blocked, ahead of any
 * organization-wide rule: the lower number wins, and these are negative, below anything the
 * Security rules page lets anybody set (0 and up). The control
 * plane's own host and the update window's hosts are allowed by the proxy before any rule, as for
 * every box.
 *
 * Ordinary rows, so the owner sees them on the Security rules page with the brain named on them.
 */
/*
 * The ACME hosts are Caddy's, and all four are needed (found on the PR 6 round, 2026-09-30, with
 * Let's Encrypt rate-limited on controlclaw.com): Let's Encrypt itself; its staging directory, which
 * Caddy tries after a production failure; ZeroSSL's ACME server; and `api.zerossl.com`, which Caddy
 * asks for ZeroSSL account credentials (EAB) before it can use the ACME server at all. Without the
 * last one a brain gets no certificate whenever Let's Encrypt is limited.
 *
 * The apt hosts are for Ubuntu's daily `unattended-upgrades`, which the role sets to security
 * origins only and no automatic reboot. They are the three the role's `agent_update_hosts` names
 * for apt: the Hetzner image's mirror and the two upstream ones. Without them a brain got packages
 * only during the nightly Update, when the proxy opens the update hosts (273 refused requests on
 * three brains in 7 days on prod, 2026-11). `esm.ubuntu.com` and `motd.ubuntu.com` are left out.
 * apt only reads, so these allow GET and HEAD and nothing else (`BRAIN_EGRESS_METHODS`).
 */
export const BRAIN_EGRESS_ALLOW = [
  "ai-gateway.vercel.sh",
  "acme-v02.api.letsencrypt.org",
  "acme-staging-v02.api.letsencrypt.org",
  "acme.zerossl.com",
  "api.zerossl.com",
  "mirror.hetzner.com",
  "archive.ubuntu.com",
  "security.ubuntu.com",
] as const;

/** Hosts of `BRAIN_EGRESS_ALLOW` allowed only for these methods: one rule per method. The rest allow any method. */
export const BRAIN_EGRESS_METHODS: Partial<Record<(typeof BRAIN_EGRESS_ALLOW)[number], readonly ("GET" | "HEAD")[]>> = {
  "mirror.hetzner.com": ["GET", "HEAD"],
  "archive.ubuntu.com": ["GET", "HEAD"],
  "security.ubuntu.com": ["GET", "HEAD"],
};
export { BRAIN_RULE_PRIORITY_ALLOW, BRAIN_RULE_PRIORITY_BLOCK };

export function brainEgressRules(organizationId: string, vmId: string): (typeof egressRule.$inferInsert)[] {
  return [
    ...BRAIN_EGRESS_ALLOW.flatMap((host) =>
      (BRAIN_EGRESS_METHODS[host] ?? [null]).map((method) => ({
        id: cuid(),
        organizationId,
        vmId,
        name: method ? `Brain: ${host} (${method})` : `Brain: ${host}`,
        matchDomain: host,
        matchMethod: method,
        effect: "allow" as const,
        priority: BRAIN_RULE_PRIORITY_ALLOW,
      })),
    ),
    { id: cuid(), organizationId, vmId, name: "Brain: nothing else", matchDomain: "*", effect: "block" as const, priority: BRAIN_RULE_PRIORITY_BLOCK },
  ];
}

/**
 * Add any of `BRAIN_EGRESS_ALLOW` a brain does not have yet. A brain's rules are seeded when it is
 * created, so a host added to the list later reaches existing brains only through this: it runs on
 * every ready report of a brain and in the hourly brain sweep. It only ever adds allows for these
 * hosts, and leaves anything the owner changed alone. A rule is the same when its host and method
 * are.
 */
export async function ensureBrainEgressRules(box: Pick<typeof vm.$inferSelect, "id" | "organizationId">): Promise<number> {
  const existing = await db.query.egressRule.findMany({
    where: and(eq(egressRule.vmId, box.id), eq(egressRule.effect, "allow")),
    columns: { matchDomain: true, matchMethod: true },
  });
  const key = (r: { matchDomain: string; matchMethod?: string | null }) => `${r.matchMethod ?? ""} ${r.matchDomain}`;
  const have = new Set(existing.map(key));
  const missing = brainEgressRules(box.organizationId, box.id).filter((r) => r.effect === "allow" && !have.has(key(r)));
  if (missing.length > 0) await db.insert(egressRule).values(missing);
  return missing.length;
}

/**
 * The encrypted container a brain gets, per box size: about 60% of the Hetzner disk (40 / 80 / 160
 * GB). Its Postgres data lives inside, and so does the dump a backup stages next to it, which is
 * why it is not the whole disk (docs/plans/gbrain.md §3). Sparse, so it costs what is written.
 */
export const GBRAIN_CONTAINER_GB: Record<BoxSizeId, number> = { small: 24, standard: 48, large: 96 };

export type ProvisionGbrainBoxInput = {
  organizationId: string;
  /** Catalogue size (`box-sizes.ts`). A brain is small until it is not; Small is the default. */
  size?: BoxSizeId;
  /**
   * The `brain` row this box belongs to. Linked in the same transaction that claims the box, so no
   * moment exists where a box is paid for and no brain points at it: a brain deleted in that window
   * is found missing here and nothing is created. Omitted only by `dev:test-org`, which makes a box
   * with no console page behind it.
   */
  brainId?: string;
};

/**
 * Create the organization's brain: a GBrain box on the org's private network, next to its firewall
 * (docs/plans/gbrain.md). Returns the row in `initializing`; the box's own ready report turns it
 * `running`.
 *
 * It needs the firewall to exist already, and says so rather than creating one: a brain on its own
 * would have no partner to open its disk and, once its egress is wired, no way out. The firewall is
 * created with the org's first agent, and a brain is something an org adds to agents it has.
 *
 * Always secured and encrypted, like the firewall, and pinned to the same audited Ansible source.
 * One brain per org for now: the claim happens under a row lock on the org's firewall, so two
 * concurrent calls cannot both insert. (Not a partial unique index like `vm_one_mitm_per_org`: the
 * migration that adds the `gbrain` label cannot also use it — see 0072.)
 *
 * NOTE: this performs LIVE Hetzner calls (server creation = cloud spend).
 */
export async function provisionGbrainBox(input: ProvisionGbrainBoxInput): Promise<typeof vm.$inferSelect> {
  const size = input.size ?? "small";
  const sizeDef = boxSize(size);
  if (!sizeDef) throw new ProvisioningError(`Unknown brain size "${size}".`);
  assertSecuredProvisioning({ secured: true });

  const firewall = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, input.organizationId), eq(vm.role, "mitm"), ne(vm.status, "deleting")),
  });
  // The brain is a server ControlClaw creates on the firewall's private network: a firewall on the
  // organization's own machine has none (byoc.md §17).
  if (firewall?.provider === "adopted") {
    throw new ProvisioningError("Your firewall runs on a machine you run, so ControlClaw cannot create a brain next to it.");
  }
  if (!firewall?.hetznerNetworkId || !firewall.privateIp) {
    throw new ProvisioningError("Create an agent first. The brain sits next to your firewall, and this organization has none yet.");
  }
  // The org's network lives in one zone, and the firewall is in it; so is the brain.
  const location = firewall.internalZone && isHetznerLocation(firewall.internalZone) ? firewall.internalZone : DEFAULT_LOCATION;
  const candidates = await serverTypeCandidatesFor(size, location);
  const luksRecoveryKey = await assertRecoveryKeyForFirstBox(input.organizationId, { secured: true });

  const id = cuid();
  // Not an agent name: nobody types it, it only has to be unique in the Hetzner project, and a fresh
  // one per brain keeps a recreated brain clear of Let's Encrypt's per-name limit once it has a
  // hostname (docs/plans/gbrain.md §9).
  const name = `brain-${id.slice(0, 8)}`;
  // Its suffix is fixed now like an agent's (agent-domain.ts), so the hostname it gets later is under
  // the domain that was the default when it was made.
  const host = { name, domainSuffix: defaultDomainSuffix() };
  const saasKeys = generateEd25519Keypair();
  const appUrl = assertCreatePrerequisites();

  await db.transaction(async (tx) => {
    // The same lock `teardownOrgMitmBoxIfIdle` takes. Held while the brain row is inserted, so a
    // teardown of this firewall either finished before (and the status check below refuses) or
    // runs after, and then finds the brain and keeps the firewall.
    await tx.execute(sql`select id from ${vm} where ${vm.id} = ${firewall.id} for update`);
    const live = await tx.query.vm.findFirst({ where: eq(vm.id, firewall.id), columns: { status: true } });
    if (!live || live.status === "deleting") {
      throw new ProvisioningError("Your firewall is being deleted. Create an agent first, then add the brain.");
    }
    const existing = await tx.query.vm.findFirst({
      where: and(eq(vm.organizationId, input.organizationId), eq(vm.role, "gbrain"), ne(vm.status, "deleting")),
      columns: { id: true },
    });
    if (existing) throw new ProvisioningError("This organization already has a brain.");
    await tx.insert(vm).values({
      id,
      organizationId: input.organizationId,
      name,
      domainSuffix: host.domainSuffix,
      provider: "hetzner",
      status: "creating",
      role: "gbrain",
      secured: true,
      ansibleSource: ansibleSourceRow({ secured: true }),
      ramGb: sizeDef.ramGb,
      zone: regionOf(location),
      internalZone: location,
      serverType: candidates[0]!,
      vmPublicKey: null,
      vmPrivateKey: null,
      saasPublicKey: saasKeys.publicKey,
      saasPrivateKey: saasKeys.privateKey,
    });
    await tx.insert(vmConfig).values({ id: cuid(), vmId: id });
    // Before the box exists, so its first request through the firewall already meets them. They go
    // with the vm row (cascade), so deleting the brain takes them too.
    await tx.insert(egressRule).values(brainEgressRules(input.organizationId, id));
    if (input.brainId) {
      const linked = await tx.update(brain).set({ vmId: id }).where(eq(brain.id, input.brainId)).returning({ id: brain.id });
      if (linked.length === 0) throw new ProvisioningError("The brain was deleted while it was being created. Nothing was created.");
    }
    // A firewall kept after its last agent went is no longer idle once a brain depends on it, the
    // same as when a new agent reuses it (`ensureOrgMitmBox`). Left stamped, the console would go on
    // offering "Tear it down now" for a box the brain cannot do without.
    await tx.update(vm).set({ idleSince: null }).where(eq(vm.id, firewall.id));
  });

  let serverId: number | undefined;
  try {
    const boot = generateBootstrapToken();
    const progress = await armProvisionReports(id, appUrl);
    const { result: server, serverType: builtType } = await createServerForSize(candidates, (serverType) =>
      createServer({
        name,
        serverType,
        location,
        networkId: firewall.hetznerNetworkId!,
        // Routed by the proxy box like an agent (its route builder selects `cc-role in
        // (agent,mitm,gbrain)`), so the console reaches the brain's vm-agent through Caddy at
        // /__cc/agent/*. Labels have to be set at create time: the builder reads nothing else.
        labels: { "cc-role": "gbrain", ...hostLabels(host) },
        cloudInitOpts: { ...resolveAnsibleSource({ secured: true }), progress },
        ansibleVars: {
          box_role: "gbrain",
          vm_id: id,
          // Its own public name, for Caddy and GBrain's issuer URL. `brain-` is reserved in agent
          // names (agents.schema.ts), so no agent can take this route over.
          vm_hostname: agentHostname(host),
          // 80/443 on the brain accept only the proxy box, as on an agent.
          proxy_ip: getProxyIp(),
          vm_bootstrap_token: boot.token,
          register_api_url: `${appUrl}/api/vm-agent/register`,
          saas_public_key: saasKeys.publicKey,
          config_api_url: `${appUrl}/api/vm-agent/config`,
          ready_api_url: `${appUrl}/api/vm-agent/ready`,
          mitm_private_subnet: ORG_NET_RANGE,
          // The brain's egress goes through the firewall like an agent's (the same Ansible wiring):
          // where the proxy is, and the key its CA must be signed with. Empty pin = trust on first
          // use, exactly as for an agent created before the firewall registered.
          mitm_box_private_ip: firewall.privateIp!,
          mitm_vm_public_key: firewall.vmPublicKey ?? "",
          gbrain_container_gb: String(GBRAIN_CONTAINER_GB[size]),
          ...ansibleUpdatePin({ secured: true }),
          ...acmeEmailVars(),
          ...luksVars({ secured: true, recoveryPublicKey: luksRecoveryKey }),
        },
      }),
    );
    serverId = server.server.id;
    const stillOurs = await db
      .update(vm)
      .set({ hetznerServerId: serverId, serverType: builtType, bootstrapTokenHash: boot.hash, bootstrapTokenExpiresAt: boot.expiresAt })
      .where(eq(vm.id, id))
      .returning({ id: vm.id });
    // The row went while Hetzner was building the server (a delete that raced this create): the
    // server is ours to remove, or it is a paid machine nothing points at. The catch deletes it.
    if (stillOurs.length === 0) throw new ProvisioningError("The brain was deleted while it was being created. Nothing was kept.");

    // The firewall binds a keyslot to this box by its private address, so it has to be known.
    const privateIp = privateIpOf(server.server as { private_net?: Array<{ ip?: string }> }) ?? (await waitForPrivateIp(serverId));
    if (!privateIp) throw new ProvisioningError("the brain never reported a private IP");
    const [updated] = await db
      .update(vm)
      .set({ hetznerNetworkId: firewall.hetznerNetworkId, ipv4: server.server.public_net.ipv4?.ip ?? null, privateIp, status: "initializing" })
      .where(eq(vm.id, id))
      .returning();
    return updated;
  } catch (error) {
    console.error(`provisionGbrainBox failed for ${input.organizationId}:`, error);
    if (serverId !== undefined) await deleteServer(serverId).catch((e) => console.error("provisionGbrainBox cleanup: deleteServer failed", e));
    await db.delete(vmConfig).where(eq(vmConfig.vmId, id)).catch(() => {});
    await db.delete(vm).where(eq(vm.id, id)).catch((e) => console.error("provisionGbrainBox cleanup: delete row failed", e));
    if (error instanceof ProvisioningError) throw error;
    if (isUnbuildableHere(error)) {
      throw new ProvisioningError(`Hetzner has no ${sizeDef.label} machines left in ${locationLabel(location)} right now. Nothing was created.`, { cause: error });
    }
    throw new Error("Failed to create the brain", { cause: error });
  }
}

/**
 * Delete an organization's brain: its server, then its rows. The firewall is not touched here; the
 * caller runs `teardownOrgMitmBoxIfIdle` afterwards, exactly as after deleting an agent.
 *
 * Deleting the row is also what takes the brain's keyslot off the firewall's disk: the firewall's
 * next disk report gets a partner list without it, and the daemon unbinds what is no longer listed.
 */
export async function teardownGbrainBox(row: typeof vm.$inferSelect): Promise<void> {
  if (row.role !== "gbrain") throw new Error(`teardownGbrainBox called on a ${row.role} box`);
  await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, row.id));
  try {
    await releaseSshFirewallsFor(row.id);
    if (row.hetznerServerId) await deleteServer(row.hetznerServerId);
    // The per-box egress firewall applyEgressLockdown made (`cc-egress-<id>`), as an agent's
    // teardown does: Hetzner keeps it after the server goes, and the project has a quota on them.
    if (row.hetznerFirewallId) await deleteFirewallWithRetry(row.hetznerFirewallId);
  } catch (error) {
    await db.update(vm).set({ status: "error", errorMessage: "brain teardown failed; delete it again" }).where(eq(vm.id, row.id));
    throw new ProvisioningError("failed to delete the brain", { cause: error });
  }
  await db.delete(vmConfig).where(eq(vmConfig.vmId, row.id));
  await db.delete(vm).where(eq(vm.id, row.id));
}

/**
 * Apply the egress-lockdown firewall to a secured OpenClaw box once it has bootstrapped
 * (called from /api/vm-agent/ready). The firewall is deliberately NOT applied at creation —
 * the box needs open egress to reach GitHub/apt for `ansible-pull`. Hetzner UNIONS applied
 * firewalls, so we both apply the restrictive egress firewall AND remove the default
 * allow-all firewall; otherwise the default's implicit allow-all-out defeats forced egress.
 *
 * Best-effort + idempotent: gated by ENABLE_MITM_PROVISIONING, no-ops unless the box is a
 * secured OpenClaw box with a Hetzner server and a ready org mitm box, and skips if a firewall
 * is already recorded. Returns the firewall id if applied.
 */
export async function applyEgressLockdown(
  vmRow: typeof vm.$inferSelect,
  opts: { egressReady?: boolean } = {},
): Promise<number | null> {
  if (!mitmProvisioningEnabled()) return null;
  // Agents and the brain: both send every request through the org firewall, and both are locked to
  // it the same way once they report ready (docs/plans/gbrain.md §6). A brain only on its own word
  // that its redirect is on (`egressReady`): one built before its vm-agent learned to turn it on
  // reports ready with no way through the firewall, and locking that one down would cut it off.
  if (vmRow.role === "gbrain" ? !opts.egressReady : vmRow.role !== "openclaw") return null;
  if (!vmRow.secured) return null;
  if (!vmRow.hetznerServerId) return null;

  const mitmBox = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, vmRow.organizationId), eq(vm.role, "mitm")),
    columns: { privateIp: true },
  });
  if (!mitmBox?.privateIp) return null;

  const serverId = vmRow.hetznerServerId;
  const defaultFwId = getFirewallId();

  // Derive the desired end-state from Hetzner so this is idempotent + retryable: callers re-run
  // it on later /ready calls until the lockdown is actually in place. The DB `hetznerFirewallId`
  // only tracks the firewall we created (for cleanup/reuse) — it is NOT treated as "done"; the
  // real signal is the server's live firewall set.
  const { server } = await getServer(serverId);
  // The API always returns it on a 200; the generated type marks it optional. Throwing keeps this
  // retryable: the caller logs it and the next /ready tries again.
  if (!server) throw new Error(`Hetzner returned no server for ${serverId}`);
  const applied = ((server.public_net as { firewalls?: Array<{ id: number }> }).firewalls ?? []).map(
    (f) => f.id,
  );

  // Backfill the private-net IP if creation did not return it (see provisionOpenclawVm). Without
  // it the org proxy cannot attribute this box's traffic (`/api/vm-agent/identities` skips it).
  if (!vmRow.privateIp) {
    const ip = privateIpOf(server as { private_net?: Array<{ ip?: string }> });
    if (ip) await db.update(vm).set({ privateIp: ip }).where(eq(vm.id, vmRow.id));
  }

  let firewallId = vmRow.hetznerFirewallId ?? null;
  const hasEgress = firewallId != null && applied.includes(firewallId);
  const hasDefault = applied.includes(defaultFwId);

  // The live rules must equal what we would build now: the outbound rule must point at the mitm
  // box's CURRENT private IP (it may have been reprovisioned), and the inbound 22 rule must track
  // AGENT_SSH_DEBUG. Anything else is refreshed via set_rules on the next /ready.
  // What the rules SHOULD be. Normally the standard lockdown; for a box held by the kill switch's
  // fallback it is the narrower kill-switch set, because this function runs on every `/ready` and
  // would otherwise hand a stopped agent its egress back the moment it rebooted
  // (docs/features/kill-switch.md).
  const wanted = (await killSwitchRulesFor(vmRow, mitmBox.privateIp)) ?? egressFirewallRules(mitmBox.privateIp);
  let rulesCurrent = false;
  if (firewallId != null && hasEgress) {
    const fw = await getFirewall(firewallId);
    rulesCurrent = firewallRulesMatch(fw.firewall.rules, wanted);
  }

  // Locked down already: egress firewall applied (targeting the current IP) AND default removed.
  if (hasEgress && !hasDefault && rulesCurrent) return firewallId;

  // Create the egress firewall once and persist its id immediately, so it's tracked for cleanup
  // and reused (not duplicated) on a retry. A freshly created firewall already targets the
  // current IP; an existing one with stale rules is refreshed via set_rules.
  if (firewallId == null) {
    const fw = await createEgressFirewall({
      name: `cc-egress-${vmRow.id.slice(0, 8)}`,
      mitmPrivateIp: mitmBox.privateIp,
    });
    firewallId = fw.firewall.id;
    await db.update(vm).set({ hetznerFirewallId: firewallId }).where(eq(vm.id, vmRow.id));
    // `createEgressFirewall` always builds the standard rules, so a box held by the kill switch's
    // fallback needs them narrowed straight away rather than on some later pass.
    if (!firewallRulesMatch(egressFirewallRules(mitmBox.privateIp), wanted)) await setFirewallRules(firewallId, wanted);
  } else if (!rulesCurrent) {
    await setFirewallRules(firewallId, wanted);
  }
  if (!applied.includes(firewallId)) {
    await applyFirewallToServer(firewallId, serverId);
  }
  // Drop the default allow-all so egress is actually confined to the mitm box. This MUST
  // succeed for the lockdown to be real — do NOT swallow the error: let it propagate so the
  // caller logs the failure and a later /ready retries (the box is not yet truly locked down).
  if (hasDefault) {
    await removeFirewallFromServer(defaultFwId, serverId);
  }
  return firewallId;
}
