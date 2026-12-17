import {
  baseName,
  FilesRequestError,
  isMarkdown,
  parentPath,
  type FileEntry,
  type FileSource,
  type ListResult,
  type Preview,
} from "./files";

/**
 * A workspace in memory, so the explorer renders with no box and no login (`/demo/files`), and so
 * the Playwright spec has something to compare a real box against. It implements the same
 * `FileSource` the console uses, writes included — the demo tree really does change.
 */

interface Node {
  kind: "dir" | "file";
  mtime: string;
  mode: string;
  content?: string;
  /** A symlink out of the workspace: shown the way the box shows one, and never openable. */
  blocked?: boolean;
  mime?: string;
}

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

const README = `# Iris

Notes I keep for myself between runs. Everything in here is on the box, not in ControlClaw.

## What I am for

- Watch the support inbox and draft replies.
- Pull the weekly numbers on Monday morning.
- Ask before spending money.

| Day | Job | Owner |
| --- | --- | --- |
| Mon | Weekly numbers | Iris |
| Wed | Inbox sweep | Iris |
| Fri | Retro notes | a human |

\`\`\`bash
openclaw run "summarise this week"
\`\`\`
`;

const CONFIG = `{
  "gateway": { "bind": "127.0.0.1", "port": 18789 },
  "browser": { "attachOnly": true },
  "logging": { "level": "info" },
  "agents": { "default": { "model": "claude-opus-5" } }
}
`;

const SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

# Pull the numbers and drop them next to this script.
since="\${1:-7 days ago}"
curl -fsS "https://example.internal/metrics?since=\${since// /+}" \\
  | jq '.rows[] | {day, signups, revenue}' \\
  > "\$(dirname "\$0")/../reports/weekly.json"
