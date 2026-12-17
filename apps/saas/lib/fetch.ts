export async function fetchJson(url: string, options: { method?: string; body?: any } = {}) {
  const defaultOptions = {
    method: "GET",
    headers: {
      "Content-Type": "application/json",
    },
  };
  const mergedOptions = { ...defaultOptions, ...options };
  if (typeof mergedOptions.body === "object") {
    mergedOptions.body = JSON.stringify(mergedOptions.body);
  }
  const response = await fetch(url, mergedOptions);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || "Failed to request API");
  }
  return { data, response, ok: response.ok };
}

export function executeOnlyOnce(id: string) {
  const g = globalThis as any;
  if (!g.__FETCH) {
    g.__FETCH = { __executedOnce: new Set() };
  }
  if (g.__FETCH?.__executedOnce?.has(id)) {
    return true;
  }
  g.__FETCH.__executedOnce.add(id);
  return false;
}

export function clearExecuteOnlyOnce(id: string) {
  const g = globalThis as any;
  g.__FETCH?.__executedOnce?.delete(id);
}
