import "server-only";
import { createHash, createHmac } from "node:crypto";

/**
 * The object store, behind four methods. Everything the control plane does with backup bytes goes
 * through here, and it is deliberately the smallest surface that works: **presigned URLs**, so the
 * bytes go box ↔ store and never through us.
 *
 * S3-compatible by hand rather than through the AWS SDK. Two reasons, and the second is the one that
 * matters: SigV4 query presigning is sixty lines, and writing it here means the same code works
 * against AWS S3, against moto in development and S3Mock in CI, and against whatever store replaces them —
 * `BACKUP_S3_ENDPOINT` is all that changes. An SDK would also be a large new dependency in the one
 * process that holds a customer's credentials.
 *
 * Configuration (`docs/infrastructure.md`):
 *   BACKUP_S3_BUCKET       required; the feature is off without it
 *   BACKUP_S3_REGION       default eu-west-1
 *   BACKUP_S3_ACCESS_KEY   / BACKUP_S3_SECRET_KEY
 *   BACKUP_S3_ENDPOINT     optional; set for moto or another store. Path-style when set.
 *   BACKUP_S3_FORCE_PATH_STYLE  "1" to force path-style against an S3-compatible host
 */

export interface BackupStore {
  /** A URL a box may PUT ciphertext to, once, within `expiresIn` seconds. */
  putUrl(key: string, expiresIn?: number): Promise<string>;
  /** A URL a box (or a browser downloading the encrypted archive) may GET from. */
  getUrl(key: string, expiresIn?: number): Promise<string>;
  /** Size and existence, for the retention sweep and for "is this backup really there". */
  head(key: string): Promise<{ bytes: number } | null>;
  /** Idempotent: deleting something that is not there is a success. */
  delete(keys: string[]): Promise<void>;
}

const UNSIGNED = "UNSIGNED-PAYLOAD";
const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";
/** Long enough for a 5 GB upload on a slow box, short enough that a leaked URL ages out. */
export const DEFAULT_EXPIRY_S = 6 * 60 * 60;

export interface BackupStoreConfig {
  bucket: string;
  region: string;
  accessKey: string;
  secretKey: string;
  /** e.g. `http://127.0.0.1:9100` for moto. Empty means AWS S3. */
  endpoint: string;
  forcePathStyle: boolean;
}

export function backupStoreConfig(env: NodeJS.ProcessEnv = process.env): BackupStoreConfig | null {
  const bucket = env.BACKUP_S3_BUCKET?.trim();
  const accessKey = env.BACKUP_S3_ACCESS_KEY?.trim();
  const secretKey = env.BACKUP_S3_SECRET_KEY?.trim();
  if (!bucket || !accessKey || !secretKey) return null;
  const endpoint = (env.BACKUP_S3_ENDPOINT ?? "").trim().replace(/\/+$/, "");
  return {
    bucket,
    region: env.BACKUP_S3_REGION?.trim() || "eu-west-1",
    accessKey,
    secretKey,
    endpoint,
    // A custom endpoint is almost always path-style (moto, MinIO, Ceph); AWS is virtual-hosted.
    forcePathStyle: env.BACKUP_S3_FORCE_PATH_STYLE === "1" || endpoint !== "",
  };
}

