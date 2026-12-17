import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createHash } from "node:crypto";
import { checkOrigin, denialMessage, nodeRequestFacts } from "@controlclaw/origin-guard";

/*
 * A dev stand-in, not what an agent box runs. The box's /files routes are the Rust vm-agent's
 * (rust/bins/vm-agent). This is the retired TS vm-agent's `routes/files.ts`, kept when that agent was
 * retired so `scripts/dev-fake-agent-box.ts` (and the Playwright spec e2e/files.spec.ts) can drive the
 * file explorer locally. Only the explorer's side of the protocol matters here: a change to it goes
 * into the Rust vm-agent first, then here. The session cookie, the box's own origin and Download
 * workspace are left out: the fake box is always `insecureDevNoAuth`.
 */

interface SessionClaims {
  canWrite: boolean;
  deviceId?: string;
}

/** The fake box has no session cookie to read: it is always `insecureDevNoAuth`. */
async function readSession(_cookie: string | undefined, _vmId: string): Promise<SessionClaims | null> {
  return null;
}

/** The fake box has no hostname of its own and no console to name. */
function allowedOrigins(): { box: string | null; console: string | null } {
  return { box: null, console: null };
}

function sameSite(a: string | null, b: string | null): boolean {
  const site = (origin: string | null) => {
    if (!origin) return null;
    try {
      return new URL(origin).hostname.split(".").slice(-2).join(".");
    } catch {
      return null;
    }
  };
  const x = site(a);
  return x !== null && x === site(b);
}

/** Download workspace. The fake box has none, so the export routes answer 503. */
interface WorkspaceExporter {
  readonly busy: boolean;
  baseName(): string;
  plan(): Promise<Record<string, unknown>>;
  stream(out: NodeJS.WritableStream): Promise<{ completed: boolean }>;
}

/**
 * Parse a small JSON body; null on bad JSON or when it grows past `limit` bytes.
 *
 * A request that came with a firewall token bound to it (`auth.ts`, `bindingProblem`) carries the
 * hash of the body the firewall signed. Any other body is refused here, as if it were not JSON:
 * the token is for that body and no other.
 */
async function readJsonBody(req: IncomingMessage, limit = 16384): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    // Bytes, not text: the hash below is of what was sent, and a character split over two chunks
    // must not change it.
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (v: Record<string, unknown> | null) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size > limit) {
        finish(null);
        req.destroy();
      }
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const bound = req as IncomingMessage & { ccBound?: true; ccBodySha256?: string };
      if (bound.ccBound && createHash("sha256").update(raw).digest("hex") !== bound.ccBodySha256) return finish(null);
      try {
        const parsed: unknown = JSON.parse(raw.toString("utf8"));
        finish(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null);
      } catch {
        finish(null);
      }
    });
    req.on("error", () => finish(null));
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extraHeaders });
  res.end(JSON.stringify(body));
}

/**
 * The workspace file explorer the console draws (`/dashboard/agents/<id>/files`).
 *
 *   GET  /files/list?path=        one directory, dirs first, hidden files included
 *   GET  /files/read?path=        a text preview (1 MB) or an image (20 MB), by content type
 *   GET  /files/download?path=    the file, streamed, as an attachment
 *   POST /files/upload?path=      the request body, streamed to a temp file and renamed (100 MB)
 *   POST /files/write?path=       the same, for an edit made in the console (1 MB, mtime-checked)
 *   POST /files/mkdir             { path }
 *   POST /files/rename            { from, to }
 *   POST /files/delete            { path, recursive }
 *   GET  /files/export/plan       what Download workspace would contain and roughly how big
 *   GET  /files/export            the readable .zip itself, streamed (workspace-export.ts)
 *
 * Two things make this different from every other route in this process.
 *
 * **The caller is a browser, not the control plane.** The bytes of a customer's files must not
 * pass through ControlClaw, so the console fetches these straight from the box's own hostname
 * (`https://<handle>.vm.controlclaw.com/__cc/agent/files/...`) with `credentials: "include"`.
 * The proof is therefore the same `__Host-cc_session` cookie the Open button mints — the paired
 * browser — and not the control plane's bearer JWT, which a page cannot hold. So this is handled
 * BEFORE the bearer gate in index.ts, the way the login shim and the firewall routes are, and
 * gates itself on the cookie's own claims. The cookie is host-only and `Path=/`, so it rides these
 * requests and no other box's.
 *
 * **Reading and writing are not the same permission.** Everyone who can open the agent can read
 * and download; changing the tree is for owners and admins. The console hides the buttons, but a
 * member can pair a browser and POST by hand, so the box decides too: the session cookie carries
 * a `canWrite` claim copied from the control plane's ticket, and `upload`, `write`, `mkdir`,
 * `rename` and `delete` refuse with 403 `read_only` without it. A session minted before the claim
 * existed has none and is read-only until the browser opens the agent again.
 *
 * **Every path here is attacker-controlled twice over**: by whoever holds the session, and by the
 * agent, which writes the tree being browsed. So a path is never trusted as text. It is resolved
 * with `realpath` — following every symlink the agent may have planted — and refused unless the
 * result is inside the workspace root; names on `DENIED` are refused as well, so a link to
 * `/opt/controlclaw/keys` is a 403 rather than the box's private key. The two checks are
 * redundant on a normal box (the keys live outside the root), which is the point: the deny list
 * still holds if the root is ever moved.
 */

