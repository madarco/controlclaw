// The console's copy of a shape the firewall uses, moved here from the retired TS firewall
// agent. The firewall's own is rust/bins/mitm-agent/src/integrations/logins/schema.rs: change both together.
import { z } from "zod";

/**
 * Website logins (docs/plans/website-credentials.md). Shared by the firewall and the console: the
 * shapes of a login, of a change the console may propose, and of the metadata the console is shown.
 * Nothing in the metadata is secret: the password, the TOTP seed and the placeholders stay on the
 * firewall.
 */

/** Logins per organization. A password manager export runs to hundreds. */
export const LOGIN_LIMIT = 1000;

/** A site a login may be used on: an exact host or `*.example.com` (the apex is not included). */
export const loginSite = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(
    /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    "Use a host name such as github.com or *.example.com",
  );
export const loginSites = z.array(loginSite).min(1).max(20);
export const loginId = z.string().regex(/^lg_[A-Za-z0-9_-]{8,40}$/);
/** What people call it. Printable, one line. */
export const loginName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\x00-\x1f\x7f]+$/, "Use one line of text");
export const loginUsername = z
  .string()
  .max(256)
  .regex(/^[^\x00-\x1f\x7f]*$/, "Use one line of text");
export const loginPassword = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\x00-\x1f\x7f]+$/, "Use one line of text");
export const loginUrl = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine((u) => u.startsWith("https://") || u.startsWith("http://"), "Use an http(s) address");
/**
 * `swap` (the default): the agent types a placeholder and the proxy puts the password into the
 * request. `type`: for sites that scramble the password in the page before sending it, the
 * firewall has the agent box type the real password into the focused field. Weaker, and labelled
 * so: what is typed into a page can be read back by the agent (spike 0b).
 */
export const loginMode = z.enum(["swap", "type"]);
export const loginVmIds = z.array(z.string().min(1).max(100)).max(100);
/**
 * Where the password goes (docs/plans/login-swap-scope.md). `form` (the default): into the body
 * of the sign-in form's POST. `basic`: into an HTTP Basic `Authorization` header, for sites that
 * sign in that way. Chosen when the login is saved; the firewall never switches by itself.
 */
export const loginAuth = z.enum(["form", "basic"]);
/**
 * Why the firewall will not match this path (`plain_path` in rust/bins/cc-proxy/src/checks/logins/scope.rs), or null. A server may
 * read such a path as another one, so it matches no sign-in address there, and it is refused here
 * with the reason rather than saved and never matched.
 */
export function oddPathReason(path: string): string | null {
  if (path.includes("\\")) return "it has a backslash";
  if (path.includes(";")) return "it has a ;";
  if (path.includes("#")) return "it has a #";
  if (path.includes("//")) return "it has a doubled /";
  if (/%(2f|5c|2e|00|25|3b|23|3f)/i.test(path)) return "it has an encoded /, \\, ., ;, #, ? or %";
  if (path.split("/").some((seg) => seg === "." || seg === "..")) return "it has a . or .. part";
  return null;
}
const HOST = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/**
 * What is wrong with the query of a sign-in address, or null (`strict_pairs` in rust/bins/cc-proxy/src/checks/logins/scope.rs). The
 * firewall matches a query exactly, so it only takes one every server reads the same way: plain
 * `name=value` pairs, each name once.
 */
