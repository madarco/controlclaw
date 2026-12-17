/**
 * dev-fake-ai-gateway — stand in for Vercel's API key endpoints so the included AI tokens can be
 * exercised on a laptop, without a Vercel team and without spending anything.
 *
 * It implements exactly the five calls `app/(llm)/lib/ai-gateway-keys.server.ts` makes, with the
 * same shapes as the fakes inside `included-ai.e2e.test.ts` and `gateway-credit.e2e.test.ts` so
 * they cannot drift:
 *
 *   POST   /v1/api-keys                  → { apiKeyString, apiKey: { id } }
 *   PATCH  /v1/api-keys/{id}/quota       → { quota: { limitAmount } }
 *   GET    /v1/api-keys?purpose=…        → { apiKeys: [{ id, name, createdAt, quota }] }
 *   DELETE /v1/api-keys/{id}             → {}
 *   GET    /v1/credits                   → { balance, total_used }
 *
 *   npx tsx scripts/dev-fake-ai-gateway.ts [--spend <usd>] [--balance <usd>] [--port <n>]
 *
 * With, in .env:
 *   AI_GATEWAY_ADMIN_TOKEN="dev"  AI_GATEWAY_TEAM_ID="team_dev"
 *   AI_GATEWAY_API_URL="http://127.0.0.1:3999"  AI_GATEWAY_URL="http://127.0.0.1:3999"
 *   AI_GATEWAY_KEY_NAMESPACE="local"
 *
 * `AI_GATEWAY_KEY_NAMESPACE` is only the start of the key names' namespace. Outside production
 * and previews the control plane appends this database's own 8-character id (`localab12cd34`), so
 * two dev databases with the same `.env` never sweep each other's keys, here or at the real
 * gateway (docs/features/included-ai-tokens.md, "Key names").
 *
 * `--spend <usd>` reports that much spend on every key, which is what exercises the usage bar,
 * the `exhausted` state and the 80% / 100% emails through the `sync-ai-quota` Inngest function.
 *
 * `--balance <usd>` is OUR prepaid credit, the pot every key spends from (default 95.50). Set it
 * to 0 to exercise `check-gateway-credit`: the ops email, and the "paused on our side" state on
 * the Model providers page and an agent's Model page (docs/ops/ai-gateway-credit.md).
 *
 * **State is in memory.** Restarting this script forgets every key, so the control plane's next
 * 15-minute sync sees the keys it holds as missing and the ones it does not hold as orphans.
 * Reset the `org_ai_quota` rows if that gets in the way.
 */
import { createServer } from "node:http";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const PORT = Number(flag("port") ?? 3999);
const SPEND = Number(flag("spend") ?? 0);
const BALANCE = Number(flag("balance") ?? 95.5);

type Key = { id: string; name: string; limitAmount: number; currentSpend: number; createdAt: number };
const keys = new Map<string, Key>();
let seq = 0;

function quotaOf(k: Key) {
  return { limitAmount: k.limitAmount, currentSpend: SPEND || k.currentSpend, refreshPeriod: "monthly", active: true };
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  const method = req.method ?? "GET";
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const send = (status: number, payload: unknown, note = "") => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      console.log(`[fake-gateway] ${method} ${url.pathname} → ${status}${note ? ` ${note}` : ""}`);
    };
    // The real API is team-scoped and bearer-authenticated; say so when the caller forgets, so a
    // missing AI_GATEWAY_TEAM_ID looks the same here as it would in production.
    if (!req.headers.authorization?.startsWith("Bearer ")) return send(401, { error: { message: "No token" } });
    if (!url.searchParams.get("teamId")) return send(403, { error: { message: "No teamId" } });

    if (url.pathname === "/v1/credits" && method === "GET") {
      // Decimal strings, as the real endpoint returns them.
      return send(200, { balance: BALANCE.toFixed(2), total_used: (100 - BALANCE).toFixed(2) }, `balance $${BALANCE.toFixed(2)}`);
    }
    if (url.pathname === "/v1/api-keys" && method === "POST") {
      const parsed = JSON.parse(body || "{}") as { name?: string; aiGatewayQuota?: { limitAmount?: number } };
      const key: Key = {
        id: `key_local_${++seq}`,
        name: parsed.name ?? "unnamed",
        limitAmount: Number(parsed.aiGatewayQuota?.limitAmount ?? 0),
        currentSpend: 0,
        createdAt: Date.now(),
      };
      keys.set(key.id, key);
      return send(200, { apiKeyString: `vck_local_${key.id}`, apiKey: { id: key.id } }, `created ${key.name} ($${key.limitAmount})`);
    }
    if (url.pathname === "/v1/api-keys" && method === "GET") {
      return send(200, { apiKeys: [...keys.values()].map((k) => ({ id: k.id, name: k.name, createdAt: k.createdAt, quota: quotaOf(k) })) }, `${keys.size} key(s)`);
    }
    const id = url.pathname.split("/")[3] ?? "";
    if (url.pathname.endsWith("/quota") && method === "PATCH") {
      const key = keys.get(id);
      if (!key) return send(404, { error: { message: "No such key" } });
      key.limitAmount = Number((JSON.parse(body || "{}") as { limitAmount?: number }).limitAmount ?? key.limitAmount);
      return send(200, { quota: quotaOf(key) }, `${key.name} → $${key.limitAmount}`);
    }
    if (method === "DELETE" && id) {
      const name = keys.get(id)?.name;
      if (!keys.delete(id)) return send(404, { error: { message: "No such key" } });
      return send(200, {}, `deleted ${name}`);
    }
    return send(404, { error: { message: "Not implemented by the fake gateway" } });
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[fake-gateway] listening on http://127.0.0.1:${PORT} — set AI_GATEWAY_API_URL to it`);
  if (SPEND) console.log(`[fake-gateway] every key reports $${SPEND} of spend`);
  console.log(`[fake-gateway] our own credit balance reports $${BALANCE.toFixed(2)}`);
});