export interface FileEntry {
  name: string;
  kind: "dir" | "file" | "other";
  size: number;
  /** ISO 8601, UTC. The console renders it in the viewer's zone. */
  mtime: string;
  /** Permission bits, octal, e.g. "0644". */
  mode: string;
  /** True when the entry itself is a symlink; `kind` is then its target's. */
  symlink?: boolean;
  /** A symlink out of the workspace: shown so the tree is honest, never opened. */
  blocked?: boolean;
}

export interface FilesWrite {
  /** `export` is Download workspace: not a write, but worth the same line on Activity. */
  op: "upload" | "write" | "mkdir" | "rename" | "delete" | "export";
  path: string;
  /** Bytes written, or null where the operation has no size (mkdir, rename, delete). */
  size: number | null;
}

export interface FilesServiceOptions {
  /** OpenClaw's home. Everything outside it is invisible here. */
  root: string;
  /** The box's own id; the session cookie must name it. */
  vmId: string | null;
  /** Absolute paths refused by name whatever a symlink says. */
  denied?: string[];
  /** Console origins allowed to send a credentialed cross-origin fetch, beyond the box's own. */
  extraOrigins?: string[];
  /** Where a write is announced. Never awaited by the request it describes. */
  onWrite?: (write: FilesWrite) => void;
  /** Download workspace. Without it the export routes answer 503. */
  exporter?: WorkspaceExporter;
  /** Overrides for the caps below. Tests and the dev fake box set small ones. */
  limits?: Partial<FilesLimits>;
  /** The review a template preview left for the explorer (templates.ts `readTemplateReview`), or null. */
  templateReview?: () => unknown;
  /**
   * Serve every request with no session and no origin check. ONLY `scripts/dev-fake-agent-box.ts`
   * sets this, because a loopback fake box is a different site from the dev console and so can
   * never be handed the host-only cookie. `src/index.ts` — the code that runs on a real box —
   * never sets it, and there is no environment variable that can turn it on.
   */
  insecureDevNoAuth?: boolean;
  /**
   * With `insecureDevNoAuth`, answer as if the caller were a read-only member. There is no cookie
   * to carry a claim in that mode, so this is how the dev fake box and the spec exercise the
   * write gate at all. Ignored without it.
   */
  insecureDevReadOnly?: boolean;
}

export interface FilesLimits {
  textPreviewBytes: number;
  imagePreviewBytes: number;
  uploadMaxBytes: number;
  recursiveDeleteMaxEntries: number;
  listMaxEntries: number;
}

/** A text preview stops here; the console says so and offers Download. */
export const TEXT_PREVIEW_BYTES = 1024 * 1024;
/** An image larger than this is not previewed inline, only downloaded. */
export const IMAGE_PREVIEW_BYTES = 20 * 1024 * 1024;
/** Hard cap on one upload. */
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
/** A recursive delete above this many entries is refused rather than run. */
export const RECURSIVE_DELETE_MAX_ENTRIES = 10_000;
/** One listing never returns more than this; the console says the rest is hidden. */
export const LIST_MAX_ENTRIES = 5_000;

/**
 * Refused by name, whatever the root is and whatever a symlink points at: the box's keypairs and
 * the OpenClaw gateway token (`keys`), the vm-agent's own cursors and state (`state`), and the
 * agent bundle itself. `/opt/controlclaw` is their parent and covers anything added there later.
 */
const DEFAULT_DENIED = [
  "/opt/controlclaw",
  "/opt/controlclaw/keys",
  "/opt/controlclaw/keys/openclaw_gateway_token",
  "/opt/controlclaw/state",
  "/opt/controlclaw/agent",
  // The account's own credentials. OpenClaw can read them anyway, but the explorer must not be a
  // second way to read or rewrite them: `~/.ssh/authorized_keys` is what rescue access writes, and
  // a key dropped in there through this page would be a shell with no grant behind it.
  `${process.env.HOME ?? "/home/controlclaw"}/.ssh`,
  `${process.env.HOME ?? "/home/controlclaw"}/.openclaw/credentials`,
];

const EXT_MIME: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".jsonl": "application/json",
  ".ndjson": "application/json",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
  ".ini": "text/plain",
  ".conf": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".xml": "text/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".jsx": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".py": "text/x-python",
  ".rb": "text/x-ruby",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".java": "text/x-java",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cpp": "text/x-c++",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".sql": "text/x-sql",
  ".php": "text/x-php",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wav": "audio/wav",
};

/** Extensionless files OpenClaw and its tools leave around that are plain text in practice. */
const TEXT_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "procfile",
  "license",
  "readme",
  "changelog",
  "authors",
  "notice",
  ".gitignore",
  ".dockerignore",
  ".npmrc",
  ".bashrc",
  ".profile",
  ".bash_profile",
  ".editorconfig",
]);

