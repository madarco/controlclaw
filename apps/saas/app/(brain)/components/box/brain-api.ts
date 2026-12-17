/**
 * What the brain's pages read and change, as the brain serves it under `/__cc/brain/api/*`
 * (rust/bins/vm-agent/src/gbrain/pages). Same origin, the brain's own session cookie. Nothing here
 * goes through ControlClaw's servers.
 */

export interface PageRow {
  slug: string;
  title: string | null;
  type: string | null;
  updatedAt: string | null;
  snippet?: string | null;
}

export interface PageDoc {
  slug: string;
  title: string | null;
  type: string | null;
  content: string;
  revision: string | null;
  updatedAt: string | null;
  tooLarge: boolean;
}

export interface Fact {
  fact: string | null;
  entity: string | null;
  kind: string | null;
  at: string | null;
}

export interface Lately {
  since: string;
  days: number;
  pages: PageRow[];
  facts: Fact[];
  /** More than 500 pages changed (or 2,000 rows were read): the newest ones are here. */
  truncated: boolean;
  /** GBrain gives at most 100 facts for one read: there may be more. Absent on an older brain. */
  factsTruncated?: boolean;
}

export interface TimelineEntry {
  date: string | null;
  summary: string | null;
  detail: string | null;
  source: string | null;
}

/** One page's side panel (`/related`): who links to it, when it changed, its dated entries. */
export interface Related {
  /** Newest first, at most 30. */
  backlinks: { slug: string; title: string | null; type: string | null }[];
  /** How many pages link to it in all, when GBrain says. */
  backlinksTotal: number | null;
  /** When each saved version was replaced, newest first, at most 100: one per change. */
  changes: string[];
  /** 100 versions were read: older changes are not counted. */
  changesMore: boolean;
  timeline: TimelineEntry[];
}

export interface AnswerSource {
  slug: string;
  /** Null when the page could not be read (or past the first 8 sources). */
  title: string | null;
  type: string | null;
  /** The page's opening words, at most about 220 characters. */
  excerpt: string | null;
}

export interface Person {
  slug: string;
  title: string | null;
  type: string | null;
  summary: string | null;
  lastTouched: string | null;
  referencedBy: { slug: string; title: string | null; type: string | null; date: string | null }[];
  timeline: TimelineEntry[];
  facts: Fact[];
}

export interface Answer {
  answer: string;
  /** In the order GBrain cites them, each once. An older brain sends the slug only. */
  sources: (Pick<AnswerSource, "slug"> & Partial<AnswerSource>)[];
  status: string | null;
  model: string | null;
  costUsd: number | null;
}

export interface ImportStatus {
  state: "idle" | "running" | "done" | "failed";
  maxBytes: number;
  startedAt: number | null;
  finishedAt: number | null;
  result: { imported: number | null; skipped: number | null; errors: number | null } | null;
  error: string | null;
  progress?: { step: "reading" | "importing"; done?: number; total?: number | null; skippedFiles?: number | null };
}

/** A refusal from the brain, with the code the page branches on. */
export class BrainError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
  }
}

const BASE = "/__cc/brain/api";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { credentials: "same-origin", cache: "no-store", ...init });
  } catch {
    throw new BrainError("The brain did not answer. Check your connection and try again.", 0, "network");
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) throw new BrainError(body.error ?? `The brain answered ${res.status}.`, res.status, body.code ?? null);
  return body as T;
}

const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const brainApi = {
  kinds: () => call<{ total: number | null; kinds: { kind: string; count: number }[] }>("/kinds"),
  pages: (o: { type?: string | null; q?: string; offset?: number }) => {
    const p = new URLSearchParams();
    if (o.type) p.set("type", o.type);
    if (o.q) p.set("q", o.q);
    if (o.offset) p.set("offset", String(o.offset));
    return call<{ pages: PageRow[]; next: number | null }>(`/pages?${p}`);
  },
  page: (slug: string) => call<PageDoc>(`/page?slug=${encodeURIComponent(slug)}`),
  save: (slug: string, content: string, revision: string | null) =>
    call<{ slug: string; revision: string | null }>("/page", post({ slug, content, revision })),
  lately: (days: number) => call<Lately>(`/lately?days=${days}`),
  person: (slug: string) => call<Person>(`/person?slug=${encodeURIComponent(slug)}`),
  related: (slug: string) => call<Related>(`/related?slug=${encodeURIComponent(slug)}`),
  askState: () => call<{ ready: boolean; code?: string; reason?: string }>("/ask"),
  ask: (question: string) => call<Answer>("/ask", post({ question })),
  importStatus: () => call<ImportStatus>("/import"),
  /** A one-time download link for the whole brain; the brain refuses here, with a reason, when it cannot. */
  startExport: () => call<{ url: string }>("/export", post({})),
  /** The zip, with upload progress (fetch has none). */
  importZip: (file: File, onProgress: (sent: number, total: number) => void) =>
    new Promise<ImportStatus>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${BASE}/import`);
      xhr.setRequestHeader("Content-Type", "application/zip");
      xhr.upload.onprogress = (e) => onProgress(e.loaded, e.total || file.size);
      xhr.onerror = () => reject(new BrainError("The upload did not finish. Check your connection and try again.", 0, "network"));
      xhr.onload = () => {
        let body: { error?: string; code?: string } & Partial<ImportStatus> = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          /* not JSON: the status says it */
        }
        if (xhr.status >= 200 && xhr.status < 300) resolve(body as ImportStatus);
        else reject(new BrainError(body.error ?? `The brain answered ${xhr.status}.`, xhr.status, body.code ?? null));
      };
      xhr.send(file);
    }),
};

export type BrainApi = typeof brainApi;
