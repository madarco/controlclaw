import { pgTable, text, timestamp, integer, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organization, user } from "./auth";

/**
 * A Docker host a self-hosted console creates agents on (docs/plans/docker-provider.md §5): the
 * console's own machine (`local`), or another server reached over SSH (`ssh`).
 *
 * - The SSH private key is made by the console and kept encrypted (`lib/secrets-crypto.ts`), like
 *   adoption codes. Only the public key is ever shown.
 * - `hostKey` is the server's SSH host key, as one `known_hosts` key (`ssh-ed25519 AAAA…`), pinned
 *   when an owner or admin trusts it. Every connection checks it; a changed key is refused.
 * - `lastCheck` is what the last check found (versions, architecture, the problem if any).
 * - `publicNames` is how the agents there are named, and whether they have public pages at all.
 */
export const dockerHost = pgTable(
  "docker_host",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").$type<DockerHostKind>().notNull(),
    address: text("address"),
    port: integer("port"),
    sshUser: text("ssh_user"),
    keyCiphertext: text("key_ciphertext"),
    keyIv: text("key_iv"),
    keyAuthTag: text("key_auth_tag"),
    publicKey: text("public_key"),
    hostKey: text("host_key"),
    hostKeyTrustedBy: text("host_key_trusted_by").references(() => user.id, { onDelete: "set null" }),
    hostKeyTrustedAt: timestamp("host_key_trusted_at"),
    lastCheck: jsonb("last_check").$type<DockerHostCheck>(),
    /** How the agents here are named (docs/plans/docker-provider.md §3.5). Null: not chosen yet. */
    publicNames: jsonb("public_names").$type<DockerHostPublicNames>(),
    lastCheckedAt: timestamp("last_checked_at"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    org: index("docker_host_org_idx").on(t.organizationId),
    // One entry for the console's own machine per organization.
    oneLocal: uniqueIndex("docker_host_one_local").on(t.organizationId).where(sql`${t.kind} = 'local'`),
    // One entry per server and user.
    oneSsh: uniqueIndex("docker_host_one_ssh").on(t.organizationId, t.address, t.port, t.sshUser).where(sql`${t.kind} = 'ssh'`),
  }),
);

export type DockerHostKind = "local" | "ssh";

/**
 * The agents' public names on a host: under `sslip.io` from its public IPv4 address, under the
 * owner's domain (a wildcard record to the host), `<agent>.localhost` with the console's own
 * certificates for a browser on this machine only (This machine), or none (no public address). The same shape as
 * `publicNamesSchema` in `app/(vm)/lib/docker/docker-hosts.schema.ts`.
 */
export type DockerHostPublicNames = { mode: "sslip"; ip: string } | { mode: "domain"; domain: string } | { mode: "local" } | { mode: "none" };

/** What a check of a Docker host found. `problem` is a sentence for the person, null when it is usable. */
export type DockerHostCheck = {
  ok: boolean;
  problem: string | null;
  serverVersion: string | null;
  composeVersion: string | null;
  arch: string | null;
  os: string | null;
  rootless: boolean | null;
  /** Free pairs of /24 networks in 172.31.0.0/16: one pair per organization's firewall. */
  freeSubnetPairs: number | null;
  /** The host's CPUs (`docker info` NCPU): no container gets a larger `--cpus`. Absent on a check made before it was read. */
  cpus?: number | null;
  /**
   * The box image a create would use, and the platforms the registry has for it (read at the check,
   * not pulled; `platforms` null: not read). Absent on a check made before it was read, or when there
   * was nothing to read (no release known, `DOCKER_BOX_IMAGE=base`).
   */
  boxImage?: { image: string; platforms: string[] | null; override: boolean } | null;
  /** Docker Desktop: the memory of its virtual machine, which every agent there shares (`docker info` MemTotal). */
  desktopMemoryBytes?: number | null;
  /** How long the check took, connecting included. */
  ms: number;
  /**
   * Whether the front proxy can take its port for the agents' pages (`127.0.0.1:443` on This
   * machine, 80 and 443 elsewhere): from the check (a short-lived probe on the same publish) and
   * from every sync of the proxy, which keeps it current. Absent: never tried.
   */
  pages?: DockerHostPages | null;
};

/** The front proxy's ports on a host: `ok` when it holds them or could take them. */
export type DockerHostPages = { ok: boolean; problem: string | null; at: string };

export type DockerHostRow = typeof dockerHost.$inferSelect;