export function mimeFor(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  // A dotfile with no second dot (".bashrc") has no extension; its whole name is the key.
  const ext = dot > 0 ? lower.slice(dot) : "";
  // `.env` has no extension by that rule and `.env.local`'s is `.local`, so both need naming.
  if (lower === ".env" || lower.startsWith(".env.")) return "text/plain";
  if (ext && EXT_MIME[ext]) return EXT_MIME[ext];
  if (TEXT_BASENAMES.has(lower)) return "text/plain";
  return "application/octet-stream";
}

/** Whether the console can show this as text. SVG is an image but reads better as source. */
export function isTextual(mime: string): boolean {
  return mime.startsWith("text/") || mime === "application/json" || mime === "image/svg+xml";
}

export function isPreviewableImage(mime: string): boolean {
  return mime.startsWith("image/") && mime !== "image/svg+xml";
}

export function humanBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let v = n / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export class FilesError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Normalise a request's `path` into a root-relative POSIX path. Absolute paths, `..` segments and
 * NUL bytes are dropped here rather than refused, because `resolve()` below would otherwise be
 * asked to work on them; what actually enforces the boundary is the realpath check.
 */
export function normalizeRelative(input: string | null | undefined): string {
  const raw = (input ?? "").replace(/\0/g, "");
  const parts: string[] = [];
  for (const seg of raw.split(/[\\/]+/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}

/** True when `candidate` is `root` or sits inside it. Both must already be real paths. */
export function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * `realpath` for a path that may not exist yet: the nearest existing ancestor is resolved and the
 * rest is joined back on. What it returns is where the path WILL be once something creates it.
 */
export async function realpathLenient(path: string): Promise<string> {
  const missing: string[] = [];
  let cursor = resolve(path);
  for (;;) {
    try {
      const real = await realpath(cursor);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return resolve(path);
      missing.push(basename(cursor));
      cursor = parent;
    }
  }
}

export class FilesService {
  /** The root's own realpath, resolved once: /home may itself be a symlink. */
  private rootReal: string | null = null;
  private readonly denied: string[];
  readonly limits: FilesLimits;

  constructor(private readonly opts: FilesServiceOptions) {
    this.denied = (opts.denied ?? DEFAULT_DENIED).map((p) => resolve(p));
    this.limits = {
      textPreviewBytes: TEXT_PREVIEW_BYTES,
      imagePreviewBytes: IMAGE_PREVIEW_BYTES,
      uploadMaxBytes: UPLOAD_MAX_BYTES,
      recursiveDeleteMaxEntries: RECURSIVE_DELETE_MAX_ENTRIES,
      listMaxEntries: LIST_MAX_ENTRIES,
      ...opts.limits,
    };
  }

  get vmId(): string | null {
    return this.opts.vmId;
  }

  templateReview(): unknown {
    return this.opts.templateReview?.() ?? null;
  }

  get exporter(): WorkspaceExporter | null {
    return this.opts.exporter ?? null;
  }

  get openToAnyone(): boolean {
    return this.opts.insecureDevNoAuth === true;
  }

  /** What an `openToAnyone` box pretends the session said. Writable unless told otherwise. */
  get openToAnyoneCanWrite(): boolean {
    return this.opts.insecureDevReadOnly !== true;
  }

  /**
   * Who may call the file routes with this box's cookie: the box's own page (/__cc/files), and the
   * console only while it is the same *site* as the box — a `vm.controlclaw.com` box, whose console
   * still renders the explorer itself. For a `ccl.bot` box the browser would not send the cookie
   * cross-site anyway; listing the console there would be an exception with nothing to gain.
   */
  get origins(): string[] {
    const { box, console: consoleOrigin } = allowedOrigins();
    const consoleIfSameSite = sameSite(box, consoleOrigin) ? consoleOrigin : null;
    return [box, consoleIfSameSite, ...(this.opts.extraOrigins ?? [])].filter((o): o is string => !!o);
  }

  private async root(): Promise<string> {
    this.rootReal ??= await realpath(this.opts.root);
    return this.rootReal;
  }

  /**
   * The deny list, each entry as a real path. `assertAllowed` is handed real paths, so an entry
   * under a symlinked directory (macOS's /var → /private/var, or a /home that is a link) would
   * otherwise never match and the credentials it names would be browsable.
   *
   * An entry that does not exist yet (`~/.ssh` on a fresh box) is resolved through its nearest
   * existing ancestor. Falling back to the unresolved path, and caching that, meant the first
   * request to the box decided for good whether that entry could ever match: it could not, and a
   * later write into it was allowed.
   */
  private deniedReal: string[] | null = null;
  private async deniedList(): Promise<string[]> {
    this.deniedReal ??= await Promise.all(this.denied.map(realpathLenient));
    return this.deniedReal;
  }

  private async assertAllowed(real: string): Promise<void> {
    for (const d of await this.deniedList()) {
      if (isInside(d, real)) {
        throw new FilesError(403, "denied", "That path is part of the box's own credentials and is not browsable.");
      }
    }
  }

  /**
   * Resolve a path that must already exist. `realpath` is what follows symlinks, so a link the
   * agent planted at `~/notes -> /opt/controlclaw/keys` lands outside the root and is refused
   * here rather than read.
   */
  async resolveExisting(rel: string): Promise<{ rel: string; abs: string }> {
    const root = await this.root();
    const normalized = normalizeRelative(rel);
    let real: string;
    try {
      real = await realpath(normalized ? join(root, normalized) : root);
    } catch {
      throw new FilesError(404, "not_found", "No such file or folder.");
    }
    if (!isInside(root, real)) {
      throw new FilesError(403, "outside_root", "That path leaves the agent's workspace.");
    }
    await this.assertAllowed(real);
    return { rel: normalized, abs: real };
  }

  /**
   * Resolve a path WITHOUT following a symlink in its last segment: the PARENT is resolved the
   * strict way above and the name is appended, so a symlinked parent cannot smuggle the path out
   * of the root, while the entry itself stays the entry.
   *
   * That distinction is the whole point for a write. Deleting `notes -> /etc` must unlink the
   * link, not touch /etc; renaming it must move the link. Reading it, on the other hand, goes
   * through `resolveExisting` and is refused, because reading it really would read /etc.
   */
  async resolveEntry(rel: string): Promise<{ rel: string; abs: string; parent: string; name: string }> {
    const normalized = normalizeRelative(rel);
    if (!normalized) {
      const root = await this.root();
      return { rel: "", abs: root, parent: root, name: "" };
    }
    const name = basename(normalized);
    if (!name || name === "." || name === "..") throw new FilesError(400, "bad_path", "That name is not allowed.");
    const parentRel = dirname(normalized) === "." ? "" : dirname(normalized);
    const parent = await this.resolveExisting(parentRel);
    const st = await stat(parent.abs).catch(() => null);
    if (!st?.isDirectory()) throw new FilesError(400, "not_a_directory", "The destination is not a folder.");
    const abs = join(parent.abs, name);
    await this.assertAllowed(abs);
    return { rel: normalized, abs, parent: parent.abs, name };
  }

  /** The same, for a path that must not be the workspace root (an upload, a new folder, a move). */
  async resolveForCreate(rel: string): Promise<{ rel: string; abs: string; parent: string; name: string }> {
    const entry = await this.resolveEntry(rel);
    if (!entry.rel) throw new FilesError(400, "bad_path", "A name is required.");
    return entry;
  }

  async list(rel: string): Promise<{ path: string; entries: FileEntry[]; truncated: boolean }> {
    const root = await this.root();
    const { rel: relPath, abs } = await this.resolveExisting(rel);
    const dirStat = await stat(abs);
    if (!dirStat.isDirectory()) throw new FilesError(400, "not_a_directory", "That is a file, not a folder.");
    const names = await readdir(abs);
    const truncated = names.length > this.limits.listMaxEntries;
    const entries: FileEntry[] = [];
    for (const name of names.slice(0, this.limits.listMaxEntries)) {
      const entry = await describe(root, join(abs, name), name);
      if (entry) entries.push(entry);
    }
    entries.sort((a, b) => {
      if ((a.kind === "dir") !== (b.kind === "dir")) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" });
    });
    return { path: relPath, entries, truncated };
  }

  /** The file a read/download is about, with the checks both of them share. */
  async fileFor(rel: string): Promise<{ rel: string; abs: string; size: number; mtime: string; mime: string }> {
    const { rel: relPath, abs } = await this.resolveExisting(rel);
    const st = await stat(abs);
    if (st.isDirectory()) throw new FilesError(400, "is_a_directory", "That is a folder, not a file.");
    if (!st.isFile()) throw new FilesError(400, "not_a_file", "That is not a regular file.");
    return { rel: relPath, abs, size: st.size, mtime: st.mtime.toISOString(), mime: mimeFor(basename(abs)) };
  }

  async mkdir(rel: string): Promise<{ path: string }> {
    const target = await this.resolveForCreate(rel);
    try {
      await mkdir(target.abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new FilesError(409, "exists", "Something with that name is already there.");
      }
      throw new FilesError(500, "mkdir_failed", "Could not create the folder.");
    }
    this.announce({ op: "mkdir", path: target.rel, size: null });
    return { path: target.rel };
  }

  async rename(fromRel: string, toRel: string): Promise<{ from: string; to: string }> {
    const from = await this.resolveEntry(fromRel);
    if (!from.rel) throw new FilesError(400, "bad_path", "The workspace root cannot be renamed.");
    if (!(await exists(from.abs))) throw new FilesError(404, "not_found", "No such file or folder.");
    const to = await this.resolveForCreate(toRel);
    if (await exists(to.abs)) throw new FilesError(409, "exists", "Something with that name is already there.");
    // A folder cannot be moved inside itself; rename() returns EINVAL, which reads as a bug.
    if (isInside(from.abs, to.abs)) throw new FilesError(400, "bad_path", "A folder cannot be moved into itself.");
    try {
      await rename(from.abs, to.abs);
    } catch {
      throw new FilesError(500, "rename_failed", "Could not rename that.");
    }
    this.announce({ op: "rename", path: `${from.rel} → ${to.rel}`, size: null });
    return { from: from.rel, to: to.rel };
  }

  async delete(rel: string, recursive: boolean): Promise<{ path: string; entries: number }> {
    const { rel: relPath, abs } = await this.resolveEntry(rel);
    if (!relPath) throw new FilesError(400, "bad_path", "The workspace root cannot be deleted.");
    const st = await lstat(abs).catch(() => null);
    if (!st) throw new FilesError(404, "not_found", "No such file or folder.");
    // A symlink is unlinked, never followed: deleting the link is not deleting its target.
    if (st.isSymbolicLink() || !st.isDirectory()) {
      await unlink(abs).catch(() => {
        throw new FilesError(500, "delete_failed", "Could not delete that.");
      });
      this.announce({ op: "delete", path: relPath, size: st.isSymbolicLink() ? null : st.size });
      return { path: relPath, entries: 1 };
    }
    const names = await readdir(abs);
    if (names.length > 0 && !recursive) {
      throw new FilesError(409, "not_empty", "That folder is not empty. Delete it with its contents to remove it.");
    }
    const entries = await countEntries(abs, this.limits.recursiveDeleteMaxEntries);
    if (entries === null) {
      throw new FilesError(
        413,
        "too_many_entries",
        `That folder holds more than ${this.limits.recursiveDeleteMaxEntries.toLocaleString("en-US")} items. Delete it from the agent's terminal instead.`,
      );
    }
    await rm(abs, { recursive: true, force: true });
    this.announce({ op: "delete", path: relPath, size: null });
    return { path: relPath, entries };
  }

  /**
   * Stream the request body into a temp file NEXT TO the target and rename it into place, so a
   * connection that dies halfway leaves the old file untouched rather than a half-written one.
   * The rename is atomic because both live in the same directory, i.e. the same filesystem.
   */
  async upload(req: IncomingMessage, rel: string, overwrite: boolean): Promise<{ path: string; size: number }> {
    const target = await this.resolveForCreate(rel);
    if (!overwrite && (await exists(target.abs))) {
      throw new FilesError(409, "exists", "A file with that name is already there.");
    }
    const spooled = await this.spool(req, target.parent, this.limits.uploadMaxBytes, "upload");
    // Re-checked after the body arrived: the file may have appeared while it was streaming.
    if (!overwrite && (await exists(target.abs))) {
      await unlink(spooled.tmp).catch(() => {});
      throw new FilesError(409, "exists", "A file with that name is already there.");
    }
    await commit(spooled.tmp, target.abs, "upload_failed");
    this.announce({ op: "upload", path: target.rel, size: spooled.written });
    return { path: target.rel, size: spooled.written };
  }

  /**
   * An edit made in the console, written back. The same temp-file-and-rename as an upload, with
   * two differences.
   *
   * The cap is the text preview's, because what the editor holds is the preview: saving a file
   * bigger than that would write back the first megabyte and silently drop the rest.
   *
   * And the write is optimistic: `expectMtime` is the file's date as the editor loaded it. The
   * agent writes to this tree too, so a file can change while someone is typing into it, and
   * overwriting that blindly would lose the agent's work with nothing to say so. Mismatched, the
   * write is refused and the console offers Reload or Overwrite; `expectMtime` null is that
   * Overwrite. `create` is New file: nothing may be there at all.
   */
  async write(
    req: IncomingMessage,
    rel: string,
    opts: { expectMtime: string | null; create: boolean },
  ): Promise<{ path: string; size: number; mtime: string }> {
    const target = await this.resolveForCreate(rel);
    if (opts.create && (await exists(target.abs))) {
      throw new FilesError(409, "exists", "Something with that name is already there.");
    }
    if (!opts.create) await this.assertWritableFile(target.abs, opts.expectMtime);
    const spooled = await this.spool(req, target.parent, this.limits.textPreviewBytes, "write");
    // Re-checked after the body arrived: the agent may have written to it while it was streaming.
    try {
      if (opts.create && (await exists(target.abs))) {
        throw new FilesError(409, "exists", "Something with that name is already there.");
      }
      if (!opts.create) await this.assertWritableFile(target.abs, opts.expectMtime);
    } catch (err) {
      await unlink(spooled.tmp).catch(() => {});
      throw err;
    }
    // The spool file is 0600 and the rename carries that with it, so a 0755 script edited here
    // would come back unexecutable, and a file made with New file would be unreadable to anything
    // on the box running as another user. Keep what the file had; give a new one the usual 0644.
    const previous = await stat(target.abs).catch(() => null);
    await chmod(spooled.tmp, previous ? previous.mode & 0o777 : 0o644).catch(() => {});
    await commit(spooled.tmp, target.abs, "write_failed");
    const st = await stat(target.abs).catch(() => null);
    this.announce({ op: "write", path: target.rel, size: spooled.written });
    return { path: target.rel, size: spooled.written, mtime: (st?.mtime ?? new Date()).toISOString() };
  }

  /**
   * What must be true of the thing on disk before an edit is renamed over it.
   *
   * `lstat`, not `stat`: renaming over a symlink replaces the LINK, so saving an edit to one
   * would quietly turn it into a plain file and break whatever it pointed at. A folder is a 400
   * rather than the EISDIR the rename would otherwise raise.
   *
   * Then the optimistic check. A null `expect` is the console saying "overwrite whatever is
   * there", which is what the conflict dialog's second button sends.
   */
  private async assertWritableFile(abs: string, expect: string | null): Promise<void> {
    const st = await lstat(abs).catch(() => null);
    if (st && !st.isFile()) {
      throw new FilesError(400, "not_a_file", "Only a plain file can be edited here.");
    }
    if (expect === null) return;
    if (!st) throw new FilesError(404, "not_found", "That file is no longer on the box.");
    if (st.mtime.toISOString() !== expect) {
      throw new FilesError(409, "changed", "The agent changed this file while you were editing it.");
    }
  }

  /**
   * The request body, on disk in a temp file next to where it is going, capped at `max`. Nothing
   * is renamed into place here: the caller re-checks its own preconditions first, because the
   * body took time to arrive and the tree may have moved under it.
   */
  private async spool(
    req: IncomingMessage,
    parent: string,
    max: number,
    op: "upload" | "write",
  ): Promise<{ tmp: string; written: number }> {
    const declared = Number(req.headers["content-length"] ?? "");
    if (Number.isFinite(declared) && declared > max) throw tooLargeError(op, max);
    const tmp = join(parent, `.cc-${op}-${randomUUID()}.part`);
    let written = 0;
    let tooBig = false;
    // Counts as it passes rather than listening for "data", which would put the request into
    // flowing mode behind pipeline's back and drop the first chunks on the floor.
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        written += chunk.length;
        if (written > max) {
          tooBig = true;
          done(new Error("body too large"));
          return;
        }
        done(null, chunk);
      },
    });
    const handle = await open(tmp, "wx", 0o600);
    // `autoClose: false` so the handle survives the pipeline and can be fsynced; the stream is
    // then destroyed explicitly, because it holds a reference that would make close() hang.
    const sink = handle.createWriteStream({ autoClose: false });
    try {
      await pipeline(req, meter, sink);
      await handle.sync();
    } catch (err) {
      sink.destroy();
      await handle.close().catch(() => {});
      await unlink(tmp).catch(() => {});
      if (tooBig) throw tooLargeError(op, max);
      console.error(`[files] ${op} failed:`, (err as Error).message);
      throw op === "write"
        ? new FilesError(400, "write_failed", "The edit did not reach the box.")
        : new FilesError(400, "upload_failed", "The upload did not finish.");
    }
    sink.destroy();
    await handle.close().catch(() => {});
    return { tmp, written };
  }

  announce(write: FilesWrite): void {
    try {
      this.opts.onWrite?.(write);
    } catch (err) {
      console.error("[files] activity report failed:", (err as Error).message);
    }
  }
}

