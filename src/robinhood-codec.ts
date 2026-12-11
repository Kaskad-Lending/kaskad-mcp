import { Interface, formatUnits, getAddress } from "ethers";

export const WAD = 10n ** 18n;
const RAY = 10n ** 27n;
const BPS = 10_000n;
const SECONDS_PER_YEAR = 31_536_000;
const UINT256_MAX = 2n ** 256n - 1n;
// Date range limit in seconds; larger values make toISOString throw.
const MAX_DATE_SECONDS = 8_640_000_000_000n;
const MAX_SYMBOL_LENGTH = 32;

export enum RobinhoodErrorCode {
  InvalidAddress = "invalid_address",
  UnknownTool = "unknown_tool",
  ChainMismatch = "chain_mismatch",
  RpcUnavailable = "rpc_unavailable",
  ContractError = "contract_error",
  MethodNotAllowed = "method_not_allowed",
  Timeout = "timeout",
  Internal = "internal_error",
}

/** Failure whose message is safe to return to an MCP client; the raw cause stays in `cause`. */
export class RobinhoodReadError extends Error {
  constructor(
    readonly code: RobinhoodErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "RobinhoodReadError";
  }
}

export enum PriceSource {
  FreshSigned = "fresh-signed",
  Stored = "stored",
  Unavailable = "unavailable",
}

export enum OracleStatus {
  Available = "available",
  Partial = "partial",
  Unavailable = "unavailable",
}

export enum SignedPriceServiceStatus {
  Ok = "ok",
  Unreachable = "unreachable",
  HttpError = "http_error",
  Malformed = "malformed",
  TooLarge = "too_large",
}

export interface SignedPriceUpdate {
  assetId: string;
  price: bigint;
  timestamp: bigint;
  numSources: number;
  sourcesHash: string;
  signature: string;
}

export interface HealthFactorView {
  healthFactor: number | null;
  healthFactorWad: string | null;
  /** Only the comparison of the pool's health factor with 1; the pool applies further checks to a liquidation call. */
  healthFactorBelowOne: boolean;
}

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DIGITS = /^[0-9]{1,78}$/;
const SELECTOR = /^0x[0-9a-fA-F]{8}/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;

const KNOWN_ERRORS = new Interface([
  "error ResultData(bytes data)",
  "error PriceUpdateFailed(bytes32 assetId, bytes reason)",
  "error PriceOracleNotConfigured()",
  "error UnsupportedProvider(address provider)",
  "error StaleObservation()",
  "error FutureObservation()",
  "error InsufficientSources()",
  "error InvalidRound()",
]);

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Token base units → decimal number, rounded to 6 places. */
export function tokenAmount(value: bigint, decimals: number): number {
  return roundTo(Number(formatUnits(value, decimals)), 6);
}

/** Annual RAY rate → APR percent, truncated to 4 places. */
export function rayToAprPct(rate: bigint): number {
  return Number((rate * 1_000_000n) / RAY) / 10_000;
}

/** APR percent → APY percent under per-second compounding. */
export function aprToApyPct(aprPct: number): number {
  const perSecond = aprPct / 100 / SECONDS_PER_YEAR;
  return roundTo(Math.expm1(SECONDS_PER_YEAR * Math.log1p(perSecond)) * 100, 4);
}

export function bpsToPct(bps: bigint): number {
  return Number(bps) / 100;
}

/** Aave stores the bonus as 10000 + bonus bps; null when the reserve has none. */
export function liquidationBonusPct(bonusBps: bigint): number | null {
  return bonusBps === 0n ? null : Number(bonusBps - BPS) / 100;
}

/** Supply or borrow cap in whole tokens; null when uncapped (0 on chain). */
export function capTokens(cap: bigint): number | null {
  return cap === 0n ? null : Number(cap);
}

/** Isolation debt ceiling in USD; null when the reserve is not isolated (0 on chain). */
export function debtCeilingUsd(ceiling: bigint, ceilingDecimals: bigint): number | null {
  return ceiling === 0n ? null : Number(formatUnits(ceiling, ceilingDecimals));
}

/** Borrow usage as the interest-rate strategy defines it: debt / (available liquidity + debt). */
export function utilizationRate(totalDebt: bigint, availableLiquidity: bigint): number {
  const total = totalDebt + availableLiquidity;
  return total === 0n ? 0 : Number((totalDebt * 1_000_000n) / total) / 1_000_000;
}

export function priceToUsd(price: bigint, priceUnit: bigint): number {
  return Number(price) / Number(priceUnit);
}

/** USD value of a token amount, rounded half-up to cents. */
export function usdValue(amount: bigint, decimals: number, price: bigint, priceUnit: bigint): number {
  const denominator = 10n ** BigInt(decimals) * priceUnit;
  return Number((amount * price * 100n + denominator / 2n) / denominator) / 100;
}

/** Base-currency amount (as returned by Pool.getUserAccountData) → USD, rounded half-up to cents. */
export function baseToUsd(value: bigint, priceUnit: bigint): number {
  return usdValue(value, 0, 1n, priceUnit);
}

/** Health factor floored to 4 places so a value below 1 never displays as 1; null fields mean no debt. */
export function healthFactorView(wad: bigint): HealthFactorView {
  if (wad === UINT256_MAX) {
    return { healthFactor: null, healthFactorWad: null, healthFactorBelowOne: false };
  }
  return {
    healthFactor: Number(wad / (WAD / 10_000n)) / 10_000,
    healthFactorWad: wad.toString(),
    healthFactorBelowOne: wad < WAD,
  };
}

export function priceSourceOf(freshPrice: bigint, storedPrice: bigint): PriceSource {
  if (freshPrice === 0n) return PriceSource.Unavailable;
  return freshPrice === storedPrice ? PriceSource.Stored : PriceSource.FreshSigned;
}

