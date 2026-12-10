import { verifyStoredUsdBase } from "../igra-consumer.js";
import { CONTRACTS, TOKEN_SYMBOLS, TOKENS, DEAD_POOL_ADDRESSES } from "../contracts.js";
import { CHAIN_ID, IGRA_MAINNET_CHAIN_ID, NETWORK_LABEL, IS_TESTNET, RPC_URL } from "../config.js";
import { getBlockNumber } from "../rpc.js";
import { PoolContract, OracleContract, ERC20Contract } from "../typed-contracts.js";
import { freshIgraUpdates } from "../igra-prices.js";
import type { FreshIgraOptions, FreshIgraUpdates } from "../igra-prices.js";
import { OracleStatus, PriceSource } from "../robinhood-codec.js";
import { GapField, ReadGap, ReadStatus, readField, readError, tokenUnits, usdValue } from "../read-state.js";

const RAY_PERCENT = 10n ** 25n;
const USD_DECIMALS = 1e8;
/** Signed prices are expected, and a stored fallback is a gap, only on Igra Mainnet. */
export const SIGNED_PRICES_EXPECTED = CHAIN_ID === IGRA_MAINNET_CHAIN_ID;
/** Signed-path reason of an asset the read gave no error for, e.g. one the consumer valued at another price. */
const SIGNED_PRICE_NOT_APPLIED = "signed price not applied";

/** Price of one asset under the fallback policy. */
export interface AssetPrice {
  priceUSD: number | null;
  priceSource: PriceSource;
  /** Signing time of a fresh-signed price; null otherwise. */
  priceTimestamp: string | null;
  /** Wall-clock seconds since signing, never negative; null unless fresh-signed. */
  priceAgeSeconds: number | null;
}

export interface MarketData extends AssetPrice {
  asset: string; address: string; status: ReadStatus; gaps: ReadGap[];
  decimals: number | null; supplyAPY: number | null; borrowAPY: number | null;
  totalSupplyTokens: number | null; totalBorrowTokens: number | null;
  liquidityAvailableTokens: number | null;
  signedPriceError: string | null;
  totalSupplyUSD: number | null; totalBorrowUSD: number | null;
  utilizationRate: number | null; liquidityAvailableUSD: number | null;
  reserveFactor: number | null; reserveFactorBps: number | null;
}
export interface MarketsResult {
  protocol: string; network: string; chainId: number; isTestnet?: boolean; apyWarning?: string; blockNumber: number;
  status: ReadStatus;
  oracle: { status: OracleStatus; reason: string | null };
  markets: MarketData[];
}
export interface MarketsFailure { error: string; rpc: string; detail: string }

export function rayToAPY(rateBig: bigint): number { return Number((rateBig * 10_000n) / RAY_PERCENT) / 10_000; }

/** Borrowed / supplied token amounts of one reserve, capped at 1 and rounded to 4 decimals; null when either is unknown. */
export function utilizationRate(supplied: bigint | null, borrowed: bigint | null): number | null {
  if (supplied === null || borrowed === null) return null;
  if (borrowed === 0n) return 0;
  if (borrowed >= supplied) return 1;
  return Math.round(Number((borrowed * 1_000_000n) / supplied) / 100) / 10_000;
}

const pool = new PoolContract(CONTRACTS.poolProxy);
const oracle = new OracleContract(CONTRACTS.priceOracle);

/** Stored-oracle price of `asset` in USD with 8 decimals; rejects non-positive values. */
export async function readStoredPrice(asset: string): Promise<bigint> {
  const value = await oracle.getAssetPrice(asset);
  if (value <= 0n) throw new Error("Oracle returned non-positive price");
  return value;
}

/** ERC-20 decimals of `token`; rejects values outside uint8. */
export async function readDecimals(token: string): Promise<number> {
  const value = await new ERC20Contract(token).decimals();
  if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error("Invalid token decimals");
  return value;
}

/** Prices of one tool call: one signed read, at most one stored-base check and one wall-clock reading. */
export class PriceContext {
  #storedBase: Promise<void> | null = null;

  private constructor(
    readonly fresh: FreshIgraUpdates,
    readonly nowMs: number,
    private readonly options: FreshIgraOptions
  ) {}

  static async read(addresses: readonly string[], options: FreshIgraOptions): Promise<PriceContext> {
    const fresh = await freshIgraUpdates(addresses, options);
    return new PriceContext(fresh, (options.now ?? Date.now)(), options);
  }

