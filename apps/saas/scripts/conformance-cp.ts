/**
 * The SaaS side of the control-plane conformance cases (docs/standalone/control-plane-contract.md):
 * an HTTP server on loopback that hands each `/api/vm-agent/*` request to the real route module,
 * unchanged, the way the `*.e2e.test.ts` files call them. `cc-conformance --target saas` starts it.
 *
 *   npx tsx -r ./scripts/server-only-shim.cjs scripts/conformance-cp.ts   # PORT=<n>, prints "listening <port>"
 *
 * Test-only hooks under `/__conformance/` seed an organization with its boxes, queue a command,
 * answer a permission request, read back what a request stored, and remove the organization. They
 * write to the Postgres in `.env` (the one `pnpm test:db` uses), so the server refuses any database
 * that is not on this machine.
 */
import http from "node:http";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("..", import.meta.url));
if (existsSync(join(APP, ".env"))) process.loadEnvFile(join(APP, ".env"));

const dbHost = (() => {
  try {
    return new URL(process.env.POSTGRES_URL ?? "").hostname;
  } catch {
    return "";
  }
})();
if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(dbHost)) {
  console.error(`conformance-cp: POSTGRES_URL must point at a local database (it points at "${dbHost}")`);
  process.exit(2);
}

type Handler = (request: Request) => Response | Promise<Response>;
type RouteModule = Partial<Record<"GET" | "POST" | "PUT" | "DELETE", Handler>>;

/** The routes a firewall calls, by path. Imported lazily so one broken module fails only its cases. */
const ROUTES: Record<string, () => Promise<RouteModule>> = {
  "/api/vm-agent/firewall": () => import("@/app/(vm)/api/vm-agent/firewall/route"),
  "/api/vm-agent/egress-rules": () => import("@/app/(vm)/api/vm-agent/egress-rules/route"),
  "/api/vm-agent/identities": () => import("@/app/(vm)/api/vm-agent/identities/route"),
  "/api/vm-agent/permission": () => import("@/app/(vm)/api/vm-agent/permission/route"),
  "/api/vm-agent/activity": () => import("@/app/(vm)/api/vm-agent/activity/route"),
  "/api/vm-agent/ca": () => import("@/app/(vm)/api/vm-agent/ca/route"),
  "/api/vm-agent/store": () => import("@/app/(vm)/api/vm-agent/store/route"),
  "/api/vm-agent/webhooks": () => import("@/app/(webhooks)/api/vm-agent/webhooks/route"),
  "/api/vm-agent/doctor": () => import("@/app/(doctor)/api/vm-agent/doctor/route"),
  "/api/vm-agent/template-proposal": () => import("@/app/(templates)/api/vm-agent/template-proposal/route"),
  "/api/vm-agent/template-capture-draft": () => import("@/app/(templates)/api/vm-agent/template-capture-draft/route"),
  "/api/vm-agent/register": () => import("@/app/(vm)/api/vm-agent/register/route"),
  "/api/vm-agent/ready": () => import("@/app/(vm)/api/vm-agent/ready/route"),
  "/api/vm-agent/adopt": () => import("@/app/(vm)/api/vm-agent/adopt/route"),
  "/api/mcp/agent": () => import("@/app/(mcp)/api/mcp/agent/route"),
};

type SeedVm = {
  id: string;
  role: "mitm" | "openclaw" | "gbrain";
  name: string;
  public_key?: string;
  private_ip?: string;
  status?: string;
  /** Give the box a one-time bootstrap token instead of a public key (`/register`). */
  bootstrap?: boolean;
  /** A box in Docker (`/identities` gives one named under `.localhost` or `.internal` its `dial_ip`). */
  provider?: "hetzner" | "docker";
  domain_suffix?: string;
};

type SeedRule = {
  name: string;
  match_domain: string;
  effect?: "allow" | "block" | "require_permission";
  priority?: number;
  match_path?: string;
  match_method?: string;
  vm_id?: string;
  enabled?: boolean;
};

/**
 * `adopt_code`: a pending adoption code for the seeded organization (`/adopt`), given in full so a
 * case can carry proofs made with it ahead of time. Normalised like any typed code.
 */
type Seed = { vms?: SeedVm[]; egress_rules?: SeedRule[]; store?: { version: number; record: unknown }; adopt_code?: string };

