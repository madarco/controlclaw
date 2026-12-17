import { GOOGLE_SERVICE_CATALOG, type GoogleChangeView, type GoogleServiceId, type GoogleView } from "./google.schema";

/**
 * Turning a failed Google connection into something a person can act on.
 *
 * When the firewall exchanges the code it asks each service one cheap question, and refuses the
 * connection with Google's own sentence when an API is switched off in the customer's project
 * (`rust/bins/mitm-agent/src/channels/google/mod.rs`, `probeServices`). That sentence is long, it names the
 * project by number, and the link that fixes it is in the middle of it. This file picks it apart:
 * which services were refused, which API each needs, and the console page that turns it on.
 *
 * Anything that does not look like that message is shown as it is. Client-safe: no server import.
 */

/** The only hosts an "Enable" link may point at. Anything else in the text stays text. */
export const GOOGLE_CONSOLE_HOSTS = ["console.developers.google.com", "console.cloud.google.com"] as const;

export type GoogleServiceRefusal = {
  service: GoogleServiceId;
  /** "Calendar", as the firewall named it. */
  serviceName: string;
  /** "Google Calendar API": what to look for in the console. Null when the text does not say. */
  api: string | null;
  /** The console page that enables it, when the text carries one on an allowed host. */
  enableUrl: string | null;
  /** Google's own sentence for this service, without the link. */
  reason: string;
};

export type GoogleConnectFailure =
  | { kind: "services"; refusals: GoogleServiceRefusal[] }
  /** Google's consent screen let the person untick a permission; the firewall refused the rest. */
  | { kind: "missing"; granted: string[]; missing: string[] }
  | { kind: "raw"; text: string };

/** The firewall's sentence for a partial grant (`rust/bins/mitm-agent/src/channels/google/mod.rs`). */
const MISSING = /^\s*Google granted only (.+?)\. Missing: (.+?)\. Connect again/;

const PREFIX = /^\s*This Google account cannot use everything you asked for\.\s*/;

/** The API names Google uses, keyed by the service host in the console URL. */
const API_BY_HOST: Record<string, string> = {
  "gmail.googleapis.com": "Gmail API",
  "calendar-json.googleapis.com": "Google Calendar API",
  "drive.googleapis.com": "Google Drive API",
  "people.googleapis.com": "People API",
  "sheets.googleapis.com": "Google Sheets API",
  "docs.googleapis.com": "Google Docs API",
};

/** `raw` as a URL, only if it is https on one of Google's console hosts. */
export function safeConsoleUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (!(GOOGLE_CONSOLE_HOSTS as readonly string[]).includes(url.hostname)) return null;
  return url.toString();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function refusalFrom(service: GoogleServiceId, serviceName: string, text: string): GoogleServiceRefusal {
  // The URL runs to the next space; a full stop or a bracket right after it belongs to the sentence.
  const found = /https?:\/\/\S+/.exec(text);
  const rawUrl = found ? found[0].replace(/[.,;:)\]]+$/, "") : null;
  const enableUrl = rawUrl ? safeConsoleUrl(rawUrl) : null;

  const named = /^(.+?) has not been used in project\b/.exec(text)?.[1]?.trim() ?? null;
  let fromUrl: string | null = null;
  if (enableUrl) {
    const host = /\/apis\/api\/([^/?#]+)/.exec(new URL(enableUrl).pathname)?.[1];
    fromUrl = host ? (API_BY_HOST[host] ?? null) : null;
  }
  const api = named ?? fromUrl;

  // The link is offered as a button, so the sentence loses it and the instruction that went with it.
  const reason = (rawUrl ? text.replace(/\s*Enable it by visiting\s+\S+(\s+then retry\.?)?/, "").replace(rawUrl, "") : text).replace(/\s+/g, " ").trim();
  return { service, serviceName, api, enableUrl, reason };
}

/**
 * The firewall's error for a failed connection, split per refused service. Falls back to the text
 * as it is when it is not the "cannot use everything you asked for" message, or names no service.
 */
export function parseGoogleConnectError(text: string | null | undefined): GoogleConnectFailure {
  const whole = (text ?? "").trim();
  const partial = MISSING.exec(whole);
  if (partial) {
    const list = (v: string) => v.split(", ").map((x) => x.trim()).filter(Boolean);
    return { kind: "missing", granted: list(partial[1]), missing: list(partial[2]) };
  }
  const head = PREFIX.exec(whole);
  if (!head) return { kind: "raw", text: whole };
  const rest = whole.slice(head[0].length);

  const byName = new Map(GOOGLE_SERVICE_CATALOG.map((s) => [s.name, s.id]));
  const pattern = new RegExp(`(?:^|\\s)(${GOOGLE_SERVICE_CATALOG.map((s) => escapeRegExp(s.name)).join("|")}): `, "g");
  const marks: Array<{ name: string; start: number; end: number }> = [];
  for (let m = pattern.exec(rest); m; m = pattern.exec(rest)) marks.push({ name: m[1], start: m.index, end: m.index + m[0].length });
  // Something before the first service name means the format is not the one this reads.
  if (marks.length === 0 || rest.slice(0, marks[0].start).trim() !== "") return { kind: "raw", text: whole };

  const refusals: GoogleServiceRefusal[] = [];
  marks.forEach((mark, i) => {
    const id = byName.get(mark.name)!;
    if (refusals.some((r) => r.service === id)) return;
    const segment = rest.slice(mark.end, i + 1 < marks.length ? marks[i + 1].start : rest.length).trim();
    refusals.push(refusalFrom(id, mark.name, segment));
  });
  return { kind: "services", refusals };
}

/** The callout's first line. `picked` is how many services the attempt asked for, when known. */
export function googleConnectFailureHeadline(failure: GoogleConnectFailure, picked: number | null): string {
  if (failure.kind === "raw") return "Your last attempt to connect didn’t work";
  if (failure.kind === "missing") return "Google didn’t grant everything you asked for";
  const n = failure.refusals.length;
  if (picked === 1 && n === 1) return "Google refused the service you picked";
  if (picked !== null && n === picked) return `Google refused all ${n} services you picked`;
  return `Google refused ${n} of the services you picked`;
}

/**
 * The connection attempt to show a failure for, or null.
 *
 * It is the newest connect or reconnect, if that one failed. A newer attempt (in flight, or settled
 * any other way) replaces it, and so does an account that was connected or changed after it.
 */
export function latestFailedConnect(view: GoogleView, tracking: GoogleChangeView | null = null): GoogleChangeView | null {
  const attempts = [tracking, view.openChange, ...view.recent].filter(
    (c): c is GoogleChangeView => !!c && (c.kind === "connect" || c.kind === "reconnect"),
  );
  if (attempts.length === 0) return null;
  const newest = attempts.reduce((a, b) => (Date.parse(b.createdAt) > Date.parse(a.createdAt) ? b : a));
  if (newest.status !== "failed") return null;
  const account = view.account;
  if (account?.state === "active" && Date.parse(account.updatedAt) >= Date.parse(newest.createdAt)) return null;
  return newest;
}
