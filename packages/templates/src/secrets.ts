import { isObject } from "./util";

/**
 * What counts as a secret in a template. A template holds none: a step names what it needs in
 * `needs`, and a value may refer to one (`${HUBSPOT_TOKEN}`) but never be one.
 *
 * Two nets, both also used to mask what a step prints (`redact.ts`): a key whose name says its
 * value is a credential, and text that has the shape of a well-known token.
 */

/**
 * Words that say a name is about a credential, wherever they are in it: `apiKey`, `HUBSPOT_TOKEN`,
 * `AWS_SECRET_ACCESS_KEY`, `db.password`, a bare `key`. The name alone decides nothing: a value is
 * refused only when it also looks like a secret (`looksSecret`), or has a known token's shape.
 */
const SECRET_WORDS = new Set(["key", "keys", "apikey", "apikeys", "secret", "secrets", "token", "tokens", "password", "passwords", "passwd", "passphrase", "pass", "pwd", "pat", "credential", "credentials", "authorization", "bearer"]);
/** A name that ends in one of these says where a secret is or what it is called, and holds none: `TOKEN_FILE`, `secretName`, `keyId`. */
const ABOUT_A_SECRET = new Set(["file", "path", "dir", "url", "uri", "name", "names", "id", "ids", "count", "limit", "length", "len", "type", "format", "header", "prefix", "suffix", "endpoint", "ttl", "expiry", "expires", "env", "var", "hint", "label", "title", "field", "budget"]);
/** Keys of data, not of locks: `primaryKey`, `sort_key`, `cacheKey`, `idempotencyKey`, `publicKey`. */
const DATA_KEY = new Set(["primary", "sort", "foreign", "partition", "cache", "idempotency", "hash", "public", "unique", "index", "row", "map", "object", "group", "routing", "dedupe", "range", "shard", "lookup", "natural", "surrogate", "candidate", "composite", "storage", "bucket", "s3", "item", "record", "config", "option", "setting", "property", "json", "dict", "translation", "i18n", "sorting", "order", "column", "field"]);

/** Keys that end in "tokens" and count them: `maxTokens`, `contextTokens`, `reserve_tokens`. */
const TOKEN_COUNT = /^(max|min|total|num|input|output|context|reserve|thinking|budget)[A-Za-z_-]*tokens?$|tokens?[_-]?(count|limit|budget)$/i;

/** `apiKey`, `API_KEY` and `gateway.auth.token` as their words, in lower case. */
const wordsOf = (key: string): string[] => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());

export function namesSecret(key: string): boolean {
  if (TOKEN_COUNT.test(key)) return false;
  const words = wordsOf(key);
  const last = words.at(-1);
  if (!last || ABOUT_A_SECRET.has(last)) return false;
  // One word run together: PGPASSWORD, MYSQL_PWD's `pwd` is a word, `dbpassword` is not.
  if (words.some((word) => /passw(or)?d/.test(word))) return true;
  return words.some((word, at) => SECRET_WORDS.has(word) && !((word === "key" || word === "keys") && at > 0 && DATA_KEY.has(words[at - 1] as string)));
}

/**
 * A reference to a secret kept elsewhere, not the secret: `${NAME}`, a shell's `$NAME` or `$(…)`,
 * or `secret:NAME` with a secret's name (capitals, digits and underscores), which is how a template
 * names one. Anything else after `secret:` is a value, not a name.
 */
