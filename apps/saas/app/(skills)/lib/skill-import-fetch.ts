import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { privateHost } from "@controlclaw/templates/schema";

/**
 * The one way the console fetches a skill from the internet (docs/features/skills.md, "Importing").
 *
 * A person asks for an import, so this runs on a person's word. What keeps it from being a way to
 * make the server call anything:
 * - it never takes a URL from anyone. The callers build each address from parts they have checked
 *   (`skill-import.server.ts`), and this file refuses any address that is not `https`, port 443, on
 *   one of three hosts;
 * - a redirect is never followed: it is an error. That is what makes the list of hosts hold;
 * - the name is resolved once, here, every address it has must be a public one, and the connection
 *   goes to an address that was checked (no second lookup that could answer something else);
 * - no credential is ever sent, and none can be given;
 * - the body is counted as it arrives and cut at the caller's limit, whatever the answer's own
 *   length says, and the whole request has a time limit.
 */

export const IMPORT_HOSTS = ["clawhub.ai", "api.github.com", "codeload.github.com"] as const;
const CONNECT_MS = 10_000;
export const IMPORT_REQUEST_MS = 20_000;

export class ImportFetchError extends Error {
  constructor(
    message: string,
    /** `refused`: this file would not make the call. `status`: the host answered something else than 200. `limit`: too large or too slow. `network`: no answer. */
    public readonly kind: "refused" | "status" | "limit" | "network",
    public readonly status?: number,
    /** What the host said about its own limits, when it did. */
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export type Fetched = { status: number; headers: Record<string, string>; body: Buffer };
export type ImportRequest = { url: URL; headers: Record<string, string>; maxBytes: number; timeoutMs: number };
/** How a request is made. Tests give their own; the real one is `httpsTransport`. */
export type ImportTransport = (request: ImportRequest) => Promise<Fetched>;

/** The address, if it is one this file may call. Throws otherwise. */
export function importUrl(address: string): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new ImportFetchError("Not an address.", "refused");
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password || url.hash) throw new ImportFetchError("Only https, on the usual port, with no user in the address.", "refused");
  if (!(IMPORT_HOSTS as readonly string[]).includes(url.hostname)) throw new ImportFetchError(`${url.hostname} is not a host an import is fetched from.`, "refused");
  return url;
}

/**
 * Resolves a name and answers only public addresses. One private, loopback, link-local or metadata
 * address among them refuses the name: a name that answers both is not one to connect to.
 */
export function publicLookup(resolve: typeof dnsLookup = dnsLookup) {
  return (hostname: string, options: unknown, callback: (error: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void): void => {
    const wantsAll = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
    resolve(hostname, { all: true }, (error, addresses) => {
      if (error) return callback(error);
      const list = addresses as LookupAddress[];
      if (!list.length) return callback(Object.assign(new Error(`${hostname} has no address`), { code: "ENOTFOUND" }));
      const inside = list.find((entry) => privateHost(entry.address));
      if (inside) return callback(Object.assign(new Error(`${hostname} resolves to an address that is not public`), { code: "EPRIVATE" }));
      if (wantsAll) return callback(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  };
}

/** One GET over TLS, to the address `publicLookup` checked, with the certificate checked against the name. */
export const httpsTransport: ImportTransport = ({ url, headers, maxBytes, timeoutMs }) =>
  new Promise<Fetched>((resolve, reject) => {
    let settled = false;
    const done = (error: Error | null, value?: Fetched) => {
      if (settled) return;
      settled = true;
      clearTimeout(whole);
      if (error) reject(error);
      else resolve(value!);
    };
    const call = request(
      { host: url.hostname, servername: url.hostname, port: 443, method: "GET", path: `${url.pathname}${url.search}`, headers: { ...headers, host: url.hostname, "accept-encoding": "identity" }, lookup: publicLookup() as never, agent: false, timeout: CONNECT_MS },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const answered = Object.fromEntries(Object.entries(response.headers).flatMap(([key, value]) => (typeof value === "string" ? [[key.toLowerCase(), value]] : [])));
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            call.destroy();
            return done(new ImportFetchError("The answer is larger than an import may be.", "limit", response.statusCode, answered));
          }
          chunks.push(chunk);
        });
        response.on("end", () => done(null, { status: response.statusCode ?? 0, headers: answered, body: Buffer.concat(chunks) }));
        response.on("error", () => done(new ImportFetchError("The connection was cut.", "network")));
      },
    );
    const whole = setTimeout(() => {
      call.destroy();
      done(new ImportFetchError("The host took too long to answer.", "limit"));
    }, timeoutMs);
    call.on("timeout", () => {
      call.destroy();
      done(new ImportFetchError("The host took too long to answer.", "limit"));
    });
    call.on("error", (error: NodeJS.ErrnoException) => done(error instanceof ImportFetchError ? error : new ImportFetchError(error.code === "EPRIVATE" ? "The host’s name resolves to an address that isn’t public." : "The host couldn’t be reached.", error.code === "EPRIVATE" ? "refused" : "network")));
    call.end();
  });

/**
 * Fetches one address this file may call. Answers the body only for a 200. A redirect, whatever it
 * points at, is an error, and so is any other status.
 */
export async function importFetch(address: string, options: { maxBytes: number; accept: string; timeoutMs?: number }, transport: ImportTransport = httpsTransport): Promise<Fetched> {
  const url = importUrl(address);
  // No cookie, no authorization, nothing of ours or of the person's: a public read.
  const answer = await transport({ url, headers: { accept: options.accept, "user-agent": "ControlClaw-skill-import" }, maxBytes: options.maxBytes, timeoutMs: options.timeoutMs ?? IMPORT_REQUEST_MS });
  if (answer.body.length > options.maxBytes) throw new ImportFetchError("The answer is larger than an import may be.", "limit", answer.status, answer.headers);
  if (answer.status >= 300 && answer.status < 400) throw new ImportFetchError(`${url.hostname} answered with a redirect, which an import does not follow.`, "status", answer.status, answer.headers);
  if (answer.status !== 200) throw new ImportFetchError(`${url.hostname} answered ${answer.status}.`, "status", answer.status, answer.headers);
  return answer;
}
