/**
 * The file explorer's client side. Everything here runs in the browser and talks to the box
 * directly: `https://<handle>.vm.controlclaw.com/__cc/agent/files/...`, with the paired-browser
 * cookie. The control plane supplies the hostname and nothing else — no file byte ever passes
 * through it. The box's half is `rust/bins/vm-agent/src/boxside/files.rs`.
 *
 * The explorer takes a `FileSource` rather than calling `fetch` itself, so the demo page can hand
 * it a fixture tree and the Playwright spec can point it at the dev fake box.
 */

export interface FileEntry {
  name: string;
  kind: "dir" | "file" | "other";
  size: number;
  mtime: string;
  mode: string;
  symlink?: boolean;
  /** A symlink out of the workspace. Shown, never opened. */
  blocked?: boolean;
}

export interface ListResult {
  path: string;
  entries: FileEntry[];
  truncated: boolean;
}

interface PreviewBase {
  path: string;
  name: string;
  mime: string;
  size: number;
  mtime: string;
}

export type Preview =
  | (PreviewBase & { kind: "text"; content: string; truncated: boolean })
  | (PreviewBase & { kind: "image"; url: string })
  | (PreviewBase & { kind: "binary"; reason?: "too_large" });

export interface WriteOptions {
  expectMtime?: string | null;
  create?: boolean;
}

export interface WriteResult {
  path: string;
  size: number;
  mtime: string;
}

export interface FileSource {
  list(path: string): Promise<ListResult>;
  preview(path: string): Promise<Preview>;
  /** A plain URL the browser navigates to, so the bytes never pass through React. */
  downloadUrl(path: string): string;
  upload(path: string, file: File, overwrite: boolean): Promise<{ path: string; size: number }>;
  /**
   * Save a text file the console edited. `expectMtime` is the date the editor loaded, and the box
   * refuses with `changed` if the file has moved on since; null means overwrite whatever is there.
   * `create` is New file: it must not exist at all.
   */
  write(path: string, content: string, opts?: WriteOptions): Promise<WriteResult>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string, recursive: boolean): Promise<void>;
}

/**
 * The box answered 401: this browser holds no session for it. The console turns this into the
 * same "Open the agent to approve this browser" path the live browser uses, rather than an error
 * — it is the ordinary state of a browser that has never opened this agent, or has not in 12 hours.
 */
export class UnpairedError extends Error {
  constructor() {
    super("This browser isn’t signed in to the agent yet.");
    this.name = "UnpairedError";
  }
}

export class FilesRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FilesRequestError";
  }
}

/** The box is unreachable: paused, still provisioning, or its certificate is not issued yet. */
export class FilesUnreachableError extends Error {
  constructor() {
    super("Couldn’t reach the agent’s box. Check that the agent is running, then try again.");
    this.name = "FilesUnreachableError";
  }
}

export const ROOT = "";

export function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

export function parentPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? ROOT : path.slice(0, i);
}

export function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

/** Every ancestor of `path`, root first, as `{ path, name }` — what the breadcrumbs render. */
export function breadcrumbs(path: string): { path: string; name: string }[] {
  // "Home", because the root is the agent's home directory and the tree opens on the OpenClaw
  // workspace inside it; calling the root "Workspace" too would name two folders the same.
  const crumbs = [{ path: ROOT, name: "Home" }];
  let acc = "";
  for (const part of path.split("/").filter(Boolean)) {
    acc = acc ? `${acc}/${part}` : part;
    crumbs.push({ path: acc, name: part });
  }
  return crumbs;
}

export function formatBytes(n: number): string {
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

export function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Shiki's language id for a file name, or null when it is not code we can colour. */
export function languageFor(name: string): string | null {
  const lower = name.toLowerCase();
  const ext = lower.slice(lower.lastIndexOf(".") + 1);
  const byExt: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "jsx",
    mjs: "javascript",
    cjs: "javascript",
    json: "json",
    jsonl: "json",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    py: "python",
    rb: "ruby",
    go: "go",
    rs: "rust",
    java: "java",
    c: "c",
    h: "c",
    cpp: "cpp",
    css: "css",
    html: "html",
    htm: "html",
    xml: "xml",
    svg: "xml",
    sql: "sql",
    php: "php",
    md: "markdown",
    markdown: "markdown",
    ini: "ini",
    conf: "ini",
    env: "dotenv",
    dockerfile: "docker",
  };
  if (byExt[ext]) return byExt[ext];
  if (lower === "dockerfile") return "docker";
  if (lower.startsWith(".env")) return "dotenv";
  return null;
}

