import { freshIgraAccountData } from "../igra-consumer.js";
import type { FreshIgraAccount } from "../igra-consumer.js";
import { createIgraProvider, toIgraError } from "../igra-provider.js";
import type { FreshIgraOptions } from "../igra-prices.js";
import { CONTRACTS, TOKEN_SYMBOLS, DEAD_POOL_ADDRESSES, TOKENS } from "../contracts.js";
import { IGRA_ENDPOINTS, IGRA_TIMEOUTS } from "../config.js";
import { PriceContext, SIGNED_PRICES_EXPECTED, getMarkets, readDecimals } from "./getMarkets.js";
import { getUserRewards } from "./getTokenomics.js";
import { CallFailure, safeCall } from "../rpc.js";
import { Interface, isAddress } from "ethers";
import type { Result } from "ethers";
import { PoolContract, ERC20Contract, UserAccountData } from "../typed-contracts.js";
import { PriceSource } from "../robinhood-codec.js";
import { GapField, ReadGap, ReadStatus, boundReason, readError, readField, tokenUnits, usdValue } from "../read-state.js";

const WAD = 10n ** 18n;
const BASE_DECIMALS = 8; // Aave oracle: base currency USD with 8 decimals
const EPOCH_DAYS = 30;
const MAX_SYMBOL_LENGTH = 32;

const STRATEGY = new Interface([
  "function userEpochState(address) view returns (uint256,uint256,uint256,uint64,uint64,uint64,bool,bool)",
  "function supplierUptimeThresholdBps() view returns (uint16)",
  "function borrowerUptimeThresholdBps() view returns (uint16)",
]);

/** Health factor above 1e12; the pool reports uint256 max for an account without debt. */
export enum HealthFactorSentinel {
  Infinite = "∞",
}

interface PositionEntry {
  asset: string;
  address: string;
  supplied: number | null;
  borrowed: number | null;
  suppliedUSD: number | null;
  borrowedUSD: number | null;
  priceSource: PriceSource;
  /** Signing time of a fresh-signed price; null otherwise. */
  priceTimestamp: string | null;
  /** Wall-clock seconds since signing; null unless fresh-signed. */
  priceAgeSeconds: number | null;
  gaps: ReadGap[];
}

/** Account-level values of `getUserAccountData`; every field is null when the account read failed. */
interface AccountSummary {
  totalCollateralUSD: number | null;
  totalDebtUSD: number | null;
  availableBorrowsUSD: number | null;
  healthFactor: number | HealthFactorSentinel | null;
  ltv: number | null;
  liquidationThreshold: number | null;
}

export interface Eligibility {
  isSupplierEligible: boolean | null;
  isBorrowerEligible: boolean | null;
  supplierEligibleSince: string | null;
  borrowerEligibleSince: string | null;
  supplierUptimeThresholdPct: string;
  borrowerUptimeThresholdPct: string;
  currentEpoch: number | null;
  note: string;
}

interface StakingPosition {
  stKSKDVault: string;
  stakedKSKD: number | null;
  note: string;
}

export interface PositionResult extends AccountSummary {
  status: ReadStatus;
  gaps: ReadGap[];
  accountPriceSource: PriceSource;
  address: string;
  avgSupplyAPY: number | null;
  netPositionAPY: number | null;
  netPositionAPYWithEmissions: number | null;
  pendingKSKDRewards: number | null;
  kskdPriceUSD: number | null;
  eligibility: Eligibility;
  positions: PositionEntry[];
  staking: StakingPosition;
}

interface PositionInputError { error: string; details: string }

/** Market rates `aggregatePositionYield` needs; a subset of `MarketData`. */
interface MarketRates { address: string; supplyAPY: number | null; borrowAPY: number | null }

interface PositionYield { avgSupplyAPY: number | null; netPositionAPY: number | null; gaps: ReadGap[] }

