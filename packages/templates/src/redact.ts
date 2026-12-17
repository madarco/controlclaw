import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MIN_SECRET_LENGTH, makeRedactor } from "@controlclaw/log-redact";
import { looksSecret, namesSecret, onlyLooselyNamed, secretAssignments, TOKEN_SHAPES } from "./secrets.js";

/**
 * Masks secrets in what a step prints, before it reaches the terminal or the state file.
 *
 * Three nets: the exact values this box holds (its key files and OpenClaw's `.env`, the way the
 * agent's Logs page does it, rust/bins/vm-agent/src/boxside/logs.rs), any `KEY=value` / `"key": "value"`
 * whose key names a credential (`HUBSPOT_TOKEN=…`, `"apiKey":"…"`, `password: …`), and text with a
 * token's shape (`Authorization: Basic …`, `sk-…`, a PEM block).
 */

const SECRET_FILES = ["openclaw_gateway_token", "session_secret", "bootstrap_token"];
const MASK = "[redacted]";
const HEADER = /\b(Authorization\s*:\s*)(Basic|Bearer|Token)\s+\S+/gi;
const PEM_BODY = /^[A-Za-z0-9+/=]{40,}$/;

/** How far under `~/.openclaw` key-holding files are looked for, how many entries are looked at, and how large a file may be. The workspace is the agent's own writing and is not read. */
const OPENCLAW_DEPTH = 5;
const OPENCLAW_ENTRIES = 400;
const OPENCLAW_FILE_BYTES = 2 * 1024 * 1024;
const SKIPPED_DIRS = new Set(["workspace", "node_modules", "sessions", "logs", "cache", "browser", ".git"]);
/** A file that is a store of credentials: a value in it counts whatever its key is called, when it has the shape of a secret. */
const CREDENTIAL_STORE = /(^|\/)(auth-profiles\.json|credentials(\/.*)?\.json|[^/]*\.env)$/;

/** A value under a key that names a secret (`token`, `password`, `apiKey`…) always counts, whatever it looks like: a passphrase of plain words is still a secret. Only a `${NAME}` reference is not a value. */
const underSecretKey = (value: string) => value.length > 0 && !/^\$\{[A-Za-z0-9_]+\}$/.test(value);

/**
 * Whether a value under a key that names no secret is one to look for in other text. A word (`anthropic`,
 * `production`), an address with no password in it, a path or a `${NAME}` reference is not: looking
 * for those would refuse or mask ordinary text. Nor is a name with a digit in it (a region, a
 * model, a version). A known token shape always is.
 */
function secretShaped(value: string): boolean {
  if (/\s/.test(value)) return false;
  if (TOKEN_SHAPES.some(([, shape]) => shape.test(value))) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]+@/i.test(value)) return false;
  // Words joined by dashes, dots or slashes with a digit or two (`eu-central-1`, `claude-sonnet-5`, `v2.1`): a name, not a key.
  if (/^[A-Za-z0-9]+([-._/][A-Za-z0-9]+)+$/.test(value) && (value.match(/[0-9]/g) ?? []).length <= 2) return false;
  return looksSecret(value);
}

