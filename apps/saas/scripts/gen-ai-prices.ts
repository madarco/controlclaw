/**
 * Writes the price table the AI usage page estimates costs with (docs/features/ai-usage.md):
 * `app/(llm)/lib/ai-prices.data.json`, from the AI Gateway's public model list. The gateway's list
 * price is what the included tokens are charged at, and for a provider's own models it is that
 * provider's API list price.
 *
 *   npx tsx scripts/gen-ai-prices.ts
 *
 * Text and embedding models only, their base price (no regional, batch-tier or long-context
 * variants), in dollars per million tokens. Run it again when prices move; the page says the date.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

type Pricing = { input?: string; output?: string; input_cache_read?: string; input_cache_write?: string };

const perMillion = (v: string | undefined) => {
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) ? Math.round(n * 1_000_000 * 10_000) / 10_000 : undefined;
};

async function main() {
  const res = await fetch("https://ai-gateway.vercel.sh/v1/models");
  if (!res.ok) throw new Error(`The AI Gateway's model list answered HTTP ${res.status}`);
  const body = (await res.json()) as { data?: Array<{ id: string; type?: string; pricing?: Pricing }> };
  const models: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }> = {};
  for (const m of (body.data ?? []).sort((a, b) => a.id.localeCompare(b.id))) {
    if (m.type !== "language" && m.type !== "embedding") continue;
    const input = perMillion(m.pricing?.input);
    if (input === undefined) continue;
    const output = perMillion(m.pricing?.output) ?? 0;
    const cacheRead = perMillion(m.pricing?.input_cache_read);
    const cacheWrite = perMillion(m.pricing?.input_cache_write);
    models[m.id] = { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) };
  }
  const out = { takenAt: new Date().toISOString().slice(0, 10), source: "https://ai-gateway.vercel.sh/v1/models", unit: "USD per 1M tokens", models };
  const file = join(__dirname, "..", "app", "(llm)", "lib", "ai-prices.data.json");
  // One model a line, so a price change is a one-line diff.
  const lines = Object.entries(models).map(([id, p]) => `  ${JSON.stringify(id)}: ${JSON.stringify(p)}`);
  const head = JSON.stringify({ takenAt: out.takenAt, source: out.source, unit: out.unit }).slice(0, -1);
  writeFileSync(file, `${head},\n "models": {\n${lines.join(",\n")}\n }\n}\n`);
  console.log(`${Object.keys(models).length} models written to ${file}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
