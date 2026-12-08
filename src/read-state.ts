/** Read-side gaps are data, never fabricated balances or RPC outage diagnoses. */
export interface ReadGap { field: string; reason: string; data?: string; }
export function readError(error: unknown): { reason: string; data?: string } {
  const e = error as { message?: string; data?: unknown; info?: { error?: { data?: unknown } } };
  const data = typeof e?.data === "string" ? e.data : e?.info?.error?.data;
  return { reason: e?.message ?? String(error), ...(typeof data === "string" ? { data } : {}) };
}
export async function readField<T>(field: string, gaps: ReadGap[], read: () => Promise<T>): Promise<T | null> {
  try { return await read(); }
  catch (error) { gaps.push({ field, ...readError(error) }); return null; }
}
export function tokenUnits(raw: bigint | null, decimals: number | null): number | null {
  return raw === null || decimals === null ? null : Number(raw) / 10 ** decimals;
}
export function usdValue(tokens: number | null, price: number | null): number | null {
  return tokens === null || price === null ? null : Math.round(tokens * price * 100) / 100;
}
export function formatReadNumber(value: number | null | undefined, digits = 2): string {
  return value == null || !Number.isFinite(value) ? "N/A" : value.toFixed(digits);
}
