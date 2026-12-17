import { generateKeyPairSync, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { cloudSetup } from "@/lib/db/schema/cloud-setup";
import { withOrgLock } from "@/lib/db/org-lock";
import { isSelfHosted } from "@/lib/runtime-env";
import { setupCache, type CloudSetupCache } from "./cloud-setup-cache";
import { HetznerApiError, getProxyIp, hcloudFetch, ownershipSelector } from "./hetzner";
import { ProvisioningError } from "./provisioning-error";

/**
 * Setup on first use (docs/plans/own-cloud-key.md §1.2, phase 2): what a console makes at Hetzner
 * from the token alone, recorded in the one `cloud_setup` row.
 *
 * - The install id, for the `cc-install` label on everything the console creates.
 * - On a self-hosted console only: the inert SSH key and the default firewall, when
 *   `HCLOUD_NO_ACCESS_SSH_KEY` / `HCLOUD_FIREWALL_ID` are not set. An env var always wins, and the
 *   cloud sets both, so the cloud never creates either.
 *
 * Each is made once, under one lock, and looked up by its labels before it is made, so a crash
 * between the Hetzner call and the row write does not make a second one.
 */

const ROW_ID = "install";
const LOCK = "cloud-setup";

/** A Hetzner label value: 1 to 63 characters, alphanumeric at both ends, `-_.` inside. */
const LABEL_VALUE_RE = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/;

/**
 * The install id a deployment labels its resources with, without a database where it can.
 *
 * - `CC_INSTALL_ID` when set (an operator moving an install, or two consoles meant to share one).
 * - Vercel production: `production`. Previews: `preview` (they share one database and one project).
 * - Anything else (a self-hosted console, a developer's machine, an agentbox): the row's random id,
 *   made on first run, so two dev databases in our shared project never claim each other's servers.
 */
export function fixedInstallId(env: Record<string, string | undefined> = process.env): string | null {
  const explicit = env.CC_INSTALL_ID?.trim().toLowerCase();
  if (explicit) {
    // 40 characters at most: it goes into names such as `cc-no-access-<id>`, which Hetzner caps at 63.
    if (!LABEL_VALUE_RE.test(explicit) || explicit.length > 40) {
      throw new Error(`CC_INSTALL_ID ${JSON.stringify(explicit)} must be 1 to 40 lowercase letters, digits, "-", "_" or ".", starting and ending with a letter or digit`);
    }
    return explicit;
  }
  if (env.VERCEL_ENV === "production") return "production";
  if (env.VERCEL_ENV === "preview") return "preview";
  return null;
}

// A plain select, not `db.query`: the relational API needs the table in the client's schema, and a
// long-lived dev process can hold a client built before this table existed.
async function readRow() {
  const [row] = await db.select().from(cloudSetup).where(eq(cloudSetup.id, ROW_ID)).limit(1);
  return row;
}

/** Record what was made. Upserts: a deployment with a fixed install id has no row until now. */
async function save(install: string, patch: Partial<typeof cloudSetup.$inferInsert>) {
  await db
    .insert(cloudSetup)
    .values({ id: ROW_ID, installId: install, ...patch })
    .onConflictDoUpdate({ target: cloudSetup.id, set: { ...patch, updatedAt: new Date() } });
  return remember((await readRow())!);
}

function remember(row: { installId: string; noAccessKeyName: string | null; noAccessKeyId?: number | null; defaultFirewallId: number | null }): CloudSetupCache {
  return Object.assign(setupCache(), {
    installId: row.installId,
    noAccessKeyName: row.noAccessKeyName,
    noAccessKeyId: row.noAccessKeyId ?? null,
    defaultFirewallId: row.defaultFirewallId,
  });
}

/** Does the recorded resource still exist? Anything but a 404 counts as yes. */
async function stillThere(path: string): Promise<boolean> {
  try {
    await hcloudFetch(path);
    return true;
  } catch (error) {
    if (error instanceof HetznerApiError && error.status === 404) return false;
    throw error;
  }
}

/** Read the row into memory, so the synchronous readers (`getFirewallId`, `operatorSshKeys`) see it after a restart. */
export async function loadCloudSetup(): Promise<void> {
  const row = await readRow();
  if (row) remember(row);
}

/** One line for the start-up log: what this console has made so far. */
export function describeCloudSetup(): string {
  const c = setupCache();
  return c.installId ? `install ${c.installId}: firewall ${c.defaultFirewallId ?? "none yet"}, SSH key ${c.noAccessKeyName ?? "none yet"}` : "nothing made yet";
}

/** What a console that is not self-hosted labels with when it cannot read its row. */
const FALLBACK_INSTALL_ID = "dev";

/**
 * This deployment's install id, making the row on first use when it has none fixed.
 *
 * A console that is not self-hosted never fails because of this table: a developer's database may
 * not have the migration yet (`pnpm dev` does not migrate), and a create or a delete must not break,
 * or a rollback leak a server, over a label. It labels with `dev` instead and says so once.
 * A self-hosted console needs the table, so there the error is thrown.
 */
export async function installId(): Promise<string> {
  const fixed = fixedInstallId();
  if (fixed) return fixed;
  const cached = setupCache().installId;
  if (cached) return cached;
  if (isSelfHosted()) return installIdFromRow();
  try {
    return await installIdFromRow();
  } catch (error) {
    // Only a missing table, and not remembered: a passing database error must not pin a process to
    // the shared `dev` label, and the real id is used as soon as the migration has run.
    if (!isUndefinedTable(error)) throw error;
    if (!warnedNoTable) console.warn(`[cloud-setup] there is no cloud_setup table yet (run the migrations); labelling with cc-install=${FALLBACK_INSTALL_ID}`);
    warnedNoTable = true;
    return FALLBACK_INSTALL_ID;
  }
}

let warnedNoTable = false;

/** Postgres `undefined_table` (42P01), on the error or on what it wraps. */
function isUndefinedTable(error: unknown): boolean {
  for (let e: unknown = error, i = 0; e && i < 4; e = (e as { cause?: unknown }).cause, i++) {
    if ((e as { code?: unknown }).code === "42P01") return true;
  }
  return false;
}

async function installIdFromRow(): Promise<string> {
  const existing = await readRow();
  if (existing) return remember(existing).installId!;
  return withOrgLock(LOCK, async () => {
    const again = await readRow();
    if (again) return remember(again).installId!;
    // `cc-` and 12 base-36 characters: short in a label, unique enough for one Hetzner project.
    const id = `cc-${BigInt(`0x${randomBytes(8).toString("hex")}`).toString(36).slice(0, 12)}`;
    await db.insert(cloudSetup).values({ id: ROW_ID, installId: id }).onConflictDoNothing();
    return remember((await readRow())!).installId!;
  });
}

/** The labels every resource the console creates carries. */
export async function ownershipLabels(): Promise<Record<string, string>> {
  return { "managed-by": "controlclaw", "cc-install": await installId() };
}

type Labelled = { id: number; name: string; labels?: Record<string, string> };

/** The one resource of `kind` this install made for `role`, if a crash left it unrecorded. */
async function findOwn(kind: "ssh_keys" | "firewalls", role: string): Promise<Labelled | null> {
  const selector = `${ownershipSelector(await installId())},cc-role==${role}`;
  const res = await hcloudFetch<Record<string, Labelled[]>>(`/${kind}?label_selector=${encodeURIComponent(selector)}`);
  return res[kind]?.[0] ?? null;
}

/** The public half of a fresh Ed25519 key in OpenSSH form. The private half is never kept. */
export function throwawayPublicKey(comment: string): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const field = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  const blob = Buffer.concat([field(Buffer.from("ssh-ed25519")), field(raw)]);
  return `ssh-ed25519 ${blob.toString("base64")} ${comment}`;
}