async function seed(body: Seed) {
  const { db, cuid } = await import("@/lib/db");
  const { organization } = await import("@/lib/db/schema/auth");
  const { vm } = await import("@/lib/db/schema/vm");
  const { egressRule, mitmStore } = await import("@/lib/db/schema/mitm");
  const { generateBootstrapToken } = await import("@/app/(vm)/lib/crypto");
  const { inArray } = await import("drizzle-orm");
  const vms = body.vms ?? [];
  // A box id from an earlier run that did not reach its reset: its organization goes with it.
  if (vms.length > 0) {
    const stale = await db.query.vm.findMany({ where: inArray(vm.id, vms.map((v) => v.id)), columns: { id: true, organizationId: true } });
    // Only an organization this harness made: a box id another organization uses is a refusal.
    const foreign = stale.find((s) => !s.organizationId.startsWith("cf_"));
    if (foreign) return { error: `box id ${foreign.id} belongs to organization ${foreign.organizationId}` };
    if (stale.length > 0) await db.delete(organization).where(inArray(organization.id, [...new Set(stale.map((s) => s.organizationId))]));
  }
  const orgId = `cf_${cuid()}`;
  await db.insert(organization).values({ id: orgId, name: "Conformance", slug: orgId });
  const bootstrap: Record<string, string> = {};
  for (const v of vms) {
    const boot = v.bootstrap ? generateBootstrapToken() : null;
    if (boot) bootstrap[v.id] = boot.token;
    await db.insert(vm).values({
      id: v.id,
      organizationId: orgId,
      name: v.name,
      provider: v.provider ?? "hetzner",
      ...(v.domain_suffix ? { domainSuffix: v.domain_suffix } : {}),
      status: (v.status ?? "running") as typeof vm.$inferInsert.status,
      role: v.role,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      privateIp: v.private_ip ?? null,
      vmPublicKey: v.public_key ?? null,
      ...(boot ? { bootstrapTokenHash: boot.hash, bootstrapTokenExpiresAt: boot.expiresAt } : {}),
    });
  }
  for (const [i, r] of (body.egress_rules ?? []).entries()) {
    await db.insert(egressRule).values({
      id: `${orgId}_r${i}`,
      organizationId: orgId,
      vmId: r.vm_id ?? null,
      name: r.name,
      matchDomain: r.match_domain,
      matchPath: r.match_path ?? null,
      matchMethod: r.match_method ?? null,
      effect: r.effect ?? "allow",
      priority: r.priority ?? 1000,
      enabled: r.enabled ?? true,
    });
  }
  if (body.store) await db.insert(mitmStore).values({ organizationId: orgId, version: body.store.version, record: body.store.record });
  if (body.adopt_code) {
    const { adoptionCode } = await import("@/lib/db/schema/adoption");
    const { encryptSecret } = await import("@/lib/secrets-crypto");
    const { normalizeAdoptCode } = await import("@/app/(vm)/lib/adopt-code");
    const code = normalizeAdoptCode(body.adopt_code);
    if (!code) return { error: "adopt_code: 12 characters of Crockford base32" };
    const enc = encryptSecret(code);
    await db.insert(adoptionCode).values({ id: `${orgId}_code`, organizationId: orgId, codeCiphertext: enc.ciphertext, codeIv: enc.iv, codeAuthTag: enc.authTag, expiresAt: new Date(Date.now() + 10 * 60_000) });
  }
  return { org_id: orgId, bootstrap };
}

async function reset(body: { org_id: string }) {
  const { db } = await import("@/lib/db");
  const { organization } = await import("@/lib/db/schema/auth");
  const { eq } = await import("drizzle-orm");
  if (!ours(body.org_id)) return NOT_OURS;
  await db.delete(organization).where(eq(organization.id, body.org_id));
  return { ok: true };
}

/** Every hook but `seed` acts on one organization, and only on one this harness made. */
const ours = (orgId: string | undefined) => typeof orgId === "string" && orgId.startsWith("cf_");
const NOT_OURS = { error: "not a conformance organization" };

async function enqueue(body: { org_id: string; vm_id: string; action: string; payload?: Record<string, unknown>; secret?: Record<string, unknown> }) {
  if (!ours(body.org_id)) return NOT_OURS;
  const { queueFirewallCommand } = await import("@/app/(mitm)/lib/firewall-commands.server");
  return queueFirewallCommand({ organizationId: body.org_id, mitmVmId: body.vm_id, action: body.action, payload: body.payload, secret: body.secret });
}