export function queryProblem(query: string): string | null {
  if (query === "") return "Leave out the ? when nothing follows it";
  if (/[^\x21-\x7e]|;/.test(query)) return "The part after ? has a space, a ; or a character that has to be percent-encoded";
  const seen = new Set<string>();
  for (const piece of query.split("&")) {
    const eq = piece.indexOf("=");
    if (eq < 0) return "Every part after ? has to be name=value";
    let name: string;
    try {
      name = decodeURIComponent(piece.slice(0, eq).replace(/\+/g, " "));
      decodeURIComponent(piece.slice(eq + 1).replace(/\+/g, " "));
    } catch {
      return "The part after ? is not valid percent-encoding";
    }
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) return `The firewall does not match a query name like "${name.slice(0, 20)}": use letters, digits, _ . and - only`;
    const fold = name.toLowerCase().replace(/\./g, "_");
    if (seen.has(fold)) return `The query names "${name}" twice`;
    seen.add(fold);
  }
  return null;
}
/** What is wrong with a sign-in page address, or null. The same rules as `sign_in_address` in rust/bins/cc-proxy/src/checks/logins/scope.rs. */
export function signInPageProblem(url: string | null | undefined): string | null {
  const example = "Use the https address of the page with the password field, such as https://github.com/login";
  if (!url) return example;
  if (/\s/.test(url)) return "The address has a space in it";
  if (!/^https:\/\//i.test(url)) return `${example}. A password is never put into a plain http page`;
  if (!/^https:\/\/[^/?#@\s\\]+(?:[/?]|$)/i.test(url)) return example;
  if (url.includes("#")) return "Leave out the part after #";
  // The path as written: `new URL` would tidy `/a/../b` and `\` away, and the firewall does not.
  const odd = oddPathReason(url.replace(/^https:\/\/[^/?]+/i, "").split("?")[0] || "/");
  if (odd) return `The firewall does not match this path: ${odd}`;
  if (url.includes("?")) {
    const query = queryProblem(url.slice(url.indexOf("?") + 1));
    if (query) return query;
  }
  try {
    const u = new URL(url);
    if (u.username || u.password) return "Leave out the user name and password";
    // `hostname` is the punycode form of an international name, which is what the proxy compares.
    return HOST.test(u.hostname) ? null : example;
  } catch {
    return example;
  }
}
export function signInPageOk(url: string | null | undefined): boolean {
  return signInPageProblem(url) === null;
}
/**
 * The page with the password field. The password is only put into the sign-in request of this
 * page, so a login without one is put in nowhere.
 */
export const signInPage = loginUrl.superRefine((u, ctx) => {
  const problem = signInPageProblem(u);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});
/**
 * An extra address the sign-in may post to, for a site whose sign-in request goes somewhere the
 * firewall cannot work out from the sign-in page. `/path` is on the sign-in page's own host;
 * `host/path` names another of the login's sites. It is that exact path (a `?query` has to be on
 * the request too, and nothing else). Only a path written with `/*` at its end covers everything
 * under it. `/` and `/*`, the top of a site and all of it, are not accepted.
 */
export function signInPathProblem(p: string): string | null {
  const m = /^((?:[^\s/?#]+\.)+[^\s/?#.]+)?(\/[^\s#]*)$/.exec(p);
  if (!m) return "Use a path such as /session, or a site and a path such as api.example.com/auth/login";
  if (m[1]) {
    try {
      if (!HOST.test(new URL(`https://${m[1]}`).hostname)) throw new Error();
    } catch {
      return "The site before the path is not a host name";
    }
  }
  let path = m[2].split("?")[0];
  if (m[2].includes("?")) {
    const query = queryProblem(m[2].slice(m[2].indexOf("?") + 1));
    if (query) return query;
  }
  if (path.endsWith("/*")) {
    if (m[2].includes("?")) return "An address ending in /* cannot have a ?query";
    path = path.slice(0, -1);
    if (path === "/") return "/* is the whole site. Name the folder the sign-in is in, such as /auth/*";
  }
  if (path === "/") return "The top page of a site is not a sign-in address";
  if (path.includes("*")) return "A * is only allowed as /* at the very end";
  const odd = oddPathReason(path);
  return odd ? `The firewall does not match this path: ${odd}` : null;
}
export const signInPath = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .regex(/^[^\x00-\x1f\x7f]+$/, "Use one line of text")
  .superRefine((p, ctx) => {
    const problem = signInPathProblem(p);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });
export const signInPaths = z.array(signInPath).max(10);
/** A sign-in target the firewall read off the login's sign-in page: where its password form posts to. */
export const learnedTarget = z.object({
  url: z.string().max(2048),
  seenAt: z.string(),
  approved: z.boolean().default(false),
  /** Allowed by the owner, but not on the sign-in page for 30 days: the firewall stopped using it. */
  expired: z.boolean().default(false),
  /** The name of the password field of the form that posts here: the only field that gets the password. */
  field: z.string().max(200).nullable().default(null),
});
export const LEARNED_TARGETS_MAX = 5;
export const LEARNED_TARGET_TTL_MS = 30 * 86_400_000;
/** An expired target the owner had allowed is still shown this long, so the page can say why a sign-in is blocked again. */
export const LEARNED_TARGET_KEEP_MS = 120 * 86_400_000;

/** The parts of a login the console may see and change. */
/**
 * `password`: a username and password the firewall puts in. `session`: a person signed the agent in
 * themselves in its browser (SSO, a passkey, a CAPTCHA); nothing is stored but the record, and
 * deleting it signs the agent out of those sites.
 */
export const loginKind = z.enum(["password", "session"]);
export const loginMetadata = z.object({
  id: loginId,
  kind: loginKind.default("password"),
  name: loginName,
  sites: loginSites,
  loginUrl: loginUrl.nullable(),
  username: loginUsername,
  mode: loginMode,
  auth: loginAuth.default("form"),
  signInPaths: signInPaths.default([]),
  learnedTargets: z.array(learnedTarget).default([]),
  /** The firewall puts this login's password in nowhere until it has a sign-in page it can read. */
  needsSignInPage: z.boolean().default(false),
  vmIds: loginVmIds,
  totp: z.boolean(),
  createdBy: z.string().max(200).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().nullable(),
  /** `vault`: kept on the firewall as typed or imported. `1password`: read from a 1Password vault. */
  source: z.enum(["vault", "1password"]).default("vault"),
});
export type LoginMetadata = z.infer<typeof loginMetadata>;
/** A connected 1Password service account, as the console may see it: never the token. */
export const onePasswordStatus = z.object({
  vaults: z.array(z.object({ id: z.string(), name: z.string() })),
  vmIds: loginVmIds,
  addedBy: z.string().nullable(),
  addedAt: z.string(),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  items: z.number().int(),
});
export type OnePasswordStatus = z.infer<typeof onePasswordStatus>;
export const loginSnapshot = z.object({ logins: z.array(loginMetadata), onePassword: onePasswordStatus.nullable().default(null) });
export type LoginSnapshot = z.infer<typeof loginSnapshot>;

/**
 * What the console may ask the firewall to change. It cannot create a login or set a password:
 * those are typed into the firewall's own page. `update` widening the sites or the agents needs a
 * code; narrowing and `delete` do not.
 */
export const loginChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("update"), id: loginId, name: loginName, sites: loginSites, vmIds: loginVmIds, mode: loginMode.optional() }),
  z.object({ action: z.literal("delete"), id: loginId }),
]);
export type LoginChange = z.infer<typeof loginChange>;

/** What the firewall page posts to create a login or replace one. */
export const loginEntry = z.object({
  name: loginName,
  sites: loginSites,
  loginUrl: signInPage.nullable().optional(),
  username: loginUsername,
  password: loginPassword,
  vmIds: loginVmIds.min(1),
  mode: loginMode.default("swap"),
  auth: loginAuth.default("form"),
  signInPaths: signInPaths.default([]),
  /** A two-step key (base32) or `otpauth://` link. Empty keeps the one already stored. */
  totp: z.string().trim().max(1024).optional(),
  /** Replace only: drop the stored two-step key. */
  removeTotp: z.boolean().optional(),
  /** The chat request this answers, if any (`login_request`). */
  requestId: z.string().regex(/^lr_[A-Za-z0-9_-]{8,40}$/).optional(),
});

/** What the firewall page posts to change where a login's password may go, without retyping it. */
export const loginScopeEdit = z.object({
  id: loginId,
  /** The sign-in page. On a login read from 1Password it is kept over what 1Password says. */
  loginUrl: signInPage.nullable().optional(),
  auth: loginAuth.optional(),
  signInPaths,
  /** Learned targets the owner allows. Until then the password is not put in there. */
  approve: z.array(z.string().max(2048)).max(LEARNED_TARGETS_MAX).default([]),
  /** Learned targets to remove. They are not learned again. */
  forget: z.array(z.string().max(2048)).max(LEARNED_TARGETS_MAX).default([]),
});

/** What an agent asks for with `login_request`. */
export const loginRequestKind = z.enum(["password", "session"]);
export const loginRequestInput = z.object({
  site: z
    .string()
    .trim()
    .max(2048)
    .transform((v) => v.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0].toLowerCase())
    .pipe(loginSite),
  kind: loginRequestKind.default("password"),
  reason: z.string().trim().max(200).regex(/^[^\x00-\x1f\x7f]*$/).default(""),
  /** Where to sign in, when the agent knows. Prefills the page; the wake names it. */
  url: loginUrl.optional().catch(undefined),
  /**
   * What the agent will do once signed in, in one line. The agent is woken in a session of its own
   * when the request is answered, so this is what it is reminded of.
   */
  task: z.string().trim().max(300).regex(/^[^\x00-\x1f\x7f]*$/).optional().catch(undefined),
});
export type LoginEntry = z.infer<typeof loginEntry>;

/** Whether `next` is `previous` or under it. Kept here, not imported: the console bundles this file on its own. */
function hostWithin(next: string, previous: string): boolean {
  return next === previous || (previous.startsWith("*.") && next.endsWith(previous.slice(1)) && next !== previous.slice(2));
}

/** True when `next` reaches a site or an agent `previous` did not. */
export function loginWidens(previous: { sites: string[]; vmIds: string[]; mode?: string }, next: { sites: string[]; vmIds: string[]; mode?: string }): boolean {
  return (
    (next.mode === "type" && previous.mode !== "type") ||
    next.vmIds.some((id) => !previous.vmIds.includes(id)) ||
    next.sites.some((s) => !previous.sites.some((old) => hostWithin(s, old)))
  );
}

/** Whether `host` is one of `sites` (exact, or under a `*.` entry). */
export function siteMatches(sites: readonly string[], host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return sites.some((s) => (s.startsWith("*.") ? h.endsWith(s.slice(1)) && h !== s.slice(2) : h === s));
}

/** One row of a CSV import (1Password, Bitwarden, Chrome or a plain export), after the page read it. */
export const loginImportRow = z.object({
  name: loginName,
  sites: loginSites,
  loginUrl: loginUrl.nullable().optional(),
  username: loginUsername,
  password: loginPassword,
  totp: z.string().trim().max(1024).optional(),
});
/** One request carries up to 200 rows; the page sends a longer file in several. Rows are checked one by one. */
export const loginImport = z.object({ rows: z.array(z.unknown()).min(1).max(200), vmIds: loginVmIds.min(1) });

/** What the firewall page posts to connect 1Password. */
export const onePasswordConnect = z.object({
  token: z.string().trim().min(20).max(4096).regex(/^ops_[A-Za-z0-9+/=_-]+$/, "Paste a service account token: it starts with ops_."),
  vaultIds: z.array(z.string().regex(/^[a-z0-9]{10,40}$/)).min(1).max(20),
  vmIds: loginVmIds.min(1),
});