const REFERENCE = /^(\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|secret:[A-Z][A-Z0-9_]{1,63})$/;
const COMMAND = /^(\$\(|`)/;

/** Words a setting takes that are not secrets, whatever its name: `token: true`, `credentials: include`, `authorization: required`. */
const PLAIN_VALUE = /^(true|false|yes|no|on|off|null|none|nil|undefined|required|optional|include|omit|same-origin|enabled|disabled|auto|default|always|never)$/i;

const entropy = (text: string): number => {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
};

/**
 * Whether a value under a name that is about a credential is one. Not a reference, not a number, a
 * boolean or a setting's word, not a NAME in capitals, not a path, and long enough to be a secret
 * with letters and digits together, or long and random-looking. A short word (`value`, `changeme`)
 * is not caught by this; a real token usually is, and the known shapes are caught wherever they are.
 */
export function looksSecret(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (!text || REFERENCE.test(text) || COMMAND.test(text) || PLAIN_VALUE.test(text)) return false;
  if (/^[0-9.,_-]+$/.test(text) || /^[A-Z][A-Z0-9_]*$/.test(text) || /^(\.{0,2}|~)\//.test(text) || /^<.*>$/.test(text)) return false;
  if (text.length < 12) return false;
  if (/[A-Za-z]/.test(text) && /[0-9]/.test(text)) return true;
  return text.length >= 20 && !/\s/.test(text) && entropy(text) >= 3.8;
}

/** Shapes that are a token with high confidence, each with a name for the message. */
export const TOKEN_SHAPES: ReadonlyArray<[name: string, shape: RegExp]> = [
  ["a private key", /-----BEGIN [A-Z ]*(PRIVATE KEY|KEY BLOCK|CERTIFICATE REQUEST)-----/],
  ["an API key (sk-…)", /\bsk-[A-Za-z0-9_-]{16,}/],
  ["a Stripe key", /\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}/],
  ["an AWS access key", /\b(AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{30,}/],
  ["a signed token (JWT)", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  // `postgres://user:pass@host`. Not `https://${USER}:${PASS}@host`, which names where they come from.
  // `postgres://user:pass@host`, `redis://:pass@host`. Not `https://${USER}:${PASS}@host`, which names where they come from.
  ["an address with a password in it", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@$]*:[^\s/@$]+@/i],
  // `curl -u a:b`, `curl -sSu a:b`, `curl --user a:b`.
  ["a user name and password on a command line", /\bcurl\b[^\n]*\s(-[A-Za-z]*u|--user)[\s=]*["']?[^\s"'$:-][^\s"'$:]*:[^\s"'$]+/],
  ["a password on a command line", /\bsshpass\s+-p\s*["']?(?![$"'\s])[^\s"']+/],
  // `--password=…`, `--token …`. Not `--token "$CRM_TOKEN"`, and not `--token-file`.
  ["a secret given to a command", /(?<![A-Za-z0-9])--(password|passwd|token|secret|api[-_]?key|access[-_]?token)(=|\s+)["']?(?![$"'\s<{-])[^\s"']{4,}/i],
  ["a password in an environment variable", /\b(PGPASSWORD|MYSQL_PWD|GH_PAT|[A-Z][A-Z0-9_]*_(PAT|PWD|PASSWORD))=["']?(?![$"'\s<])[^\s"']+/],
  ["a GitHub token", /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["a Slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["an access token (pat-…)", /\bpat-[A-Za-z0-9_-]{16,}/],
  ["a bearer token", /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/],
];

/**
 * A part of an address or of a command line that looks like a key and not like a word: long, and
 * letters and digits mixed or as random as a key is. `modelcontextprotocol`, `streamable-http` and
 * `server-memory@2025.1` are words; a 32-character token is not. A net for what a person pasted into
 * a template, next to the known shapes.
 */
export function randomLooking(part: string): boolean {
  const text = part.replace(/[-_.~]/g, "");
  if (text.length < 20 || !/^[A-Za-z0-9+/=%]+$/.test(text)) return false;
  if (/[A-Za-z]/.test(text) && /[0-9]/.test(text) && (text.match(/[0-9]/g)?.length ?? 0) >= 3) return true;
  return entropy(text) >= 4;
}

export function isReference(value: unknown): boolean {
  return typeof value === "string" && REFERENCE.test(value);
}

/** The name of the token shape found in `text`, if any. */
export function tokenShapeIn(text: string): string | null {
  for (const [name, shape] of TOKEN_SHAPES) if (shape.test(text)) return name;
  return null;
}

/**
 * `KEY=value`, `key: value` or `"key":"value"` in a line of text. Every such pair is matched; the
 * caller asks `namesSecret(key)` whether the key names a credential.
 * The key is matched as one, from its first character, so `failed: HUBSPOT_TOKEN=abc` is found at
 * `HUBSPOT_TOKEN` and not swallowed as the value of `failed`. Groups: quote, key, separator, quote, value.
 */
export const SECRET_ASSIGNMENT = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\1(\s*[=:]\s*)(["']?)([^\s"',;&]+)\4/g;

type Assignment = { index: number; whole: string; quote: string; key: string; sep: string; valueQuote: string; value: string };

/**
 * Every `key = value` pair in a line whose key names a credential. A pair whose key does not is
 * looked into again from just after its key, so `failed: HUBSPOT_TOKEN=abc` is found at
 * `HUBSPOT_TOKEN` and not swallowed as the value of `failed`.
 */
/** Words that are also ordinary words of a sentence a script prints ("did not pass: not there"). */
const ALSO_PLAIN_WORDS = new Set(["pass", "pat"]);
/** For masking what a step prints: under such a name only a value that looks like a secret is one. */
export function onlyLooselyNamed(key: string): boolean {
  const words = wordsOf(key);
  return !words.some((word, at) => (SECRET_WORDS.has(word) && !ALSO_PLAIN_WORDS.has(word) && !((word === "key" || word === "keys") && at > 0 && DATA_KEY.has(words[at - 1] as string))) || /passw(or)?d/.test(word));
}

export function* secretAssignments(text: string): Generator<Assignment> {
  const scan = new RegExp(SECRET_ASSIGNMENT.source, "g");
  for (let match = scan.exec(text); match; match = scan.exec(text)) {
    const [whole, quote = "", key = "", sep = "", valueQuote = "", value = ""] = match;
    if (namesSecret(key)) yield { index: match.index, whole, quote, key, sep, valueQuote, value };
    else scan.lastIndex = match.index + quote.length + key.length;
  }
}

/** Why a line of text holds a secret, or null. */
export function secretInText(text: string): string | null {
  for (const found of secretAssignments(text)) if (looksSecret(found.value)) return `"${found.key}"`;
  return tokenShapeIn(text);
}

/**
 * The fields of a step's values that hold a secret: a text that looks like one under a key that
 * names a credential (also inside a list), and any text with a token's shape.
 */
export function secretFields(value: unknown, path: string[] = [], underSecretKey = false): string[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => secretFields(item, [...path, String(i)], underSecretKey));
  if (isObject(value)) return Object.entries(value).flatMap(([key, entry]) => secretFields(entry, [...path, key], namesSecret(key)));
  if (typeof value !== "string" || value === "") return [];
  if ((underSecretKey && looksSecret(value)) || tokenShapeIn(value)) return [path.join(".") || "value"];
  return [];
}
