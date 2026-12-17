import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleHash, loadBundle, type BundleFile } from "./bundle.js";
import { readBundleFolder } from "./bundle-folder.js";
import { CAPTURE_PRIVATE, capturePrivatePath } from "./ids.js";
import { secretProblems } from "./repair.js";
import { TemplateError } from "./schema.js";

/**
 * A capture session on an agent (docs/plans/template-ai-sessions.md, "Capture"): a Doctor session
 * reads the agent and writes a template of it into a folder of its own. Two things live here:
 *
 * - the folder (`makeCaptureFolder`): `~/.controlclaw/capture/<session>/`, empty and made for that
 *   session, with nothing in it from before;
 * - the pack (`packCapture`): every file of the folder, checked as a template an owner could save
 *   and for secrets, to be shown to the owner on the firewall and, if they send it, merged into a
 *   draft by ControlClaw. Text a coding agent wrote on a running agent becomes a template other
 *   agents get only through here, so a hit refuses the pack whole. Nothing is masked and passed on.
 */

export function captureDir(home: string, session: string): string {
  return join(home, ".controlclaw", "capture", session);
}

/** The session's folder, empty. Whatever an earlier session, or anybody else, left under `capture/` is removed first. */
export function makeCaptureFolder(home: string, session: string): string {
  rmSync(join(home, ".controlclaw", "capture"), { recursive: true, force: true });
  const dir = captureDir(home, session);
  mkdirSync(join(dir, "files"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "scripts"), { recursive: true, mode: 0o700 });
  return dir;
}

const isPrivate = capturePrivatePath;

/**
 * Whether each step held, as the session's own `cc-runbook verify` of the folder found it. Kept
 * beside the folder with the hash of the files it was run on: a pack made later runs no script (the
 * session has ended, and its scripts are a coding agent's), it reads this, and only while the
 * folder is still those files.
 */
export type CaptureHeld = { files: string; held: Array<{ id: string; holds: boolean }>; at: string };
const heldPath = (home: string, session: string) => join(home, ".controlclaw", "capture", `${session}.held.json`);
export function writeCaptureHeld(home: string, session: string, held: CaptureHeld["held"], at: string): void {
  try {
    writeFileSync(heldPath(home, session), JSON.stringify({ files: bundleHash(readBundleFolder(captureDir(home, session))), held, at } satisfies CaptureHeld), { mode: 0o600 });
  } catch {
    /* a folder that cannot be read has no record, and its pack says nothing about its steps */
  }
}
export function readCaptureHeld(home: string, session: string, files: BundleFile[]): { held: CaptureHeld["held"]; at: string } | null {
  try {
    const raw = JSON.parse(readFileSync(heldPath(home, session), "utf8")) as Partial<CaptureHeld>;
    if (raw.files !== bundleHash(files) || !Array.isArray(raw.held) || typeof raw.at !== "string") return null;
    return { held: raw.held.filter((h) => h && typeof h.id === "string" && typeof h.holds === "boolean").map((h) => ({ id: h.id, holds: h.holds })), at: raw.at };
  } catch {
    return null;
  }
}

/**
 * Every file of a capture folder, or why it cannot be a draft: not a valid template by the rules
 * for one an organization keeps, a secret (by shape, one of the box's own values, a stand-in), or
 * one of the files a capture never takes (what the agent remembers and knows about its person).
 */
export function packCapture(dir: string, secrets: string[]): { ok: true; files: BundleFile[]; steps: string[] } | { ok: false; problems: string[] } {
  let files: BundleFile[];
  let steps: Array<{ id: string; kind: string; spec: unknown }>;
  try {
    files = readBundleFolder(dir);
    steps = loadBundle(files).steps as Array<{ id: string; kind: string; spec: unknown }>;
  } catch (error) {
    if (!(error instanceof TemplateError)) throw error;
    return { ok: false, problems: error.problems };
  }
  const problems = secretProblems(files, secrets);
  const NEVER = `${CAPTURE_PRIVATE.join(", ")}, conversations or logins: what the agent remembers and knows about its person is never part of a template`;
  for (const file of files) if (isPrivate(file.path)) problems.push(`${file.path}: a capture does not take ${NEVER}`);
  for (const step of steps) {
    const spec = step.spec && typeof step.spec === "object" ? (step.spec as { path?: unknown; file?: unknown }) : {};
    const target = step.kind === "file" ? spec.path : step.kind === "line" ? spec.file : undefined;
    if (typeof target === "string" && isPrivate(target)) problems.push(`step "${step.id}": writes ${target}. A capture does not take ${NEVER}`);
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, files, steps: steps.map((s) => s.id) };
}
