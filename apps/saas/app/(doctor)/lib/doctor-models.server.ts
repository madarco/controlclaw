import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { getVmLlmModels } from "@/app/(vm)/lib/vm-command";
import type { ModelChoice as DoctorModel } from "@/app/(llm)/lib/model-choices";

/**
 * The OpenAI and Anthropic catalogs Doctor offers models from, read from an agent's OpenClaw
 * (`GET /llm/models`, the list the agent's Model tab shows). The agent being repaired is asked
 * first, then the organization's other running agents, all at once. Kept per organization for a
 * few minutes, so the Doctor page's two-second poll never reaches a box.
 */
export type DoctorCatalogProvider = "openai" | "anthropic";
export type DoctorCatalogs = Partial<Record<DoctorCatalogProvider, DoctorModel[]>>;

const CACHE_MS = 5 * 60_000;
/** A broken agent is the usual reason Doctor is open; do not wait on it for long. */
const AGENT_TIMEOUT_MS = 8_000;
/** The agents asked at once: the target and up to this many others. */
const OTHER_AGENTS = 3;

type Box = Parameters<typeof getVmLlmModels>[0];
type Fetch = (box: Box, provider: DoctorCatalogProvider) => Promise<DoctorModel[]>;
let fetchCatalog: Fetch = async (box, provider) => (await getVmLlmModels(box, provider, AGENT_TIMEOUT_MS)).models;
/** Tests replace the box read. */
export function setDoctorCatalogFetch(fn: Fetch | null) {
  fetchCatalog = fn ?? (async (box, provider) => (await getVmLlmModels(box, provider, AGENT_TIMEOUT_MS)).models);
  cache.clear();
  inflight.clear();
}

const cache = new Map<string, { at: number; value: DoctorCatalogs }>();
const inflight = new Map<string, Promise<DoctorCatalogs>>();
const key = (org: string, providers: DoctorCatalogProvider[]) => `${org}:${[...providers].sort().join(",")}`;

/** What an earlier read found, without asking any box. */
export function cachedDoctorCatalogs(org: string, providers: DoctorCatalogProvider[], now = Date.now()): DoctorCatalogs {
  const hit = cache.get(key(org, providers));
  return hit && now - hit.at < CACHE_MS ? hit.value : {};
}

async function read(org: string, targetVmId: string, providers: DoctorCatalogProvider[]): Promise<DoctorCatalogs> {
  const running = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, org), eq(vm.role, "openclaw"), eq(vm.status, "running")),
    columns: { id: true, name: true, domainSuffix: true, transportName: true, saasPrivateKey: true },
  });
  const boxes = [
    ...running.filter((b) => b.id === targetVmId),
    ...running.filter((b) => b.id !== targetVmId).slice(0, OTHER_AGENTS),
  ];
  const out: DoctorCatalogs = {};
  await Promise.all(
    providers.map(async (provider) => {
      const answers = await Promise.allSettled(boxes.map((b) => fetchCatalog(b, provider)));
      // The target's answer when it gave one, else the first other agent's.
      for (const a of answers) {
        if (a.status === "fulfilled" && Array.isArray(a.value) && a.value.length) {
          out[provider] = a.value;
          return;
        }
      }
    }),
  );
  return out;
}

/**
 * The catalogs, from the cache or from the agents. With `budgetMs`, gives up waiting after that
 * long and returns what the cache has; the read carries on and fills the cache for the next call.
 * Never throws: no answer is an empty result, and the caller uses the hand-kept list.
 */
export async function readDoctorCatalogs(
  org: string,
  targetVmId: string,
  providers: DoctorCatalogProvider[],
  { budgetMs }: { budgetMs?: number } = {},
): Promise<DoctorCatalogs> {
  if (!providers.length) return {};
  const k = key(org, providers);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  let pending = inflight.get(k);
  if (!pending) {
    pending = read(org, targetVmId, providers)
      .then((value) => {
        if (Object.keys(value).length) cache.set(k, { at: Date.now(), value });
        return value;
      })
      .catch((error: unknown) => {
        console.warn("[doctor] model catalog read failed", { org, error: (error as Error).message });
        return {};
      })
      .finally(() => inflight.delete(k));
    inflight.set(k, pending);
  }
  if (budgetMs === undefined) return pending;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<DoctorCatalogs>((resolve) => {
    timer = setTimeout(() => resolve({}), budgetMs);
  });
  try {
    return await Promise.race([pending, late]);
  } finally {
    clearTimeout(timer);
  }
}