/** Convert base-8 Aave value → human USD */
export function baseToUSD(val: bigint): number {
  return Number((val * 1_000_000n) / 10n ** BigInt(BASE_DECIMALS)) / 1_000_000;
}

/** WAD health factor → number truncated to 4 decimals; values above 1e12 are `HealthFactorSentinel.Infinite`. */
export function wadToHF(val: bigint): number | HealthFactorSentinel {
  if (val > 10n ** 30n) return HealthFactorSentinel.Infinite;
  return Math.round(Number((val * 10_000n) / WAD)) / 10_000;
}

const cents = (usd: number): number => Math.round(usd * 100) / 100;

export function summarizeAccount(account: UserAccountData | null): AccountSummary {
  if (account === null) {
    return { totalCollateralUSD: null, totalDebtUSD: null, availableBorrowsUSD: null, healthFactor: null, ltv: null, liquidationThreshold: null };
  }
  return {
    totalCollateralUSD: cents(baseToUSD(account.totalCollateralBase)),
    totalDebtUSD: cents(baseToUSD(account.totalDebtBase)),
    availableBorrowsUSD: cents(baseToUSD(account.availableBorrowsBase)),
    healthFactor: wadToHF(account.healthFactor),
    ltv: Number(account.ltv) / 100,
    liquidationThreshold: Number(account.currentLiquidationThreshold) / 100,
  };
}

/**
 * Supply-weighted APY and net APY over `totalCollateralUSD`, both in percent.
 * A position without market rates or USD values is left out and named in a `positionAPY` gap; both APYs are null when every position is left out.
 */
export function aggregatePositionYield(positions: PositionEntry[], markets: MarketRates[], totalCollateralUSD: number): PositionYield {
  const rates = new Map(markets.map(market => [market.address.toLowerCase(), market]));
  const gaps: ReadGap[] = [];
  const skip = (pos: PositionEntry, why: string) => gaps.push({ field: GapField.PositionAPY, reason: `${pos.asset} (${pos.address}): ${why}` });
  let supplyYieldUSD = 0;
  let borrowCostUSD = 0;
  let suppliedUSD = 0;
  let valued = 0;
  for (const pos of positions) {
    const market = rates.get(pos.address.toLowerCase());
    if (!market) { skip(pos, "no market data"); continue; }
    if (market.supplyAPY === null || market.borrowAPY === null) { skip(pos, "market APY unavailable"); continue; }
    if (pos.suppliedUSD === null || pos.borrowedUSD === null) { skip(pos, "USD value unavailable"); continue; }
    supplyYieldUSD += pos.suppliedUSD * (market.supplyAPY / 100);
    borrowCostUSD += pos.borrowedUSD * (market.borrowAPY / 100);
    suppliedUSD += pos.suppliedUSD;
    valued += 1;
  }
  if (positions.length && !valued) return { avgSupplyAPY: null, netPositionAPY: null, gaps };
  return {
    avgSupplyAPY: suppliedUSD > 0 ? Math.round((supplyYieldUSD / suppliedUSD) * 10000) / 100 : 0,
    netPositionAPY: totalCollateralUSD > 0 ? Math.round(((supplyYieldUSD - borrowCostUSD) / totalCollateralUSD) * 10000) / 100 : 0,
    gaps,
  };
}

const pool = new PoolContract(CONTRACTS.poolProxy);

async function readSymbol(token: string): Promise<string> {
  const symbol = await new ERC20Contract(token).symbol();
  if (typeof symbol !== "string" || !symbol.length || symbol.length > MAX_SYMBOL_LENGTH) throw new Error("Invalid token symbol");
  return symbol;
}