  /** Rejects unless the stored oracle has a USD / 1e8 base, read at the signed read's block when there is one. */
  checkStoredBase(): Promise<void> {
    this.#storedBase ??= verifyStoredUsdBase({
      endpoints: this.options.endpoints,
      timeouts: this.options.timeouts,
      blockTag: this.fresh.blockNumber ?? undefined,
    });
    return this.#storedBase;
  }

  async stored(asset: string): Promise<bigint> {
    await this.checkStoredBase();
    return readStoredPrice(asset);
  }

  /** Signed-path error of an asset without a fresh signed price. */
  signedError(asset: string): string {
    return this.fresh.errors.get(asset.toLowerCase()) ?? SIGNED_PRICE_NOT_APPLIED;
  }

  /** Why `asset` has no fresh signed price; null when it has one, or when none is expected and none was tried. */
  signedFailure(asset: string): string | null {
    const key = asset.toLowerCase();
    if (this.fresh.prices.get(key)?.source === PriceSource.FreshSigned) return null;
    return this.fresh.errors.has(key) || SIGNED_PRICES_EXPECTED ? this.signedError(asset) : null;
  }

  /** Fresh-signed price, else the stored one; on Igra Mainnet the fallback adds a priceSource gap with the signed-path error. */
  async price(asset: string, gaps: ReadGap[]): Promise<AssetPrice> {
    const signed = this.fresh.prices.get(asset.toLowerCase());
    if (signed?.source === PriceSource.FreshSigned && signed.signedAt !== null) {
      const signedAt = Number(signed.signedAt);
      return {
        priceUSD: Number(signed.price) / USD_DECIMALS,
        priceSource: PriceSource.FreshSigned,
        priceTimestamp: new Date(signedAt * 1000).toISOString(),
        priceAgeSeconds: Math.max(0, Math.floor(this.nowMs / 1000) - signedAt),
      };
    }
    if (SIGNED_PRICES_EXPECTED) gaps.push({ field: GapField.PriceSource, reason: this.signedError(asset) });
    const price = signed?.price ?? await readField(GapField.PriceUSD, gaps, () => this.stored(asset));
    return {
      priceUSD: price === null ? null : Number(price) / USD_DECIMALS,
      priceSource: price === null ? PriceSource.Unavailable : PriceSource.Stored,
      priceTimestamp: null,
      priceAgeSeconds: null,
    };
  }
}

export interface MarketsOptions extends FreshIgraOptions {
  /** Prices this tool call already read, covering every market; read here when absent. */
  readonly prices?: PriceContext;
}

export async function getMarkets(options: MarketsOptions = {}): Promise<MarketsResult | MarketsFailure> {
  let blockNumber: number;
  let addresses: string[];
  try {
    blockNumber = await getBlockNumber();
    const active = new Set(Object.values(TOKENS).map(address => address.toLowerCase()));
    addresses = (await pool.getReservesList()).filter(address => active.has(address.toLowerCase()) && !DEAD_POOL_ADDRESSES.has(address.toLowerCase()));
  } catch (error) {
    return { error: "Market enumeration failed before pricing", rpc: RPC_URL, detail: readError(error).reason };
  }
  const prices = options.prices ?? await PriceContext.read(addresses, options);
  const markets = await Promise.all(addresses.map(async (address): Promise<MarketData> => {
    const gaps: ReadGap[] = [];
    const price = await prices.price(address, gaps);
    const reserve = await readField(GapField.Reserve, gaps, () => pool.getReserveData(address));
    const decimals = await readField(GapField.Decimals, gaps, () => readDecimals(address));
    const supplied = reserve === null ? null : await readField(GapField.TotalSupplyTokens, gaps, () => new ERC20Contract(reserve.aTokenAddress).totalSupply());
    const borrowed = reserve === null ? null : await readField(GapField.TotalBorrowTokens, gaps, () => new ERC20Contract(reserve.variableDebtTokenAddress).totalSupply());
    const available = supplied === null || borrowed === null ? null : supplied > borrowed ? supplied - borrowed : 0n;
    const totalSupplyTokens = tokenUnits(supplied, decimals);
    const totalBorrowTokens = tokenUnits(borrowed, decimals);
    const liquidityAvailableTokens = tokenUnits(available, decimals);
    const reserveFactorBps = reserve === null ? null : Number((reserve.configuration.data >> 64n) & 0xFFFFn);
    return {
      asset: TOKEN_SYMBOLS[address.toLowerCase()] ?? address, address,
      status: gaps.length ? ReadStatus.Partial : ReadStatus.Available, gaps, decimals,
      supplyAPY: reserve === null ? null : rayToAPY(reserve.currentLiquidityRate),
      borrowAPY: reserve === null ? null : rayToAPY(reserve.currentVariableBorrowRate),
      totalSupplyTokens, totalBorrowTokens, liquidityAvailableTokens,
      priceUSD: price.priceUSD, priceSource: price.priceSource,
      priceTimestamp: price.priceTimestamp, priceAgeSeconds: price.priceAgeSeconds,
      signedPriceError: prices.signedFailure(address),
      totalSupplyUSD: usdValue(totalSupplyTokens, price.priceUSD), totalBorrowUSD: usdValue(totalBorrowTokens, price.priceUSD),
      liquidityAvailableUSD: usdValue(liquidityAvailableTokens, price.priceUSD),
      utilizationRate: utilizationRate(supplied, borrowed),
      reserveFactor: reserveFactorBps === null ? null : reserveFactorBps / 100, reserveFactorBps,
    };
  }));
  // Retain asset identity through filtering: a failure in reserve N must name reserve N.
  const failures = markets.filter(market => market.priceUSD === null);
  const oracleStatus = !markets.length || failures.length === markets.length ? OracleStatus.Unavailable : failures.length ? OracleStatus.Partial : OracleStatus.Available;
  return {
    protocol: "Kaskad Protocol", network: NETWORK_LABEL, chainId: CHAIN_ID, isTestnet: IS_TESTNET, blockNumber,
    ...(IS_TESTNET && { apyWarning: "Testnet environment — APY figures reflect real on-chain IRM state but testnet liquidity/utilization is not representative of mainnet. KSKD and IGRA use static oracle prices (no live market data pre-TGE). Treat as indicative only." }),
    status: !markets.length || markets.some(market => market.status === ReadStatus.Partial) ? ReadStatus.Partial : ReadStatus.Available,
    oracle: { status: oracleStatus, reason: !markets.length ? "No active reserves" : failures.length ? failures.map(m => m.asset + " (" + m.address + "): " + m.gaps.filter(g => g.field === GapField.PriceUSD).map(g => g.reason).join("; ")).join("; ") : null },
    markets,
  };
}