echo "wrote reports/weekly.json"
`;

/** A 4x4 purple PNG, so the image branch of the preview has something real to show. */
const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAHElEQVQImWNkYGD4z4AHMOFTMKpgVMGoAggAAGEpAROnFQwSAAAAAElFTkSuQmCC";

function tree(): Record<string, Node> {
  return {
    ".openclaw": { kind: "dir", mtime: ago(9), mode: "0700" },
    ".openclaw/openclaw.json": { kind: "file", mtime: ago(2), mode: "0600", content: CONFIG, mime: "application/json" },
    ".openclaw/credentials": { kind: "dir", mtime: ago(9), mode: "0700" },
    ".openclaw/workspace": { kind: "dir", mtime: ago(1), mode: "0755" },
    ".openclaw/workspace/SOUL.md": {
      kind: "file",
      mtime: ago(9),
      mode: "0644",
      content: "# Soul\n\nI am Iris. I answer support threads for Acme, plainly and only about what I know.\n",
      mime: "text/markdown",
    },
    ".openclaw/workspace/AGENTS.md": {
      kind: "file",
      mtime: ago(9),
      mode: "0644",
      content: "# Agents\n\n- Read SOUL.md first.\n- Escalate refunds over $200 to a person.\n",
      mime: "text/markdown",
    },
    ".bashrc": { kind: "file", mtime: ago(30), mode: "0644", content: "export EDITOR=vi\n", mime: "text/plain" },
    "README.md": { kind: "file", mtime: ago(1), mode: "0644", content: README, mime: "text/markdown" },
    notes: { kind: "dir", mtime: ago(1), mode: "0755" },
    "notes/monday.md": {
      kind: "file",
      mtime: ago(1),
      mode: "0644",
      content: "# Monday\n\n- Signups are up 4%.\n- Two refunds, both asked for by name.\n",
      mime: "text/markdown",
    },
    "notes/inbox.txt": {
      kind: "file",
      mtime: ago(3),
      mode: "0644",
      content: "3 threads waiting on a human\n7 answered\n0 escalated\n",
      mime: "text/plain",
    },
    reports: { kind: "dir", mtime: ago(4), mode: "0755" },
    "reports/weekly.json": {
      kind: "file",
      mtime: ago(4),
      mode: "0644",
      content: '[\n  { "day": "Mon", "signups": 41, "revenue": 1290 },\n  { "day": "Tue", "signups": 38, "revenue": 980 }\n]\n',
      mime: "application/json",
    },
    "reports/chart.png": { kind: "file", mtime: ago(4), mode: "0644", mime: "image/png" },
    "reports/archive.zip": { kind: "file", mtime: ago(20), mode: "0644", mime: "application/zip" },
    scripts: { kind: "dir", mtime: ago(6), mode: "0755" },
    "scripts/weekly.sh": { kind: "file", mtime: ago(6), mode: "0755", content: SCRIPT, mime: "text/x-shellscript" },
    tmp: { kind: "dir", mtime: ago(0), mode: "0755" },
    "host-logs": { kind: "file", mtime: ago(12), mode: "0777", blocked: true, mime: "text/plain" },
  };
}

/** Enough of a content type for a file the demo creates; the box works this out properly. */
function mimeForName(path: string): string {
  const name = baseName(path).toLowerCase();
  if (isMarkdown(name)) return "text/markdown";
  if (name.endsWith(".json")) return "application/json";
  return "text/plain";
}

/** Sizes for the files with no content of their own. Per source, so two demos cannot collide. */
const seedSizes = (): Record<string, number> => ({ "reports/chart.png": 1743, "reports/archive.zip": 4_182_000 });

/** A working `FileSource` over the tree above. Writes land in it, so the demo is not a mock-up. */
export function fixtureFileSource(delayMs = 120): FileSource {
  const nodes = tree();
  const sizes = seedSizes();
  const wait = () => new Promise<void>((done) => setTimeout(done, delayMs));

  const sizeOf = (path: string, node: Node): number => {
    if (node.kind === "dir") return 0;
    return sizes[path] ?? (node.content ? new TextEncoder().encode(node.content).length : 0);
  };

  const entryFor = (path: string): FileEntry => {
    const node = nodes[path];
    return {
      name: baseName(path),
      kind: node.kind,
      size: sizeOf(path, node),
      mtime: node.mtime,
      mode: node.mode,
      ...(node.blocked ? { symlink: true, blocked: true } : {}),
    };
  };

  const requireDir = (path: string) => {
    if (path && nodes[path]?.kind !== "dir") throw new Error("That is a file, not a folder.");
  };

  return {
    async list(path): Promise<ListResult> {
      await wait();
      requireDir(path);
      const entries = Object.keys(nodes)
        .filter((p) => parentPath(p) === path && p !== path)
        .map(entryFor)
        .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
      return { path, entries, truncated: false };
    },
    async preview(path): Promise<Preview> {
      await wait();
      const node = nodes[path];
      if (!node || node.kind === "dir") throw new Error("No such file.");
      if (node.blocked) throw new Error("That path leaves the agent's workspace.");
      const meta = { path, name: baseName(path), mime: node.mime ?? "application/octet-stream", size: sizeOf(path, node), mtime: node.mtime };
      if (meta.mime.startsWith("image/")) return { ...meta, kind: "image", url: PNG_DATA_URL };
      if (node.content === undefined) return { ...meta, kind: "binary" };
      return { ...meta, kind: "text", content: node.content, truncated: false };
    },
    downloadUrl(path) {
      // Nothing to download from a tree that only exists in this tab; the link is inert on purpose.
      return `#demo-download:${path}`;
    },
    async upload(path, file) {
      await wait();
      nodes[path] = {
        kind: "file",
        mtime: new Date().toISOString(),
        mode: "0644",
        mime: file.type || "text/plain",
        content: await file.text().catch(() => ""),
      };
      sizes[path] = file.size;
      return { path, size: file.size };
    },
    async write(path, content, opts = {}) {
      await wait();
      const existing = nodes[path];
      if (opts.create && existing) {
        throw new FilesRequestError(409, "exists", "Something with that name is already there.");
      }
      if (!opts.create && existing?.kind === "dir") {
        throw new FilesRequestError(400, "is_a_directory", "That is a folder, not a file.");
      }
      // The same optimistic check the box makes, so the demo behaves the way a real box does
      // when the agent writes to a file someone has open.
      if (!opts.create && opts.expectMtime && existing && existing.mtime !== opts.expectMtime) {
        throw new FilesRequestError(409, "changed", "The agent changed this file while you were editing it.");
      }
      const mtime = new Date().toISOString();
      nodes[path] = {
        kind: "file",
        mtime,
        mode: existing?.mode ?? "0644",
        mime: existing?.mime ?? mimeForName(path),
        content,
      };
      const size = new TextEncoder().encode(content).length;
      delete sizes[path];
      return { path, size, mtime };
    },
    async mkdir(path) {
      await wait();
      if (nodes[path]) throw new Error("Something with that name is already there.");
      nodes[path] = { kind: "dir", mtime: new Date().toISOString(), mode: "0755" };
    },
    async rename(from, to) {
      await wait();
      if (!nodes[from]) throw new Error("No such file or folder.");
      if (nodes[to]) throw new Error("Something with that name is already there.");
      for (const key of Object.keys(nodes)) {
        if (key !== from && !key.startsWith(`${from}/`)) continue;
        nodes[key === from ? to : `${to}/${key.slice(from.length + 1)}`] = nodes[key];
        delete nodes[key];
      }
    },
    async remove(path, recursive) {
      await wait();
      const children = Object.keys(nodes).filter((p) => p.startsWith(`${path}/`));
      if (children.length > 0 && !recursive) throw new Error("That folder is not empty.");
      for (const key of [path, ...children]) delete nodes[key];
    },
  };
}