/** One reserve of `user`; null when both balances are known zero. */
async function readPosition(user: string, addr: string, prices: PriceContext): Promise<PositionEntry | null> {
  const gaps: ReadGap[] = [];
  const decimals = await readField(GapField.Decimals, gaps, () => readDecimals(addr));
  const reserve = await readField(GapField.Reserve, gaps, () => pool.getReserveData(addr));
  const suppliedRaw = reserve === null ? null : await readField(GapField.Supplied, gaps, () => new ERC20Contract(reserve.aTokenAddress).balanceOf(user));
  const borrowedRaw = reserve === null ? null : await readField(GapField.Borrowed, gaps, () => new ERC20Contract(reserve.variableDebtTokenAddress).balanceOf(user));
  if (suppliedRaw === 0n && borrowedRaw === 0n && !gaps.length) return null;
  const price = await prices.price(addr, gaps);
  const asset = TOKEN_SYMBOLS[addr.toLowerCase()] ?? await readField(GapField.Symbol, gaps, () => readSymbol(addr)) ?? addr;
  const supplied = tokenUnits(suppliedRaw, decimals);
  const borrowed = tokenUnits(borrowedRaw, decimals);
  return {
    asset, address: addr, supplied, borrowed,
    suppliedUSD: usdValue(supplied, price.priceUSD), borrowedUSD: usdValue(borrowed, price.priceUSD),
    priceSource: price.priceSource, priceTimestamp: price.priceTimestamp, priceAgeSeconds: price.priceAgeSeconds,
    gaps,
  };
}

/** Account data valued with the signed price of every position; otherwise one `<symbol>: <error>` per failed asset. */
async function readSignedAccount(user: string, positions: readonly PositionEntry[], prices: PriceContext, options: FreshIgraOptions): Promise<UserAccountData | string[]> {
  const unsigned = positions.filter(pos => pos.priceSource !== PriceSource.FreshSigned);
  if (unsigned.length) return unsigned.map(pos => `${pos.asset}: ${prices.signedError(pos.address)}`);
  let account: FreshIgraAccount;
  try {
    account = await freshIgraAccountData(prices.fresh, user, options);
  } catch (error) {
    const { reason } = readError(error);
    return positions.length ? positions.map(pos => `${pos.asset}: ${reason}`) : [reason];
  }
  const rejected = positions.flatMap(pos => {
    const error = account.errors.get(pos.address.toLowerCase());
    return error === undefined ? [] : [`${pos.asset}: ${error}`];
  });
  return rejected.length ? rejected : account.accountData;
}

/** Signed account read on Igra Mainnet; the stored one, after a `signedAccountData` gap, when it fails or elsewhere. */
async function readAccount(
  user: string, positions: readonly PositionEntry[], prices: PriceContext, options: FreshIgraOptions, gaps: ReadGap[]
): Promise<{ data: UserAccountData | null; source: PriceSource }> {
  if (SIGNED_PRICES_EXPECTED) {
    const signed = await readSignedAccount(user, positions, prices, options);
    if (!Array.isArray(signed)) return { data: signed, source: PriceSource.FreshSigned };
    gaps.push({ field: GapField.SignedAccountData, reason: boundReason(signed.join("; ")) });
  }
  const data = await readField(GapField.AccountData, gaps, async () => {
    await prices.checkStoredBase();
    return pool.getUserAccountData(user);
  });
  return { data, source: data === null ? PriceSource.Unavailable : PriceSource.Stored };
}

async function readPositionYield(
  positions: PositionEntry[], collateralUSD: number | null, markets: () => ReturnType<typeof getMarkets>, gaps: ReadGap[]
): Promise<{ avgSupplyAPY: number | null; netPositionAPY: number | null }> {
  const unavailable = { avgSupplyAPY: null, netPositionAPY: null };
  if (collateralUSD === null) {
    gaps.push({ field: GapField.PositionAPY, reason: "Account valuation unavailable" });
    return unavailable;
  }
  const result = await readField(GapField.PositionAPY, gaps, markets);
  if (result === null) return unavailable;
  if ("error" in result) {
    gaps.push({ field: GapField.PositionAPY, reason: boundReason(`Markets unavailable: ${result.error} (${result.detail})`) });
    return unavailable;
  }
  const yieldResult = aggregatePositionYield(positions, result.markets, collateralUSD);
  gaps.push(...yieldResult.gaps);
  return { avgSupplyAPY: yieldResult.avgSupplyAPY, netPositionAPY: yieldResult.netPositionAPY };
}