/** Rename the spooled temp file into place, cleaning it up if that fails. */
async function commit(tmp: string, abs: string, code: string): Promise<void> {
  try {
    await rename(tmp, abs);
  } catch {
    await unlink(tmp).catch(() => {});
    throw new FilesError(500, code, "Could not save the file.");
  }
}

function tooLargeError(op: "upload" | "write", max: number): FilesError {
  return op === "write"
    ? new FilesError(413, "too_large", `The editor saves files up to ${humanBytes(max)}. Download this one, change it, and upload it back.`)
    : new FilesError(413, "too_large", `Files are limited to ${humanBytes(max)}.`);
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Walk a directory counting everything under it, giving up at `max`. Returning null rather than a
 * number is what makes the caller refuse the delete instead of starting one it cannot finish
 * quickly. Symlinks are counted, never followed, so a link cycle cannot make this run forever.
 */
async function countEntries(dir: string, max: number): Promise<number | null> {
  let count = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let names: string[];
    try {
      names = await readdir(current);
    } catch {
      continue;
    }
    for (const name of names) {
      count++;
      if (count > max) return null;
      const child = join(current, name);
      const st = await lstat(child).catch(() => null);
      if (st?.isDirectory()) stack.push(child);
    }
  }
  return count;
}

/** One directory entry. A symlink is described by its target, and flagged when it leaves the root. */
async function describe(root: string, abs: string, name: string): Promise<FileEntry | null> {
  const link = await lstat(abs).catch(() => null);
  if (!link) return null;
  if (!link.isSymbolicLink()) {
    return {
      name,
      kind: link.isDirectory() ? "dir" : link.isFile() ? "file" : "other",
      size: link.size,
      mtime: link.mtime.toISOString(),
      mode: modeOf(link.mode),
    };
  }
  const real = await realpath(abs).catch(() => null);
  const inside = real !== null && isInside(root, real);
  const target = inside ? await stat(abs).catch(() => null) : null;
  return {
    name,
    kind: target?.isDirectory() ? "dir" : target?.isFile() ? "file" : "other",
    size: target?.size ?? 0,
    mtime: (target ?? link).mtime.toISOString(),
    mode: modeOf(link.mode),
    symlink: true,
    ...(inside ? {} : { blocked: true }),
  };
}

