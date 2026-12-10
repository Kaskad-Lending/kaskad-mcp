import { verifyStoredUsdBase } from "../igra-consumer.js";
import { CONTRACTS, TOKEN_SYMBOLS, TOKENS, DEAD_POOL_ADDRESSES } from "../contracts.js";
import { CHAIN_ID, NETWORK_LABEL, IS_TESTNET, RPC_URL } from "../config.js";
import { getBlockNumber } from "../rpc.js";
import { PoolContract, OracleContract, ERC20Contract } from "../typed-contracts.js";
import { freshIgraUpdates } from "../igra-prices.js";
import { OracleStatus, PriceSource } from "../robinhood-codec.js";
import { ReadGap, ReadStatus, readField, readError, tokenUnits, usdValue } from "../read-state.js";

const RAY_PERCENT = 10n ** 25n;
export interface MarketData {
  asset: string; address: string; status: ReadStatus; gaps: ReadGap[];
  decimals: number | null; supplyAPY: number | null; borrowAPY: number | null;
  totalSupplyTokens: number | null; totalBorrowTokens: number | null;
  liquidityAvailableTokens: number | null; priceUSD: number | null;
  priceSource: PriceSource; priceTimestamp: string | null;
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

export async function getMarkets(): Promise<MarketsResult | MarketsFailure> {
  let blockNumber: number;
  let addresses: string[];
  try {
    blockNumber = await getBlockNumber();
    const active = new Set(Object.values(TOKENS).map(address => address.toLowerCase()));
    addresses = (await pool.getReservesList()).filter(address => active.has(address.toLowerCase()) && !DEAD_POOL_ADDRESSES.has(address.toLowerCase()));
  } catch (error) {
    return { error: "Market enumeration failed before pricing", rpc: RPC_URL, detail: readError(error).reason };
  }
  const fresh = await freshIgraUpdates(addresses);
  const baseCheck = verifyStoredUsdBase().then(() => null, error => readError(error));
  const markets = await Promise.all(addresses.map(async (address): Promise<MarketData> => {
    const gaps: ReadGap[] = [];
    const accepted = fresh.consumerPrices?.get(address.toLowerCase());
    const update = accepted === undefined ? undefined : fresh.updates.get(address.toLowerCase());
    const price = accepted ?? await readField("priceUSD", gaps, async () => {
      const baseError = await baseCheck;
      if (baseError) throw new Error(baseError.reason);
      return readStoredPrice(address);
    });
    const priceUSD = price === null ? null : Number(price) / 1e8;
    const reserve = await readField("reserve", gaps, () => pool.getReserveData(address));
    const decimals = await readField("decimals", gaps, () => readDecimals(address));
    const supplied = reserve === null ? null : await readField("totalSupplyTokens", gaps, () => new ERC20Contract(reserve.aTokenAddress).totalSupply());
    const borrowed = reserve === null ? null : await readField("totalBorrowTokens", gaps, () => new ERC20Contract(reserve.variableDebtTokenAddress).totalSupply());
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
      totalSupplyTokens, totalBorrowTokens, liquidityAvailableTokens, priceUSD,
      priceSource: update ? PriceSource.FreshSigned : price === null ? PriceSource.Unavailable : PriceSource.Stored,
      priceTimestamp: update ? new Date(Number(update.timestamp) * 1000).toISOString() : null,
      signedPriceError: fresh.errors.get(address.toLowerCase()) ?? null,
      totalSupplyUSD: usdValue(totalSupplyTokens, priceUSD), totalBorrowUSD: usdValue(totalBorrowTokens, priceUSD),
      liquidityAvailableUSD: usdValue(liquidityAvailableTokens, priceUSD),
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
    oracle: { status: oracleStatus, reason: !markets.length ? "No active reserves" : failures.length ? failures.map(m => m.asset + " (" + m.address + "): " + m.gaps.filter(g => g.field === "priceUSD").map(g => g.reason).join("; ")).join("; ") : null },
    markets,
  };
}