/** Percent-encoding as SigV4 defines it: every byte but the unreserved set, and `/` kept in paths. */
function uriEncode(s: string, keepSlashes = false): string {
  let out = "";
  for (const byte of Buffer.from(s, "utf8")) {
    const ch = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-._~]/.test(ch) || (keepSlashes && ch === "/")) out += ch;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function sha256(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

function signingKey(cfg: BackupStoreConfig, date: string): Buffer {
  let key: Buffer = Buffer.from(`AWS4${cfg.secretKey}`, "utf8");
  for (const part of [date, cfg.region, SERVICE, "aws4_request"]) key = createHmac("sha256", key).update(part).digest();
  return key;
}

function endpointFor(cfg: BackupStoreConfig): { origin: string; host: string; prefix: string } {
  if (cfg.endpoint) {
    const u = new URL(cfg.endpoint);
    return { origin: u.origin, host: u.host, prefix: cfg.forcePathStyle ? `/${cfg.bucket}` : "" };
  }
  if (cfg.forcePathStyle) {
    const host = `s3.${cfg.region}.amazonaws.com`;
    return { origin: `https://${host}`, host, prefix: `/${cfg.bucket}` };
  }
  const host = `${cfg.bucket}.s3.${cfg.region}.amazonaws.com`;
  return { origin: `https://${host}`, host, prefix: "" };
}

/**
 * A presigned URL. Only `host` is signed, so a box may add its own `content-length` and
 * `content-type` — it cannot know the length of a sealed archive before producing it, and a signed
 * content-length would make the whole scheme need two round trips.
 */
export function presign(cfg: BackupStoreConfig, method: "GET" | "PUT" | "DELETE" | "HEAD", key: string, expiresIn: number, now = new Date()): string {
  const { origin, host, prefix } = endpointFor(cfg);
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${cfg.region}/${SERVICE}/aws4_request`;
  const path = `${prefix}/${uriEncode(key, true)}`;
  const query: Record<string, string> = {
    "X-Amz-Algorithm": ALGORITHM,
    "X-Amz-Credential": `${cfg.accessKey}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(Math.max(1, Math.min(expiresIn, 7 * 24 * 60 * 60))),
    "X-Amz-SignedHeaders": "host",
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k]!)}`)
    .join("&");
  const canonicalRequest = [method, path, canonicalQuery, `host:${host}\n`, "host", UNSIGNED].join("\n");
  const stringToSign = [ALGORITHM, amzDate, scope, sha256(canonicalRequest)].join("\n");
  const signature = createHmac("sha256", signingKey(cfg, date)).update(stringToSign).digest("hex");
  return `${origin}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Where a backup's bytes live. Organisation first so a bucket policy can be scoped per org later,
 * and the backup id in the middle so one backup's objects are adjacent. Every component is an id we
 * generated, so there is nothing here to escape.
 */
export function objectKeyFor(input: { organizationId: string; backupId: string; archiveKind: string }): string {
  return `${input.organizationId}/${input.backupId}/${input.archiveKind}.cc`;
}

class HttpBackupStore implements BackupStore {
  constructor(
    private readonly cfg: BackupStoreConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async putUrl(key: string, expiresIn = DEFAULT_EXPIRY_S): Promise<string> {
    return presign(this.cfg, "PUT", key, expiresIn);
  }

  async getUrl(key: string, expiresIn = DEFAULT_EXPIRY_S): Promise<string> {
    return presign(this.cfg, "GET", key, expiresIn);
  }

  async head(key: string): Promise<{ bytes: number } | null> {
    const res = await this.fetchImpl(presign(this.cfg, "HEAD", key, 300), { method: "HEAD" });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`The backup store could not be read (HTTP ${res.status}).`);
    return { bytes: Number(res.headers.get("content-length") ?? 0) };
  }

  async delete(keys: string[]): Promise<void> {
    // One request per key rather than the batch DELETE: the batch form signs its body, which the
    // query-presigning above deliberately does not do, and retention deletes a handful at a time.
    for (const key of keys) {
      const res = await this.fetchImpl(presign(this.cfg, "DELETE", key, 300), { method: "DELETE" });
      // 404 is success: the object is gone, which is what was asked for.
      if (!res.ok && res.status !== 404) throw new Error(`The backup store refused to delete an object (HTTP ${res.status}).`);
    }
  }
}

let override: BackupStore | null = null;

/** Test seam: the e2e script points this at MinIO, or at a store held in memory. */
export function setBackupStore(store: BackupStore | null): void {
  override = store;
}

/** Null when `BACKUP_S3_*` is not configured, which is what turns the whole feature off. */
export function backupStore(): BackupStore | null {
  if (override) return override;
  const cfg = backupStoreConfig();
  return cfg ? new HttpBackupStore(cfg) : null;
}

export function requireBackupStore(): BackupStore {
  const store = backupStore();
  if (!store) throw new Error("Backups aren’t set up on this deployment.");
  return store;
}