export function isMarkdown(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

/**
 * The editor holds the whole file in the browser, so it can only offer to save what the box was
 * willing to send: the text preview's own 1 MB cap. Above it the preview is truncated and saving
 * would write back the first megabyte and quietly drop the rest.
 */
export const TEXT_EDIT_MAX_BYTES = 1024 * 1024;

/** Whether the Edit button belongs on this preview. Owners and admins only; text only. */
export function isEditable(preview: Preview | null, canWrite: boolean): preview is Preview & { kind: "text" } {
  return (
    canWrite && preview?.kind === "text" && !preview.truncated && preview.size <= TEXT_EDIT_MAX_BYTES
  );
}

/** `https://<handle>.vm.controlclaw.com/__cc/agent/files` — where a real box answers. `origin` is `agentPagesOrigin`'s. */
export function boxFilesBase(origin: string): string {
  return `${origin}/__cc/agent/files`;
}

async function failure(res: Response): Promise<never> {
  if (res.status === 401) throw new UnpairedError();
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  throw new FilesRequestError(res.status, body.code ?? "error", body.error ?? `The agent answered ${res.status}.`);
}

/** Everything a fetch can fail with before the box has answered at all reads as "unreachable". */
async function send(input: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, { credentials: "include", ...init });
  } catch {
    throw new FilesUnreachableError();
  }
}

/** The real source: HTTP against the box, with the browser's own cookie. */
export function httpFileSource(base: string): FileSource {
  const url = (op: string, params: Record<string, string> = {}) => {
    const q = new URLSearchParams(params).toString();
    return `${base}/${op}${q ? `?${q}` : ""}`;
  };
  const postJson = async (op: string, body: unknown) => {
    const res = await send(url(op), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) await failure(res);
  };

  return {
    async list(path) {
      const res = await send(url("list", { path }));
      if (!res.ok) await failure(res);
      return (await res.json()) as ListResult;
    },
    async preview(path) {
      const res = await send(url("read", { path }));
      if (!res.ok) await failure(res);
      const type = res.headers.get("content-type") ?? "";
      if (type.startsWith("image/")) {
        // The body is bytes, so the file's date comes back on `Last-Modified` (the box exposes it
        // through CORS). Falling back to now would put a confident wrong date next to the image.
        const modified = Date.parse(res.headers.get("last-modified") ?? "");
        // The bytes are already here; a blob URL keeps the <img> from asking for them again.
        return {
          kind: "image",
          path,
          name: baseName(path),
          mime: type,
          size: Number(res.headers.get("content-length") ?? 0),
          mtime: Number.isNaN(modified) ? "" : new Date(modified).toISOString(),
          url: URL.createObjectURL(await res.blob()),
        };
      }
      return (await res.json()) as Preview;
    },
    downloadUrl(path) {
      return url("download", { path });
    },
    async upload(path, file, overwrite) {
      const res = await send(url("upload", { path, ...(overwrite ? { overwrite: "1" } : {}) }), {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      if (!res.ok) await failure(res);
      return (await res.json()) as { path: string; size: number };
    },
    async write(path, content, opts = {}) {
      const params: Record<string, string> = { path };
      if (opts.create) params.create = "1";
      else if (opts.expectMtime) params.mtime = opts.expectMtime;
      const res = await send(url("write", params), {
        method: "POST",
        // The bytes, not a JSON envelope, so a file is never doubled in memory as an escaped
        // string — the same shape the upload route takes.
        headers: { "Content-Type": "application/octet-stream" },
        body: new Blob([content]),
      });
      if (!res.ok) await failure(res);
      return (await res.json()) as WriteResult;
    },
    mkdir: (path) => postJson("mkdir", { path }),
    rename: (from, to) => postJson("rename", { from, to }),
    remove: (path, recursive) => postJson("delete", { path, recursive }),
  };
}

/** What a file is, for its icon in the tree and the preview's header. Read from the name only. */
export type FileType = "markdown" | "config" | "code" | "image" | "archive" | "text" | "other";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic"]);
const ARCHIVE_EXT = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst"]);
const CONFIG_EXT = new Set(["json", "jsonl", "yaml", "yml", "toml", "ini", "conf", "env", "lock"]);
const TEXT_EXT = new Set(["txt", "log", "csv", "tsv", "rtf"]);

export function fileType(name: string): FileType {
  const lower = name.toLowerCase();
  if (isMarkdown(lower)) return "markdown";
  const dot = lower.lastIndexOf(".");
  const ext = dot < 0 ? "" : lower.slice(dot + 1);
  if (IMAGE_EXT.has(ext)) return "image";
  if (ARCHIVE_EXT.has(ext)) return "archive";
  if (CONFIG_EXT.has(ext) || lower.startsWith(".env")) return "config";
  if (TEXT_EXT.has(ext)) return "text";
  if (languageFor(lower)) return "code";
  // Dotfiles with no extension of their own (.bashrc, .gitignore) are settings, read as text.
  if (dot === 0) return "config";
  return "other";
}