/** Accrued KSKD, its stored-oracle price and the net APY including emissions. A missing price is a gap only when rewards are not known zero. */
async function readEmissions(user: string, prices: PriceContext, netPositionAPY: number | null, collateralUSD: number | null, gaps: ReadGap[]) {
  const accrued = await readField(GapField.EmissionAPY, gaps, async () => {
    const rewards = await getUserRewards({ address: user });
    if ("error" in rewards) throw new Error(`Rewards unavailable: ${rewards.error}${"detail" in rewards ? ` (${rewards.detail})` : ""}`);
    const value = rewards.accruedKSKD;
    if (!Number.isFinite(value) || value < 0) throw new Error("Invalid accrued rewards");
    return value;
  });
  const priceGaps: ReadGap[] = [];
  const kskdPriceRaw = await readField(GapField.EmissionAPY, priceGaps, () => prices.stored(TOKENS.KSKD));
  if (accrued !== 0) gaps.push(...priceGaps.map(gap => ({ ...gap, reason: boundReason("KSKD price: " + gap.reason) })));
  const kskdPriceUSD = kskdPriceRaw === null ? null : Number(kskdPriceRaw) / 1e8;

  let netPositionAPYWithEmissions: number | null = null;
  if (netPositionAPY !== null && accrued === 0) netPositionAPYWithEmissions = netPositionAPY;
  if (netPositionAPY !== null && accrued !== null && accrued > 0 && kskdPriceUSD !== null && collateralUSD !== null) {
    if (collateralUSD <= 0) gaps.push({ field: GapField.EmissionAPY, reason: "Emission APY denominator is zero" });
    else {
      const annualizedEmissionUSD = accrued * kskdPriceUSD * (365 / EPOCH_DAYS);
      netPositionAPYWithEmissions = Math.round((netPositionAPY + annualizedEmissionUSD / collateralUSD * 100) * 100) / 100;
    }
  }
  return { pendingKSKDRewards: accrued, kskdPriceUSD, netPositionAPYWithEmissions };
}

const NO_ELIGIBILITY: Eligibility = {
  isSupplierEligible: null,
  isBorrowerEligible: null,
  supplierEligibleSince: null,
  borrowerEligibleSince: null,
  supplierUptimeThresholdPct: "n/a",
  borrowerUptimeThresholdPct: "n/a",
  currentEpoch: null,
  note: "Eligibility unavailable",
};

function describeEligibility(state: Result, supplierThresholdBps: unknown, borrowerThresholdBps: unknown): Eligibility {
  const currentEpoch = Number(state[0]);
  const supplierSince = Number(state[3]);
  const borrowerSince = Number(state[4]);
  const isSupplierEligible = Boolean(state[6]);
  const isBorrowerEligible = Boolean(state[7]);
  return {
    isSupplierEligible,
    isBorrowerEligible,
    supplierEligibleSince: supplierSince > 0 ? new Date(supplierSince * 1000).toISOString() : null,
    borrowerEligibleSince: borrowerSince > 0 ? new Date(borrowerSince * 1000).toISOString() : null,
    supplierUptimeThresholdPct: `${(Number(supplierThresholdBps) / 100).toFixed(1)}%`,
    borrowerUptimeThresholdPct: `${(Number(borrowerThresholdBps) / 100).toFixed(1)}%`,
    currentEpoch,
    note: `Epoch ${currentEpoch}: supplier ${isSupplierEligible ? "✓ eligible" : "✗ not eligible"} | borrower ${isBorrowerEligible ? "✓ eligible" : "✗ not eligible"}. Eligibility gates KSKD emission rewards each epoch.`,
  };
}