export function oracleStatusOf(unavailable: number, total: number): OracleStatus {
  if (unavailable === 0) return OracleStatus.Available;
  return unavailable === total ? OracleStatus.Unavailable : OracleStatus.Partial;
}

/** Unix seconds → ISO 8601; null when outside the Date range. */
export function isoTimestamp(seconds: bigint): string | null {
  if (seconds < 0n || seconds > MAX_DATE_SECONDS) return null;
  return new Date(Number(seconds) * 1000).toISOString();
}

/** On-chain token symbol reduced to printable ASCII so it cannot carry control text to a client. */
export function displaySymbol(symbol: string): string {
  return symbol.replace(/[^\x21-\x7e]/g, "?").slice(0, MAX_SYMBOL_LENGTH);
}

/** Checksummed address; throws InvalidAddress for anything but 0x + 40 hex with a valid or absent checksum. */
export function parseAddress(value: string): string {
  if (EVM_ADDRESS.test(value)) {
    try {
      return getAddress(value);
    } catch {
      // mixed-case input with a wrong checksum
    }
  }
  throw new RobinhoodReadError(RobinhoodErrorCode.InvalidAddress, "Invalid EVM address");
}

function parseUint(value: unknown): bigint | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string" || !DIGITS.test(text)) return null;
  const parsed = BigInt(text);
  return parsed > UINT256_MAX ? null : parsed;
}

/** One Nuntius price entry → wrapper input; null when any field is malformed. */
export function parseSignedUpdate(raw: unknown): SignedPriceUpdate | null {
  if (typeof raw !== "object" || raw === null) return null;
  const entry = raw as Record<string, unknown>;
  const { asset_id: assetId, sources_hash: sourcesHash, signature, num_sources: numSources } = entry;
  const price = parseUint(entry.price);
  const timestamp = parseUint(entry.timestamp);
  if (typeof assetId !== "string" || !BYTES32.test(assetId)) return null;
  if (typeof sourcesHash !== "string" || !BYTES32.test(sourcesHash)) return null;
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) return null;
  if (typeof numSources !== "number" || !Number.isInteger(numSources) || numSources < 0 || numSources > 255) return null;
  if (price === null || timestamp === null) return null;
  return { assetId: assetId.toLowerCase(), price, timestamp, numSources, sourcesHash, signature };
}

/** Well-formed entries of a Nuntius response in service order; null when it has no prices array. */
export function parseNuntiusPayload(body: unknown): SignedPriceUpdate[] | null {
  if (typeof body !== "object" || body === null) return null;
  const { prices } = body as { prices?: unknown };
  if (!Array.isArray(prices)) return null;
  return prices.map(parseSignedUpdate).filter((update): update is SignedPriceUpdate => update !== null);
}

/** At most `limit` updates: those for `feedAssetIds` first, then the others, each group in service order. */
export function selectSignedUpdates(
  updates: SignedPriceUpdate[],
  feedAssetIds: readonly string[],
  limit: number
): SignedPriceUpdate[] {
  const wanted = new Set(feedAssetIds.map((assetId) => assetId.toLowerCase()));
  const forFeeds = updates.filter((update) => wanted.has(update.assetId));
  const others = updates.filter((update) => !wanted.has(update.assetId));
  return [...forFeeds, ...others].slice(0, limit);
}

export function toWrapperTuple(update: SignedPriceUpdate): [string, bigint, bigint, number, string, string] {
  return [update.assetId, update.price, update.timestamp, update.numSources, update.sourcesHash, update.signature];
}

/** Signing time of the update that produced `price` for `assetId`; null when no offered update matches. */
export function signedTimestamp(updates: SignedPriceUpdate[], assetId: string, price: bigint): bigint | null {
  const matches = updates.filter((update) => update.assetId === assetId.toLowerCase() && update.price === price);
  return matches.reduce<bigint | null>(
    (latest, update) => (latest === null || update.timestamp > latest ? update.timestamp : latest),
    null
  );
}

/** Revert payload of a failed eth_call, "0x" for a revert without data; null for transport and RPC failures. */
export function revertDataOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const { data, info } = error as { data?: unknown; info?: { error?: { data?: unknown; message?: unknown } } };
  const candidate = typeof data === "string" ? data : info?.error?.data;
  if (typeof candidate === "string" && HEX_BYTES.test(candidate)) return candidate;
  const rpcMessage = info?.error?.message;
  return typeof rpcMessage === "string" && /revert/i.test(rpcMessage) ? "0x" : null;
}

/** Custom error name for known protocol errors, else the 4-byte selector. */
export function revertName(data: string): string {
  if (!SELECTOR.test(data)) return "revert without data";
  try {
    const parsed = KNOWN_ERRORS.parseError(data);
    if (parsed) return parsed.name;
  } catch {
    // known selector with undecodable arguments
  }
  return `custom error ${data.slice(0, 10).toLowerCase()}`;
}

/** Inner bytes of the wrapper's ResultData revert; null for any other revert. */
export function resultDataOf(data: string): string | null {
  if (!SELECTOR.test(data)) return null;
  try {
    const parsed = KNOWN_ERRORS.parseError(data);
    return parsed?.name === "ResultData" ? String(parsed.args[0]) : null;
  } catch {
    return null;
  }
}

const robinhoodTimeout = (): Error => new RobinhoodReadError(RobinhoodErrorCode.Timeout, "Robinhood read timed out");

/** Rejects with `timeoutError()` (a Robinhood Timeout by default) when `work` has not settled within `ms`. */
export function withDeadline<T>(work: Promise<T>, ms: number, timeoutError: () => Error = robinhoodTimeout): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
