import "server-only";
import { emit } from "@/lib/events";
import { and, asc, eq, isNotNull, isNull, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { dockerHost, type DockerHostCheck, type DockerHostRow } from "@/lib/db/schema/docker-host";
import { vm } from "@/lib/db/schema/vm";
import { decryptSecret, encryptSecret } from "@/lib/secrets-crypto";
import { installId } from "@/app/(vm)/lib/cloud-setup.server";
import { addSshHostSchema, publicNamesSchema, type AddSshHostInput, type PublicNames } from "./docker-hosts.schema";
import { LOCAL_SUFFIX, domainSuffixOf } from "./front-proxy";
import { hostArchProblem, isOldArchRefusal, platformOf } from "./docker-arch";
import { boxImageForCheck } from "./docker-image.server";
import type { DockerHostUse, DockerHostView } from "./docker-hosts.types";

export type { DockerHostView };
import { fingerprint, fingerprintCommand, parseHostKey, setupLines, sshWhere } from "./docker-target";
import { DockerHostError, localDockerHost, localTarget, newSshKeypair, scanHostKey, sshTarget, withTarget, type DockerTarget } from "./docker-target.server";

/**
 * The Docker hosts of an organization (docs/plans/docker-provider.md §5): adding them, trusting a
 * server's SSH key, checking them, removing them. Creating agents on them is a later stage.
 */

/**
 * The check as the page, `docker_hosts_list` and New agent read it: a host whose platform the box
 * image it read has no build for is not ready, with the reason. A check from before arm64 hosts were
 * supported kept its refusal: it is asked to be run again rather than shown as it was.
 */
function usableCheck(check: DockerHostCheck | null): DockerHostCheck | null {
  if (!check) return check;
  if (!check.ok && isOldArchRefusal(check.problem)) {
    // Only an architecture that can run agents now; any other keeps a refusal, in today's words.
    const unsupported = hostArchProblem(check.arch);
    return { ...check, problem: unsupported ?? `This server was checked before ${platformOf(check.arch)} servers could run agents. Check it again.` };
  }
  const archProblem = check.ok ? hostArchProblem(check.arch, check.boxImage) : null;
  return archProblem ? { ...check, ok: false, problem: archProblem } : check;
}

export function viewOf(row: DockerHostRow): DockerHostView {
  const key = row.hostKey ? parseHostKey(row.hostKey) : null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    address: row.address,
    port: row.port,
    user: row.sshUser,
    where: row.kind === "local" ? localDockerHost() : sshWhere({ address: row.address ?? "", port: row.port ?? 22, user: row.sshUser ?? "" }),
    publicKey: row.publicKey,
    setup: row.kind === "ssh" && row.publicKey && row.sshUser ? setupLines({ user: row.sshUser, publicKey: row.publicKey }) : [],
    hostKey: key
      ? { type: key.type, fingerprint: fingerprint(row.hostKey!), command: fingerprintCommand(key.type), trustedAt: row.hostKeyTrustedAt?.toISOString() ?? null }
      : null,
    lastCheck: usableCheck(row.lastCheck ?? null),
    lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
    publicNames: row.publicNames ?? null,
    domainSuffix: domainSuffixOf(row.publicNames),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listDockerHosts(organizationId: string): Promise<DockerHostView[]> {
  const rows = await db.select().from(dockerHost).where(eq(dockerHost.organizationId, organizationId)).orderBy(asc(dockerHost.createdAt));
  return rows.map(viewOf);
}

/**
 * What is on each host of an organization (the Private cloud page, the Agents page's line): its agents,
 * every box (the firewall too, and boxes being deleted: each still holds the host, so a removal must
 * forget them), and the `.localhost` name of one agent, for the browser's check that it trusts the
 * console's CA. One query.
 */
export async function dockerHostsUse(organizationId: string): Promise<Record<string, DockerHostUse>> {
  const rows = await db
    .select({ hostId: vm.dockerHostId, role: vm.role, status: vm.status, name: vm.name, domainSuffix: vm.domainSuffix })
    .from(vm)
    .where(and(eq(vm.organizationId, organizationId), isNotNull(vm.dockerHostId)));
  const out: Record<string, DockerHostUse> = {};
  for (const r of rows) {
    const u = (out[r.hostId!] ??= { agents: 0, boxes: 0, localAgentHost: null });
    u.boxes += 1;
    if (r.role !== "openclaw" || r.status === "deleting") continue;
    u.agents += 1;
    if (!u.localAgentHost && r.domainSuffix === LOCAL_SUFFIX) u.localAgentHost = `${r.name}.${r.domainSuffix}`;
  }
  return out;
}

/**
 * The hosts that have agents, by name, in the order they were added: the Agents page's line. Empty
 * when any agent of the organization runs elsewhere (a self-hosted console can also create them at
 * Hetzner): the line would then be wrong for those.
 */
export async function dockerHostsWithAgents(organizationId: string): Promise<string[]> {
  const [hosts, use, elsewhere] = await Promise.all([
    db.select({ id: dockerHost.id, name: dockerHost.name }).from(dockerHost).where(eq(dockerHost.organizationId, organizationId)).orderBy(asc(dockerHost.createdAt)),
    dockerHostsUse(organizationId),
    db
      .select({ id: vm.id })
      .from(vm)
      .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting"), isNull(vm.dockerHostId)))
      .limit(1),
  ]);
  if (elsewhere.length) return [];
  return hosts.filter((h) => (use[h.id]?.agents ?? 0) > 0).map((h) => h.name);
}

async function hostOf(organizationId: string, id: string): Promise<DockerHostRow> {
  const [row] = await db
    .select()
    .from(dockerHost)
    .where(and(eq(dockerHost.organizationId, organizationId), eq(dockerHost.id, id)))
    .limit(1);
  if (!row) throw new DockerHostError("No such Docker host in this organization.");
  return row;
}

/** Every SQLSTATE in an error's cause chain (drizzle wraps the driver's error). */
function codesOf(error: unknown): string[] {
  const out: string[] = [];
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, i = 0; e && i < 5; e = e.cause as typeof e, i++) {
    if (typeof e.code === "string") out.push(e.code);
  }
  return out;
}

function isUnique(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
}

/** The console's own machine. One per organization. */
export async function addLocalHost(organizationId: string, userId: string): Promise<DockerHostView> {
  const now = new Date();
  try {
    const [row] = await db
      .insert(dockerHost)
      .values({ id: cuid(), organizationId, name: "This machine", kind: "local", createdBy: userId, createdAt: now, updatedAt: now })
      .returning();
    return viewOf(row);
  } catch (error) {
    if (isUnique(error)) throw new DockerHostError("This machine is on the list already.", { cause: error });
    throw error;
  }
}

/**
 * A server over SSH. The console makes its key pair now and keeps the private key encrypted; the
 * page shows the public key in the line to run on the server. No host key is trusted yet.
 */
export async function addSshHost(organizationId: string, userId: string, input: AddSshHostInput): Promise<DockerHostView> {
  const o = addSshHostSchema.parse(input);
  // Before the key is made: without SECRETS_ENCRYPTION_KEY it could not be kept.
  try {
    encryptSecret("probe");
  } catch (error) {
    throw new DockerHostError("The console has no SECRETS_ENCRYPTION_KEY, so it cannot keep a key for this server. Set it in the console's environment and restart it.", { cause: error });
  }
  const install = (await installId()).slice(0, 8);
  const keys = await newSshKeypair(`controlclaw-console-${install}`);
  const sealed = encryptSecret(keys.privateKey);
  const now = new Date();
  try {
    const [row] = await db
      .insert(dockerHost)
      .values({
        id: cuid(),
        organizationId,
        name: o.name,
        kind: "ssh",
        address: o.address,
        port: o.port,
        sshUser: o.user,
        keyCiphertext: sealed.ciphertext,
        keyIv: sealed.iv,
        keyAuthTag: sealed.authTag,
        publicKey: keys.publicKey,
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return viewOf(row);
  } catch (error) {
    if (isUnique(error)) throw new DockerHostError(`${o.user}@${o.address}:${o.port} is on the list already.`, { cause: error });
    throw error;
  }
}

/** What the server shows as its key now, next to the one trusted (if any). Trusts nothing. */
export async function scanDockerHostKey(organizationId: string, id: string): Promise<{
  type: string;
  fingerprint: string;
  command: string;
  trusted: "same" | "changed" | "none";
}> {
  const row = await hostOf(organizationId, id);
  if (row.kind !== "ssh" || !row.address || !row.port) throw new DockerHostError("Only a server over SSH has a key to trust.");
  const key = await scanHostKey({ address: row.address, port: row.port });
  if (!key) throw new DockerHostError(`${row.address} did not show an SSH key on port ${row.port}. Check the address and that sshd runs there.`);
  const line = `${key.type} ${key.key}`;
  const fp = fingerprint(line);
  const trusted = !row.hostKey ? "none" : fingerprint(row.hostKey) === fp ? "same" : "changed";
  return { type: key.type, fingerprint: fp, command: fingerprintCommand(key.type), trusted };
}

/**
 * Pins the server's key. The person compared a fingerprint with the server's; the console scans
 * again and pins only a key with that same fingerprint, so a key that changed in between is not
 * taken. Replacing a trusted key goes the same way.
 */
export async function trustDockerHostKey(organizationId: string, userId: string, id: string, expected: string): Promise<DockerHostView> {
  const row = await hostOf(organizationId, id);
  if (row.kind !== "ssh" || !row.address || !row.port) throw new DockerHostError("Only a server over SSH has a key to trust.");
  const key = await scanHostKey({ address: row.address, port: row.port });
  if (!key) throw new DockerHostError(`${row.address} did not show an SSH key on port ${row.port}.`);
  const line = `${key.type} ${key.key}`;
  if (fingerprint(line) !== expected.trim()) {
    throw new DockerHostError("The server now shows another key than the one you compared. Nothing was trusted. Look at the key again.");
  }
  const now = new Date();
  // A check made with another key says nothing about this one.
  const sameKey = row.hostKey === line;
  const [updated] = await db
    .update(dockerHost)
    .set({ hostKey: line, hostKeyTrustedBy: userId, hostKeyTrustedAt: now, updatedAt: now, ...(sameKey ? {} : { lastCheck: null, lastCheckedAt: null }) })
    .where(and(eq(dockerHost.organizationId, organizationId), eq(dockerHost.id, id)))
    .returning();
  if (!updated) throw new DockerHostError("No such Docker host in this organization.");
  return viewOf(updated);
}

/** How a host is reached. Swapped by the DB tests for a fake Docker that records every call. */
export const dockerConnect = { connect: (host: DockerHostRow): Promise<DockerTarget> => connectDockerHost(host) };

/**
 * How long the console tries a host before it counts as gone (forgetting its boxes): three tries,
 * 20 s apart, each with 10 s for `docker version`, so a short outage, a restart or a slow line is not
 * taken for a host that is gone. About a minute, under two at worst. The tests make it short.
 */
export const HOST_GONE_TRIES = { tries: 3, intervalMs: 20_000, timeoutMs: 10_000 };

/** Whether the host answers Docker on any of several tries over about a minute. */
async function hostAnswers(row: DockerHostRow): Promise<boolean> {
  for (let i = 0; i < HOST_GONE_TRIES.tries; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, HOST_GONE_TRIES.intervalMs));
    try {
      const ok = await withTarget(() => dockerConnect.connect(row), async (t) => (await t.run(["version", "--format", "{{.Server.Version}}"], { timeoutMs: HOST_GONE_TRIES.timeoutMs })).code === 0);
      if (ok) return true;
    } catch {
      // Not reached this time.
    }
  }
  return false;
}

/**
 * How the agents on this host are named (docs/plans/docker-provider.md §3.5). Agents keep the name
 * they were created with; the front proxy follows the setting at its next sync (`none` takes it
 * down, and with it every agent's public pages on this host).
 */
export async function setDockerHostPublicNames(organizationId: string, id: string, names: PublicNames): Promise<DockerHostView> {
  const value = publicNamesSchema.parse(names);
  const host = await hostOf(organizationId, id);
  // `.localhost` reaches only the machine the browser runs on, and the console's CA signs them.
  if (value.mode === "local" && host.kind !== "local") throw new DockerHostError("Only this machine can serve agents' pages at .localhost names. Pick another way for a server over SSH.");
  // Between Only this machine and a public name, not while agents of the other kind are here: the
  // front proxy serves one kind (loopback only, or the network), so the others would lose their pages.
  const toLocal = value.mode === "local";
  const toPublic = value.mode === "sslip" || value.mode === "domain";
  if (toLocal || toPublic) {
    const rows = await db
      .select({ name: vm.name, domainSuffix: vm.domainSuffix })
      .from(vm)
      .where(and(eq(vm.dockerHostId, id), ne(vm.status, "deleting")));
    const other = rows.filter((r) => {
      const s = (r.domainSuffix ?? "").toLowerCase();
      if (s === "internal" || s.endsWith(".internal")) return false;
      const local = s === "localhost" || s.endsWith(".localhost");
      return toLocal ? !local : local;
    });
    if (other.length) {
      const names = other.slice(0, 5).map((r) => r.name).join(", ") + (other.length > 5 ? `, and ${other.length - 5} more` : "");
      throw new DockerHostError(
        toLocal
          ? `Agents here have public names (${names}). Their pages would stop: delete them first, then choose Only this machine, or keep this setting.`
          : `Agents here are named for this machine only (${names}). Their pages are not served on the network: delete them first, then choose this, or keep Only this machine.`,
      );
    }
  }
  const [updated] = await db
    .update(dockerHost)
    .set({ publicNames: value, updatedAt: new Date() })
    .where(and(eq(dockerHost.organizationId, organizationId), eq(dockerHost.id, id)))
    .returning();
  if (!updated) throw new DockerHostError("No such Docker host in this organization.");
  return viewOf(updated);
}

/** A connection to the host, for the stages that create agents (and for the check). */
export async function connectDockerHost(row: DockerHostRow): Promise<DockerTarget> {
  if (row.kind === "local") return localTarget();
  if (!row.hostKey) throw new DockerHostError("Trust the server's SSH key first.");
  if (!row.address || !row.port || !row.sshUser || !row.keyCiphertext || !row.keyIv || !row.keyAuthTag) {
    throw new DockerHostError("This server's settings are incomplete. Remove it and add it again.");
  }
  let privateKey: string;
  try {
    privateKey = decryptSecret({ ciphertext: row.keyCiphertext, iv: row.keyIv, authTag: row.keyAuthTag });
  } catch (error) {
    throw new DockerHostError("The console could not read this server's key: SECRETS_ENCRYPTION_KEY changed since it was added. Remove the server and add it again.", { cause: error });
  }
  return sshTarget({ address: row.address, port: row.port, user: row.sshUser, privateKey, hostKey: row.hostKey });
}

/** Checks the host and keeps what it found. */
export async function checkDockerHost(organizationId: string, id: string): Promise<DockerHostView> {
  const row = await hostOf(organizationId, id);
  const check = await withTarget(() => dockerConnect.connect(row), async (t) => {
    const c = await t.check();
    // The image a create would use and its platforms, when the host is otherwise usable: a few
    // kilobytes from the registry. Kept as a fact, not as the check's verdict: the page and New agent
    // say "not ready" from it (`usableCheck`), but a create is never refused for it, since its own
    // pull decides (`ensureFirstPublishedImage`) and the read may be older than the release.
    // A failed check says nothing about the ports: what was known stays.
    if (!c.ok) return { ...c, ...(row.lastCheck?.pages ? { pages: row.lastCheck.pages } : {}) };
    const boxImage = await boxImageForCheck(t, platformOf(c.arch), { remote: row.kind === "ssh" });
    // This machine: whether the agents' pages can have 127.0.0.1:443, before the first agent is
    // made. Elsewhere the proxy's own last start says (kept from the check before).
    const pages =
      row.publicNames?.mode === "local"
        ? await (await import("./front-proxy.server")).probePagesPort(row.id, t)
        : (row.lastCheck?.pages ?? null);
    return { ...c, boxImage, ...(pages ? { pages } : {}) };
  });
  const now = new Date();
  const [updated] = await db
    .update(dockerHost)
    .set({ lastCheck: check, lastCheckedAt: now, updatedAt: now })
    .where(and(eq(dockerHost.organizationId, organizationId), eq(dockerHost.id, id)))
    .returning();
  if (!updated) throw new DockerHostError("No such Docker host in this organization.");
  // Its ports were taken before: Check starts the front proxy again (`syncFrontProxyRoutes`), which
  // records whether it got them. So freeing them and pressing Check clears it and opens the pages,
  // on This machine (where the probe has just said) and on a server over SSH (where it is the test).
  if (updated.lastCheck?.ok && row.lastCheck?.pages && !row.lastCheck.pages.ok) {
    await (await import("./front-proxy.server")).syncFrontProxyRoutes(id).catch(() => undefined);
    const [again] = await db.select().from(dockerHost).where(eq(dockerHost.id, id)).limit(1);
    if (again) return viewOf(again);
  }
  return viewOf(updated);
}

/**
 * Removes the host from the console, with its key. Nothing on the host is touched. A host that
 * still has boxes is refused.
 */
export async function removeDockerHost(organizationId: string, id: string, opts: { forgetBoxes?: boolean; actorUserId?: string | null } = {}): Promise<void> {
  const row = await hostOf(organizationId, id);
  // A host that is gone for good: its boxes cannot be deleted through it, so the console forgets them
  // through the usual delete with the container left out (billing, events, the firewall's records),
  // then the host. Only when the host really does not answer: one that answers has its agents
  // deleted from their pages, which removes their containers too.
  if (opts.forgetBoxes) {
    if (await hostAnswers(row)) throw new DockerHostError("This host still answers. Delete its agents from their pages instead; that removes their containers too.");
    const { teardownAgentVm } = await import("@/app/(vm)/lib/vm-teardown");
    const boxes = await db.select().from(vm).where(and(eq(vm.organizationId, organizationId), eq(vm.dockerHostId, id)));
    for (const box of boxes.filter((b) => b.role !== "mitm")) {
      await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, box.id));
      await teardownAgentVm({ ...box, status: "deleting" }, opts.actorUserId ?? null, { skipDocker: true, discardAgentMail: false });
      // Each forgotten agent in the organization's events, with why (the firewall's comes from the teardown).
      await emit({ type: "vm.delete", organizationId, actorUserId: opts.actorUserId ?? null, payload: { vmId: box.id, name: box.name, role: box.role, reason: "its Docker host is gone; forgotten with it" } });
    }
    // The firewall goes with its last agent; one kept (a mailbox, a phone number) has no host left.
    await db.delete(vm).where(and(eq(vm.organizationId, organizationId), eq(vm.dockerHostId, id)));
  }
  try {
    await db.delete(dockerHost).where(and(eq(dockerHost.organizationId, organizationId), eq(dockerHost.id, id)));
  } catch (error) {
    // `vm.docker_host_id` restricts: the host still has boxes. Postgres answers 23503 (17 and
    // earlier) or 23001 (restrict_violation: PGlite, Postgres 18), anywhere in the cause chain.
    if (codesOf(error).some((c) => c === "23503" || c === "23001")) {
      throw new DockerHostError("Agents or the firewall still run on this host. Delete them first, or, if the host is gone for good, remove it with its agents forgotten.", { cause: error });
    }
    throw error;
  }
}
