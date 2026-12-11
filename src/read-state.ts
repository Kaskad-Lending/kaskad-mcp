/** Read-side gaps are data, never fabricated balances or RPC outage diagnoses. */
export enum ReadStatus {
  Available = "available",
  Partial = "partial",
}
/** Output field a gap leaves unread or qualifies; the values are part of the tools' JSON. */
export enum GapField {
  AccountData = "accountData",
  Borrowed = "borrowed",
  Decimals = "decimals",
  Eligibility = "eligibility",
  EmissionAPY = "emissionAPY",
  PositionAPY = "positionAPY",
  PriceSource = "priceSource",
  PriceUSD = "priceUSD",
  Reserve = "reserve",
  SignedAccountData = "signedAccountData",
  StakedKSKD = "stakedKSKD",
  Supplied = "supplied",
  Symbol = "symbol",
  TotalBorrowTokens = "totalBorrowTokens",
  TotalSupplyTokens = "totalSupplyTokens",
}
export interface ReadGap { field: GapField; reason: string; data?: string; }
/** Longest gap reason returned; longer messages are cut and end with "…". */
export const MAX_REASON_LENGTH = 300;
export function boundReason(message: string): string {
  return message.length > MAX_REASON_LENGTH ? message.slice(0, MAX_REASON_LENGTH - 1) + "…" : message;
}
/** Failure text and revert data of a read; prefers the ethers short message over its call dump. */
export function readError(error: unknown): { reason: string; data?: string } {
  const e = error as { shortMessage?: unknown; message?: unknown; data?: unknown; info?: { error?: { data?: unknown } } };
  const data = typeof e?.data === "string" ? e.data : e?.info?.error?.data;
  const message = typeof e?.shortMessage === "string" ? e.shortMessage : typeof e?.message === "string" ? e.message : String(error);
  return { reason: boundReason(message), ...(typeof data === "string" ? { data } : {}) };
}
export async function readField<T>(field: GapField, gaps: ReadGap[], read: () => Promise<T>): Promise<T | null> {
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
