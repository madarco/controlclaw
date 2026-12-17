/** A number of milliseconds from the environment; unset, empty or not a number gives the default. */
export function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  if (Number.isFinite(value) && value >= 0) return value;
  if (raw !== undefined && raw.trim() !== "") console.warn(`[db] ${name}=${raw} is not a number of milliseconds; using ${fallback}`);
  return fallback;
}