/**
 * The name of the inert SSH key new boxes are created with. `HCLOUD_NO_ACCESS_SSH_KEY` wins. On a
 * self-hosted console without it, one is made: a fresh key whose private half is dropped at once, so
 * Hetzner does not set a root password and nobody holds a way in. `null` in the cloud without the
 * variable, as before (`operatorSshKeys` logs it).
 */
export async function ensureNoAccessKey(): Promise<string | null> {
  const fromEnv = process.env.HCLOUD_NO_ACCESS_SSH_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (!isSelfHosted()) return null;
  const cache = setupCache();
  if (cache.noAccessKeyName && cache.keyChecked) return cache.noAccessKeyName;
  // Outside the lock: `installId` may take it itself, and the lock is not reentrant.
  const install = await installId();
  return withOrgLock(LOCK, async () => {
    const row = await readRow();
    // Recorded, and checked once per process: an owner who deleted the key at Hetzner gets a new one
    // rather than every create failing on a name Hetzner no longer knows.
    if (row?.noAccessKeyName) {
      const there = row.noAccessKeyId
        ? await stillThere(`/ssh_keys/${row.noAccessKeyId}`)
        : ((await hcloudFetch<{ ssh_keys: Labelled[] }>(`/ssh_keys?name=${encodeURIComponent(row.noAccessKeyName)}`)).ssh_keys ?? []).length > 0;
      if (there) {
        remember(row).keyChecked = true;
        return row.noAccessKeyName;
      }
      console.warn(`[cloud-setup] the SSH key ${row.noAccessKeyName} is gone at Hetzner; making a new one`);
    }
    let key = await findOwn("ssh_keys", "no-access-key");
    if (!key) {
      const name = `cc-no-access-${install}`;
      try {
        const created = await hcloudFetch<{ ssh_key: Labelled }>("/ssh_keys", {
          method: "POST",
          body: JSON.stringify({ name, public_key: throwawayPublicKey(name), labels: { ...(await ownershipLabels()), "cc-role": "no-access-key" } }),
        });
        key = created.ssh_key;
      } catch (error) {
        if (error instanceof HetznerApiError && error.code === "uniqueness_error") {
          throw new ProvisioningError(`An SSH key named ${name} exists but was not made by this console. Remove it or set HCLOUD_NO_ACCESS_SSH_KEY.`, { cause: error });
        }
        throw error;
      }
    }
    const saved = await save(install, { noAccessKeyName: key.name, noAccessKeyId: key.id });
    saved.keyChecked = true;
    return saved.noAccessKeyName!;
  });
}