function modeOf(mode: number): string {
  return (mode & 0o777).toString(8).padStart(4, "0");
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * CORS for a credentialed cross-ORIGIN (but same-SITE) fetch: the console lives on
 * `controlclaw.com` and the box on `<handle>.vm.controlclaw.com`. The allowlist is the box's own
 * origin plus the console that provisioned it, both already on disk.
 *
 * This is not the access check — `Sec-Fetch-Site` and the session cookie are. A cookie marked
 * `SameSite=Lax` is not sent on a cross-site request at all, and `__Host-` keeps it on this one
 * host, so a page on another site cannot make an authenticated call here whatever CORS says.
 */
function corsHeaders(req: IncomingMessage, origins: string[]): Record<string, string> {
  const origin = req.headers.origin;
  if (!origin || !origins.includes(origin)) return { Vary: "Origin" };
  return {
    Vary: "Origin",
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
  };
}

/**
 * The one Origin check (`@controlclaw/origin-guard`), for the same reason the live browser's route
 * has one and independently of CORS: every box and the console are one site, so `SameSite` decides
 * nothing between them and a page on another box would otherwise spend this box's session cookie.
 *
 * A cross-site request is refused whatever its Origin claims; an Origin that is present must be one
 * we know; a write with no Origin at all is refused, because a browser always sends one on a POST.
 * A *read* with no Origin is the Download link — a plain navigation — and is allowed, which is what
 * `allowTopLevelNavigation` says.
 */
function originAllowed(req: IncomingMessage, origins: string[]): boolean {
  const verdict = checkOrigin(nodeRequestFacts(req), { allowed: origins, allowTopLevelNavigation: true });
  if (verdict.ok) return true;
  console.warn(`[files] ${denialMessage(verdict)}`);
  return false;
}

/** The dev fake box answers whoever asked, so a console on any loopback port can talk to it. */
function devCorsHeaders(req: IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  return { Vary: "Origin", ...(origin ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true" } : {}) };
}

const JSON_OPS = new Set(["/files/mkdir", "/files/rename", "/files/delete"]);

/**
 * Everything that changes the tree. Checked as one set before dispatch rather than five times
 * inside it, so a route added later is refused by default until it is taken off this list on
 * purpose — the opposite of forgetting a check on the sixth write.
 */
const WRITE_OPS = new Set(["/files/upload", "/files/write", "/files/mkdir", "/files/rename", "/files/delete"]);

export async function handleFiles(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  service: FilesService | null,
): Promise<void> {
  if (!service) {
    sendJson(res, 503, { error: "The file explorer is not ready yet.", code: "unavailable" });
    return;
  }
  const origins = service.origins;
  const cors = service.openToAnyone ? devCorsHeaders(req) : corsHeaders(req, origins);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      ...cors,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
    });
    res.end();
    return;
  }

  if (!service.openToAnyone && !originAllowed(req, origins)) {
    sendJson(res, 403, { error: "This request did not come from your console.", code: "bad_origin" }, cors);
    return;
  }
  const session = service.openToAnyone
    ? { canWrite: service.openToAnyoneCanWrite }
    : service.vmId
      ? await readSession(req.headers.cookie, service.vmId)
      : null;
  if (!session) {
    // The console turns this into the same "Approve this browser" path the live browser uses.
    sendJson(res, 401, { error: "This browser is not signed in to the agent.", code: "unpaired" }, cors);
    return;
  }

  try {
    await dispatch(req, res, url, service, cors, session);
  } catch (err) {
    // A download or image preview writes its headers and then streams. If the browser goes away
    // mid-stream the pipeline rejects, and answering that with an error body would be a second
    // writeHead — which throws out of this async handler and, with no listener above it, takes
    // the whole vm-agent down. There is nothing left to say to a client that has gone: hang up.
    if (res.headersSent || res.writableEnded) {
      res.destroy();
      return;
    }
    if (err instanceof FilesError) {
      sendJson(res, err.status, { error: err.message, code: err.code }, cors);
      return;
    }
    console.error("[files]", (err as Error).message);
    sendJson(res, 500, { error: "The file explorer could not read that.", code: "internal" }, cors);
  }
}