/** Supplier/borrower KSKD emission eligibility from KaskadStrategy, at the signed read's block when there is one. */
async function readEligibility(user: string, prices: PriceContext, options: FreshIgraOptions, gaps: ReadGap[]): Promise<Eligibility> {
  const { endpoints = IGRA_ENDPOINTS, timeouts = IGRA_TIMEOUTS } = options;
  const provider = createIgraProvider(endpoints.rpcUrl, timeouts.rpcMs);
  const blockTag = prices.fresh.blockNumber ?? "latest";
  const read = async (name: string, args: readonly unknown[] = []): Promise<Result> => {
    const data = await provider.call({ to: CONTRACTS.kaskadStrategy, data: STRATEGY.encodeFunctionData(name, args), blockTag });
    return STRATEGY.decodeFunctionResult(name, data);
  };
  try {
    const eligibility = await readField(GapField.Eligibility, gaps, async () => {
      try {
        const [state, supplier, borrower] = await Promise.all([
          read("userEpochState", [user]),
          read("supplierUptimeThresholdBps"),
          read("borrowerUptimeThresholdBps"),
        ]);
        return describeEligibility(state, supplier[0], borrower[0]);
      } catch (error) {
        throw toIgraError(error);
      }
    });
    return eligibility ?? NO_ELIGIBILITY;
  } finally {
    provider.destroy();
  }
}

/** Position of `userAddress`; every price-dependent value of one call comes from one signed price read. */
export async function getPosition(
  userAddress: string,
  options: FreshIgraOptions = {}
): Promise<PositionResult | PositionInputError | CallFailure> {
  if (!isAddress(userAddress)) {
    return { error: "Invalid Ethereum address", details: userAddress };
  }

  return safeCall(async (): Promise<PositionResult> => {
    const addresses = await pool.getReservesList();
    const activeAddresses = addresses.filter(a => !DEAD_POOL_ADDRESSES.has(a.toLowerCase()));
    const prices = await PriceContext.read(activeAddresses, options);
    const positions: PositionEntry[] = [];
    for (const addr of activeAddresses) {
      const position = await readPosition(userAddress, addr, prices);
      if (position) positions.push(position);
    }

    const gaps: ReadGap[] = [];
    const account = await readAccount(userAddress, positions, prices, options, gaps);
    const stakedKSKD = await readField(GapField.StakedKSKD, gaps, async () => {
      const shares = await new ERC20Contract(CONTRACTS.stKSKDVault).balanceOf(userAddress);
      return Math.round(Number((shares * 1_000_000n) / WAD)) / 1_000_000;
    });

    const collateralUSD = account.data === null ? null : baseToUSD(account.data.totalCollateralBase);
    const { avgSupplyAPY, netPositionAPY } = await readPositionYield(positions, collateralUSD, () => getMarkets({ ...options, prices }), gaps);
    const emissions = await readEmissions(userAddress, prices, netPositionAPY, collateralUSD, gaps);
    const eligibility = await readEligibility(userAddress, prices, options, gaps);

    return {
      status: gaps.length || positions.some(p => p.gaps.length) ? ReadStatus.Partial : ReadStatus.Available,
      gaps,
      accountPriceSource: account.source,
      address: userAddress,
      ...summarizeAccount(account.data),
      avgSupplyAPY,
      netPositionAPY,
      netPositionAPYWithEmissions: emissions.netPositionAPYWithEmissions,
      pendingKSKDRewards: emissions.pendingKSKDRewards,
      kskdPriceUSD: emissions.kskdPriceUSD,
      eligibility,
      positions,
      staking: {
        stKSKDVault: CONTRACTS.stKSKDVault,
        stakedKSKD,
        note: "stKSKD grants governance eligibility (isEligibleBorrower/isEligibleSupplier). Use stake()/unstake() to manage.",
      },
    };
  });
}