async function answerPermission(body: { org_id: string; permission_id: string; resolution: "approved" | "denied" }) {
  if (!ours(body.org_id)) return NOT_OURS;
  const { runResolvePermissionRequest } = await import("@/app/(requests)/lib/permission-request.server");
  const row = await runResolvePermissionRequest(body.org_id, { externalId: body.permission_id }, body.resolution, { resolvedBy: "user" });
  return { status: row?.status ?? null };
}

/** What a request stored, for the cases to check: one of a few fixed reads. */
async function read(body: { org_id: string; what: string; id?: string }) {
  if (!ours(body.org_id)) return NOT_OURS;
  const { db } = await import("@/lib/db");
  const { and, eq, asc } = await import("drizzle-orm");
  switch (body.what) {
    case "command": {
      const { firewallCommand } = await import("@/lib/db/schema/vm");
      const row = await db.query.firewallCommand.findFirst({
        where: and(eq(firewallCommand.organizationId, body.org_id), eq(firewallCommand.id, body.id ?? "")),
        columns: { status: true, action: true, result: true },
      });
      return row ?? null;
    }
    case "activity": {
      const { agentActivity } = await import("@/lib/db/schema/activity");
      const rows = await db.query.agentActivity.findMany({
        where: eq(agentActivity.organizationId, body.org_id),
        orderBy: [asc(agentActivity.createdAt)],
        columns: { source: true, status: true, vmId: true, summary: true },
      });
      return { rows };
    }
    case "permission": {
      const { permissionRequest } = await import("@/lib/db/schema/permissions");
      const row = await db.query.permissionRequest.findFirst({
        where: and(eq(permissionRequest.organizationId, body.org_id), eq(permissionRequest.externalId, body.id ?? "")),
        columns: { status: true, kind: true, title: true },
      });
      return row ?? null;
    }
    case "ca": {
      const { vm } = await import("@/lib/db/schema/vm");
      const row = await db.query.vm.findFirst({
        where: and(eq(vm.organizationId, body.org_id), eq(vm.id, body.id ?? "")),
        columns: { mitmCaCert: true, mitmCaSig: true },
      });
      return row ? { ca_cert: row.mitmCaCert, ca_sig: row.mitmCaSig } : null;
    }
    case "vm": {
      const { vm } = await import("@/lib/db/schema/vm");
      const row = await db.query.vm.findFirst({
        where: and(eq(vm.organizationId, body.org_id), eq(vm.id, body.id ?? "")),
        columns: { vmPublicKey: true, status: true },
      });
      return row ? { public_key: row.vmPublicKey, status: row.status } : null;
    }
    default:
      return { error: `unknown read ${body.what}` };
  }
}

const HOOKS: Record<string, (body: never) => Promise<unknown>> = {
  "/__conformance/seed": seed,
  "/__conformance/reset": reset,
  "/__conformance/enqueue": enqueue,
  "/__conformance/answer-permission": answerPermission,
  "/__conformance/read": read,
};

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function answer(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const raw = await readBody(req);
  if (url.pathname in HOOKS) {
    const hook = HOOKS[url.pathname];
    const out = await hook((raw.length ? JSON.parse(raw.toString("utf8")) : {}) as never);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out ?? null));
    return;
  }
  const known = url.pathname in ROUTES;
  const handler = known ? (await ROUTES[url.pathname]())[(req.method ?? "GET") as keyof RouteModule] : undefined;
  if (!handler) {
    res.writeHead(known ? 405 : 404, { "content-type": "application/json" }).end(JSON.stringify({ error: "no such route" }));
    return;
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const request = new Request(`http://127.0.0.1${req.url}`, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(raw),
  });
  const response = await handler(request);
  const out: Record<string, string> = {};
  response.headers.forEach((v, k) => (out[k] = v));
  res.writeHead(response.status, out).end(Buffer.from(await response.arrayBuffer()));
}

const server = http.createServer((req, res) => {
  answer(req, res).catch((error: unknown) => {
    console.error("conformance-cp:", error);
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "harness error" }));
  });
});
server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  const address = server.address();
  console.log(`listening ${typeof address === "object" && address ? address.port : ""}`);
});