function envPairs(text: string): Array<[key: string, value: string]> {
  const found: Array<[string, string]> = [];
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0 && !line.trimStart().startsWith("#")) found.push([line.slice(0, at).trim().replace(/^export\s+/, ""), line.slice(at + 1).trim().replace(/^(["'])(.*)\1$/, "$2")]);
  }
  return found;
}

/**
 * The string values of a JSON document that are secrets: every value under a key that names a
 * secret, whatever its shape; and in a credential store, a value under any other key when it has
 * the shape of one.
 */
function jsonSecrets(value: unknown, store: boolean, named = false, found: string[] = []): string[] {
  if (typeof value === "string") {
    if (named ? underSecretKey(value) : store && secretShaped(value)) found.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) jsonSecrets(item, store, named, found);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) jsonSecrets(item, store, named || namesSecret(key), found);
  }
  return found;
}

/**
 * The values under `~/.openclaw` that are keys: every value under a key that names a secret, in
 * auth profiles, credential files, `.env` files and the settings files (plugin configs among
 * them), whatever its shape; and in the first three, a value under any other key when it has the
 * shape of a secret. Bounded by entries looked at, links are not
 * followed, and the workspace is never read.
 */
export function openclawSecrets(openclawHome: string): string[] {
  const found: string[] = [];
  let seen = 0;
  const walk = (dir: string, rel: string, depth: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      // Every entry counts, read or not: a folder of a million files costs 400 looks.
      if (++seen > OPENCLAW_ENTRIES) return;
      const path = join(dir, name);
      const at = rel ? `${rel}/${name}` : name;
      let stat;
      try {
        // Not what a link points at: a link out of this folder is not this folder's file.
        stat = lstatSync(path);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (depth < OPENCLAW_DEPTH && !SKIPPED_DIRS.has(name)) walk(path, at, depth + 1);
        continue;
      }
      const store = CREDENTIAL_STORE.test(at);
      if (!stat.isFile() || stat.size > OPENCLAW_FILE_BYTES || !(store || name.endsWith(".json"))) continue;
      try {
        const text = readFileSync(path, "utf8");
        if (name.endsWith(".env")) found.push(...envPairs(text).filter(([key, value]) => (namesSecret(key) ? underSecretKey(value) : secretShaped(value))).map(([, value]) => value));
        else jsonSecrets(JSON.parse(text), store, false, found);
      } catch {
        /* not readable, or not JSON: nothing is known from it */
      }
    }
  };
  walk(openclawHome, "", 0);
  return found;
}

function keyFiles(keysDir: string): string[] {
  const found: string[] = [];
  for (const name of SECRET_FILES) {
    try {
      found.push(readFileSync(join(keysDir, name), "utf8").trim());
    } catch {
      /* absent on this box */
    }
  }
  return found;
}

/**
 * The values only this box knows, for masking what a step prints: its key files, every value in
 * OpenClaw's `.env`, and the keys in the other files under `~/.openclaw` (`openclawSecrets`).
 */
export function boxSecrets(keysDir: string, openclawHome: string): string[] {
  const found = keyFiles(keysDir);
  try {
    found.push(...envPairs(readFileSync(join(openclawHome, ".env"), "utf8")).map(([, value]) => value));
  } catch {
    /* no .env */
  }
  found.push(...openclawSecrets(openclawHome));
  return [...new Set(found)].filter((value) => value.length >= MIN_SECRET_LENGTH);
}

/**
 * The same for a repair's pack, where a hit refuses the whole pack: the key files and
 * `openclawSecrets` only, so a setting in `.env` that is no secret (`production`, a model's name,
 * an address) does not refuse a script that mentions it.
 */
export function packSecrets(keysDir: string, openclawHome: string): string[] {
  return [...new Set([...keyFiles(keysDir), ...openclawSecrets(openclawHome)])].filter((value) => value.length >= MIN_SECRET_LENGTH);
}

export type Redact = (text: string) => string;

export function makeRedact(values: Iterable<string> = []): Redact {
  const base = makeRedactor(values);
  return (text) => {
    let out = base(text).replace(HEADER, `$1${MASK}`);
    let masked = "";
    let from = 0;
    for (const found of secretAssignments(out)) {
      if (onlyLooselyNamed(found.key) && !looksSecret(found.value)) continue;
      masked += `${out.slice(from, found.index)}${found.quote}${found.key}${found.quote}${found.sep}${found.valueQuote}${MASK}${found.valueQuote}`;
      from = found.index + found.whole.length;
    }
    out = masked + out.slice(from);
    for (const [, shape] of TOKEN_SHAPES) out = out.replace(new RegExp(shape.source, "g"), MASK);
    return PEM_BODY.test(out.trim()) ? MASK : out;
  };
}
