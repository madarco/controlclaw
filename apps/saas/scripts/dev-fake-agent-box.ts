/**
 * dev-fake-agent-box — serve the `/files/*` routes from a temp directory, so the file explorer can
 * be driven end to end without a Hetzner box.
 *
 * The routes are `dev-fake-agent-box-files.ts`, the retired TS vm-agent's files routes kept as a
 * stand-in: a box runs the Rust vm-agent's. What it does NOT reproduce is the session cookie,
 * because the cookie is host-only and a loopback fake box is a different site from the console — so
 * the service is built with `insecureDevNoAuth`, which a real box never has. Do not point anything
 * but a dev console at it.
 *
 *   npx tsx scripts/dev-fake-agent-box.ts [--port 3120] [--root <dir>] [--empty] [--tls] [--read-only]
 *
 * Then open the explorer against it:
 *
 *   http://<your dev host>/demo/files?box=http://127.0.0.1:3120/files
 *
 * `--root` reuses a directory instead of seeding a fresh temp one (handy for looking at a real
 * workspace); `--empty` seeds nothing. Writes are printed as the Activity page would show them.
 *
 * `--read-only` answers as a box would for a member's session: reads and downloads work, every
 * write is a 403 `read_only`. With no cookie there is nothing to carry the claim in, so this is
 * the only way to see that gate locally.
 *
 * `--tls` serves HTTPS with a self-signed certificate (written next to the workspace) instead.
 * That is what makes the AGENT'S OWN page work locally rather than only the demo: point the
 * agent's hostname at this machine and run the box on 443, which needs root —
 *
 *   echo "127.0.0.1 <handle>.vm.controlclaw.com" | sudo tee -a /etc/hosts
 *   sudo -E npx tsx scripts/dev-fake-agent-box.ts --tls --port 443
 *
 * — then open `/dashboard/agents/<id>/files` and accept the certificate once.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesService, handleFiles, humanBytes } from "./dev-fake-agent-box-files";

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = parseInt(arg("port", "3120"), 10);
const root = arg("root", "") || mkdtempSync(join(tmpdir(), "cc-fake-box-"));

const README = `# Iris

Notes I keep for myself between runs. Everything in here is on the box, not in ControlClaw.

- Watch the support inbox and draft replies.
- Pull the weekly numbers on Monday morning.
`;

if (!process.argv.includes("--empty") && !process.argv.includes("--root")) {
  mkdirSync(join(root, ".openclaw"), { recursive: true });
  mkdirSync(join(root, "notes"), { recursive: true });
  mkdirSync(join(root, "reports"), { recursive: true });
  writeFileSync(join(root, "README.md"), README);
  writeFileSync(join(root, ".openclaw", "openclaw.json"), '{\n  "logging": { "level": "info" }\n}\n');
  // The folder the explorer opens on, as on a real box.
  mkdirSync(join(root, ".openclaw", "workspace"), { recursive: true });
  writeFileSync(join(root, ".openclaw", "workspace", "SOUL.md"), "# Soul\n\nI am Iris.\n");
  writeFileSync(join(root, ".openclaw", "workspace", "AGENTS.md"), "# Agents\n\n- Read SOUL.md first.\n");
  writeFileSync(join(root, "notes", "monday.md"), "# Monday\n\n- Signups are up 4%.\n");
  writeFileSync(join(root, "notes", "inbox.txt"), "3 threads waiting on a human\n7 answered\n");
  writeFileSync(join(root, "reports", "weekly.json"), '[{ "day": "Mon", "signups": 41 }]\n');
}

const readOnly = process.argv.includes("--read-only");

const files = new FilesService({
  root,
  vmId: "dev-fake-agent-box",
  // Loopback only, and only ever started by hand from this script. See the header.
  insecureDevNoAuth: true,
  insecureDevReadOnly: readOnly,
  onWrite: (write) =>
    console.log(`  activity  files.${write.op} · ${write.path}${write.size === null ? "" : ` (${humanBytes(write.size)})`}`),
});

const tls = process.argv.includes("--tls");
const scheme = tls ? "https" : "http";
// A browser reaching this over HTTPS comes from the agent's hostname, not from loopback, so bind
// everywhere in that mode; plain HTTP stays on loopback as the demo page requires.
const BIND = tls ? "0.0.0.0" : "127.0.0.1";

const handler = (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `${scheme}://127.0.0.1:${PORT}`);
  if (!url.pathname.startsWith("/files/")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "This fake box only serves /files/*" }));
    return;
  }
  console.log(`  ${req.method} ${url.pathname}${url.search}`);
  void handleFiles(req, res, url, files);
};

/** A throwaway self-signed certificate, so a browser can be told to accept it once. */
function selfSigned(): { key: Buffer; cert: Buffer } {
  const dir = join(tmpdir(), "cc-fake-box-tls");
  mkdirSync(dir, { recursive: true });
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  if (!existsSync(key) || !existsSync(cert)) {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "365",
      "-keyout", key, "-out", cert, "-subj", "/CN=fake-agent-box",
    ], { stdio: "ignore" });
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

// The console asks the box for `/__cc/agent/files/*`; Caddy strips that prefix before the
// vm-agent sees it, so the TLS mode has to strip it too or the paths would not match.
const server = tls
  ? createTlsServer(selfSigned(), (req, res) => {
      req.url = (req.url ?? "/").replace(/^\/__cc\/agent/, "");
      handler(req, res);
    })
  : createServer(handler);

server.listen(PORT, BIND, () => {
  console.log(`fake agent box on ${scheme}://${BIND}:${PORT}`);
  console.log(`  workspace: ${root}`);
  if (tls) console.log("  serving /__cc/agent/files/* as a real box does (self-signed certificate)");
  else console.log(`  explorer:  /demo/files?box=http://127.0.0.1:${PORT}/files`);
  if (readOnly) console.log("  read-only: every write answers 403 read_only, as a member's session does");
  console.log("  NO AUTHENTICATION — development only.\n");
});