type RuleLike = { direction: string; protocol: string; port?: string | null; source_ips?: string[]; destination_ips?: string[] };

/** The same rule set, whatever the order and however Hetzner writes a rule with no port. */
function sameRules(live: RuleLike[], wanted: RuleLike[]): boolean {
  const key = (r: RuleLike) =>
    [r.direction, r.protocol, r.port ?? "", [...(r.source_ips ?? [])].sort().join(","), [...(r.destination_ips ?? [])].sort().join(",")].join("|");
  const a = live.map(key).sort();
  const b = wanted.map(key).sort();
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

/** The rules of Terraform's `controlclaw-vm` firewall (infra/hetzner-firewall.tf), without SSH. IPv4 only, as there: boxes have no IPv6. */
export function defaultFirewallRules(proxyIp: string) {
  const any = ["0.0.0.0/0"];
  return [
    { direction: "in", protocol: "tcp", port: "80", source_ips: [`${proxyIp}/32`], description: "ACME via proxy" },
    { direction: "in", protocol: "tcp", port: "443", source_ips: [`${proxyIp}/32`], description: "HTTPS via proxy" },
    { direction: "in", protocol: "icmp", source_ips: any, description: "ICMP" },
    { direction: "out", protocol: "tcp", port: "1-65535", destination_ips: any, description: "All TCP" },
    { direction: "out", protocol: "udp", port: "1-65535", destination_ips: any, description: "All UDP" },
    { direction: "out", protocol: "icmp", destination_ips: any, description: "ICMP" },
  ];
}

/**
 * The firewall every new box starts with, until `/ready` swaps it for its own egress firewall.
 * `HCLOUD_FIREWALL_ID` wins. On a self-hosted console without it, one is made with the rules
 * Terraform gives ours. `null` in the cloud without the variable, as before.
 */
export async function ensureDefaultFirewall(): Promise<number | null> {
  const fromEnv = process.env.HCLOUD_FIREWALL_ID?.trim();
  if (fromEnv) return parseInt(fromEnv, 10);
  if (!isSelfHosted()) return null;
  const cache = setupCache();
  if (cache.defaultFirewallId && cache.firewallChecked) return cache.defaultFirewallId;
  // Before the lock: a missing proxy address is a setting to fix, not something to retry.
  let proxyIp: string;
  try {
    proxyIp = getProxyIp();
  } catch (error) {
    throw new ProvisioningError("Set VM_PROXY_IP to your proxy box's address, then try again.", { cause: error });
  }
  const install = await installId();
  return withOrgLock(LOCK, async () => {
    const row = await readRow();
    // Recorded, and checked once per process: made again if the owner deleted it, and its rules put
    // back to the current proxy address if VM_PROXY_IP changed since it was made.
    if (row?.defaultFirewallId) {
      const live = await hcloudFetch<{ firewall: { rules?: RuleLike[] } }>(`/firewalls/${row.defaultFirewallId}`).catch((error) => {
        if (error instanceof HetznerApiError && error.status === 404) return null;
        throw error;
      });
      if (live) {
        if (!sameRules(live.firewall.rules ?? [], defaultFirewallRules(proxyIp))) {
          console.warn(`[cloud-setup] the default firewall's rules differ from what this console wants (proxy ${proxyIp}); setting them`);
          await hcloudFetch(`/firewalls/${row.defaultFirewallId}/actions/set_rules`, { method: "POST", body: JSON.stringify({ rules: defaultFirewallRules(proxyIp) }) });
        }
        remember(row).firewallChecked = true;
        return row.defaultFirewallId;
      }
      console.warn(`[cloud-setup] the default firewall ${row.defaultFirewallId} is gone at Hetzner; making a new one`);
    }
    let fw = await findOwn("firewalls", "default-firewall");
    if (!fw) {
      try {
        const created = await hcloudFetch<{ firewall: Labelled }>("/firewalls", {
          method: "POST",
          body: JSON.stringify({
            name: `cc-default-${install}`,
            rules: defaultFirewallRules(proxyIp),
            labels: { ...(await ownershipLabels()), "cc-role": "default-firewall" },
          }),
        });
        fw = created.firewall;
      } catch (error) {
        if (error instanceof HetznerApiError && error.code === "uniqueness_error") {
          throw new ProvisioningError(`A firewall named cc-default-${install} exists but was not made by this console. Remove it or set HCLOUD_FIREWALL_ID.`, { cause: error });
        }
        throw error;
      }
    }
    const saved = await save(install, { defaultFirewallId: fw.id });
    saved.firewallChecked = true;
    return saved.defaultFirewallId!;
  });
}