/** Stream a file to the response, treating a client that hung up as the non-event it is. */
async function streamFile(path: string, res: ServerResponse): Promise<void> {
  try {
    await pipeline(createReadStream(path), res);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ERR_STREAM_PREMATURE_CLOSE" || code === "ECONNRESET" || code === "EPIPE") return;
    throw err;
  }
}

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  service: FilesService,
  cors: Record<string, string>,
  session: SessionClaims,
): Promise<void> {
  const path = url.pathname;
  const q = url.searchParams.get("path");

  if (WRITE_OPS.has(path) && !session.canWrite) {
    sendJson(
      res,
      403,
      { error: "Your pass for this agent can read its files but not change them.", code: "read_only" },
      cors,
    );
    return;
  }

  // The files a template that was just previewed in the console would keep as they are, each with
  // the template's own text, so the explorer can show the two side by side. The template's text is
  // not a customer's file, and reading it changes nothing.
  if (path === "/files/template-review" && req.method === "GET") {
    sendJson(res, 200, service.templateReview() ?? { template: null, files: [] }, cors);
    return;
  }

  if (path === "/files/list" && req.method === "GET") {
    sendJson(res, 200, await service.list(q ?? ""), cors);
    return;
  }

  if (path === "/files/read" && req.method === "GET") {
    const file = await service.fileFor(q ?? "");
    const meta = { path: file.rel, name: basename(file.abs), mime: file.mime, size: file.size, mtime: file.mtime };
    if (isPreviewableImage(file.mime)) {
      if (file.size > service.limits.imagePreviewBytes) {
        sendJson(res, 200, { ...meta, kind: "binary", reason: "too_large" }, cors);
        return;
      }
      res.writeHead(200, {
        ...cors,
        "Content-Type": file.mime,
        "Content-Length": String(file.size),
        // The body is bytes, so the file's own date has to ride a header. Exposed explicitly:
        // Last-Modified is not CORS-safelisted, and the console reads it cross-origin.
        "Last-Modified": new Date(file.mtime).toUTCString(),
        "Access-Control-Expose-Headers": "Last-Modified",
        "Cache-Control": "no-store",
        // The bytes are a customer's file: never let a browser sniff one into a script.
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      await streamFile(file.abs, res);
      return;
    }
    if (!isTextual(file.mime)) {
      sendJson(res, 200, { ...meta, kind: "binary" }, cors);
      return;
    }
    const slice = await readHead(file.abs, Math.min(file.size, service.limits.textPreviewBytes));
    sendJson(res, 200, { ...meta, kind: "text", truncated: file.size > service.limits.textPreviewBytes, content: slice }, cors);
    return;
  }

  if (path === "/files/download" && req.method === "GET") {
    const file = await service.fileFor(q ?? "");
    const name = basename(file.abs);
    res.writeHead(200, {
      ...cors,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(file.size),
      "Content-Disposition": contentDisposition(name),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    await streamFile(file.abs, res);
    return;
  }

  if ((path === "/files/export" || path === "/files/export/plan") && req.method === "GET") {
    await exportWorkspace(res, path, service, cors);
    return;
  }

  if (path === "/files/upload" && req.method === "POST") {
    const overwrite = url.searchParams.get("overwrite") === "1";
    sendJson(res, 200, await service.upload(req, q ?? "", overwrite), cors);
    return;
  }

  if (path === "/files/write" && req.method === "POST") {
    // No `mtime` is the console saying "overwrite whatever is there"; `create=1` is New file.
    const expectMtime = url.searchParams.get("mtime");
    const create = url.searchParams.get("create") === "1";
    sendJson(res, 200, await service.write(req, q ?? "", { expectMtime, create }), cors);
    return;
  }

  if (JSON_OPS.has(path) && req.method === "POST") {
    const body = await readJsonBody(req, 8192);
    if (!body) throw new FilesError(400, "bad_body", "That request was not understood.");
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    if (path === "/files/mkdir") {
      sendJson(res, 200, await service.mkdir(str(body.path)), cors);
      return;
    }
    if (path === "/files/rename") {
      sendJson(res, 200, await service.rename(str(body.from), str(body.to)), cors);
      return;
    }
    sendJson(res, 200, await service.delete(str(body.path), body.recursive === true || body.recursive === 1), cors);
    return;
  }

  sendJson(res, 404, { error: "Not found", code: "not_found" }, cors);
}

/**
 * Download workspace. Reading, so everyone who can download a single file here can download this:
 * a member can already read every file it contains, one at a time. The plan comes first so the page
 * can say how big it is before anyone commits to it.
 */
async function exportWorkspace(res: ServerResponse, path: string, service: FilesService, cors: Record<string, string>): Promise<void> {
  const exporter = service.exporter;
  if (!exporter) throw new FilesError(503, "unavailable", "This agent cannot make a workspace download yet.");
  if (path === "/files/export/plan") {
    sendJson(res, 200, { ...(await exporter.plan()), busy: exporter.busy }, cors);
    return;
  }
  if (exporter.busy) throw new FilesError(409, "busy", "A workspace download is already running on this agent. Try again when it has finished.");
  res.writeHead(200, {
    ...cors,
    "Content-Type": "application/zip",
    "Content-Disposition": contentDisposition(`${exporter.baseName()}.zip`),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const started = Date.now();
  let bytes = 0;
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  count.pipe(res);
  res.once("close", () => {
    if (!res.writableFinished) count.destroy();
  });
  const result = await exporter.stream(count);
  if (result.completed) service.announce({ op: "export", path: `${exporter.baseName()}.zip`, size: bytes });
  else console.log(`[files] workspace download stopped by the browser after ${Math.round((Date.now() - started) / 1000)} s`);
}

/** First `max` bytes of a file as UTF-8. A multi-byte character cut in half becomes U+FFFD. */
async function readHead(path: string, max: number): Promise<string> {
  if (max <= 0) return "";
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(max);
    const { bytesRead } = await handle.read(buf, 0, max, 0);
    return buf.subarray(0, bytesRead).toString("utf-8");
  } finally {
    await handle.close();
  }
}
