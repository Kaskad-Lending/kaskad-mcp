import { verifyStoredUsdBase } from "../igra-consumer.js";
import { CONTRACTS, TOKEN_SYMBOLS, DEAD_POOL_ADDRESSES, TOKENS } from "../contracts.js";
import { CHAIN_ID, RPC_URL } from "../config.js";
import { getMarkets, readDecimals, readStoredPrice } from "./getMarkets.js";
import { getUserRewards } from "./getTokenomics.js";
import { CallFailure, safeCall } from "../rpc.js";
import { ethers, isAddress } from "ethers";
import { PoolContract, ERC20Contract, UserAccountData } from "../typed-contracts.js";
import { PriceSource } from "../robinhood-codec.js";

import { freshIgraUpdates } from "../igra-prices.js";
import { ReadGap, ReadStatus, readField, tokenUnits, usdValue } from "../read-state.js";

const WAD = 10n ** 18n;
const BASE_DECIMALS = 8; // Aave oracle: base currency USD with 8 decimals
const EPOCH_DAYS = 30;
const MAX_SYMBOL_LENGTH = 32;

const FRESH_WRAPPER_ABI = ["error ResultData(bytes data)", "function getUserAccountData((bytes32 assetId,uint256 price,uint256 timestamp,uint8 numSources,bytes32 sourcesHash,bytes signature)[] prices,address provider,address user)"];
function freshRevertData(error: unknown): string | null {
  const e = error as { data?: unknown; info?: { error?: { data?: unknown } } };
  return typeof e?.data === "string" ? e.data : typeof e?.info?.error?.data === "string" ? e.info.error.data : null;
}
async function freshIgraAccountData(user: string, addresses: string[]): Promise<{ accountData: UserAccountData; prices: Map<string, bigint> }> {
  const fresh = await freshIgraUpdates(addresses);
  const updates = [...fresh.updates.values()];
  if (updates.length !== addresses.length || fresh.consumerPrices.size !== addresses.length) throw new Error("Fresh signed Igra prices unavailable for one or more reserves");
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const iface = new ethers.Interface(FRESH_WRAPPER_ABI);
  const call = iface.encodeFunctionData("getUserAccountData", [updates.map((u) => [u.assetId, u.price, u.timestamp, u.numSources, u.sourcesHash, u.signature]), CONTRACTS.poolAddressesProvider, user]);
  let values: bigint[];
  try {
    await provider.call({ to: CONTRACTS.uiDataProviderWrapper, data: call });
    throw new Error("Igra wrapper returned normally instead of ResultData");
  } catch (error) {
    const raw = freshRevertData(error);
    if (!raw) throw error;
    const parsed = iface.parseError(raw);
    if (!parsed || parsed.name !== "ResultData") {
      throw new Error("Igra wrapper price read failed: " + raw.slice(0, 10));
    }
    values = ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint256", "uint256", "uint256", "uint256", "uint256", "uint256"],
      String(parsed.args[0]),
    ) as unknown as bigint[];
  } finally {
    provider.destroy();
  }
  return {
    accountData: {
      totalCollateralBase: values[0], totalDebtBase: values[1], availableBorrowsBase: values[2],
      currentLiquidationThreshold: values[3], ltv: values[4], healthFactor: values[5],
    },
    prices: fresh.consumerPrices,
  };
}

/** Health factor of an account without debt; the pool reports uint256 max for it. */
export enum HealthFactorSentinel {
  Infinite = "∞",
}

export interface PositionEntry {
  asset: string;
  address: string;
  supplied: number | null;
  borrowed: number | null;
  suppliedUSD: number | null;
  borrowedUSD: number | null;
  gaps: ReadGap[];
}

/** Account-level values of `getUserAccountData`; every field is null when the account read failed. */
export interface AccountSummary {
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

export interface StakingPosition {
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

export interface PositionInputError { error: string; details: string }

/** Market rates `aggregatePositionYield` needs; a subset of `MarketData`. */
export interface MarketRates { address: string; supplyAPY: number | null; borrowAPY: number | null }

export interface PositionYield { avgSupplyAPY: number; netPositionAPY: number; gaps: ReadGap[] }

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
 * A position without market rates or USD values is left out and named in a `positionAPY` gap.
 */
export function aggregatePositionYield(positions: PositionEntry[], markets: MarketRates[], totalCollateralUSD: number): PositionYield {
  const rates = new Map(markets.map(market => [market.address.toLowerCase(), market]));
  const gaps: ReadGap[] = [];
  const skip = (pos: PositionEntry, why: string) => gaps.push({ field: "positionAPY", reason: `${pos.asset} (${pos.address}): ${why}` });
  let supplyYieldUSD = 0;
  let borrowCostUSD = 0;
  let suppliedUSD = 0;
  for (const pos of positions) {
    const market = rates.get(pos.address.toLowerCase());
    if (!market) { skip(pos, "no market data"); continue; }
    if (market.supplyAPY === null || market.borrowAPY === null) { skip(pos, "market APY unavailable"); continue; }
    if (pos.suppliedUSD === null || pos.borrowedUSD === null) { skip(pos, "USD value unavailable"); continue; }
    supplyYieldUSD += pos.suppliedUSD * (market.supplyAPY / 100);
    borrowCostUSD += pos.borrowedUSD * (market.borrowAPY / 100);
    suppliedUSD += pos.suppliedUSD;
  }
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

/** One reserve of `user`; null when both balances are known zero. Prices come from `freshPrices` or the stored oracle. */
async function readPosition(user: string, addr: string, freshPrices: Map<string, bigint> | null): Promise<PositionEntry | null> {
  const gaps: ReadGap[] = [];
  const decimals = await readField("decimals", gaps, () => readDecimals(addr));
  const reserve = await readField("reserve", gaps, () => pool.getReserveData(addr));
  const suppliedRaw = reserve === null ? null : await readField("supplied", gaps, () => new ERC20Contract(reserve.aTokenAddress).balanceOf(user));
  const borrowedRaw = reserve === null ? null : await readField("borrowed", gaps, () => new ERC20Contract(reserve.variableDebtTokenAddress).balanceOf(user));
  if (suppliedRaw === 0n && borrowedRaw === 0n && !gaps.length) return null;
  const price = freshPrices?.get(addr.toLowerCase()) ?? await readField("priceUSD", gaps, async () => {
    await verifyStoredUsdBase();
    return readStoredPrice(addr);
  });
  const asset = TOKEN_SYMBOLS[addr.toLowerCase()] ?? await readField("symbol", gaps, () => readSymbol(addr)) ?? addr;
  const supplied = tokenUnits(suppliedRaw, decimals);
  const borrowed = tokenUnits(borrowedRaw, decimals);
  const priceUSD = price === null ? null : Number(price) / 1e8;
  return { asset, address: addr, supplied, borrowed, suppliedUSD: usdValue(supplied, priceUSD), borrowedUSD: usdValue(borrowed, priceUSD), gaps };
}

async function readPositionYield(positions: PositionEntry[], collateralUSD: number | null, gaps: ReadGap[]): Promise<{ avgSupplyAPY: number | null; netPositionAPY: number | null }> {
  const unavailable = { avgSupplyAPY: null, netPositionAPY: null };
  if (collateralUSD === null) {
    gaps.push({ field: "positionAPY", reason: "Account valuation unavailable" });
    return unavailable;
  }
  const markets = await readField("positionAPY", gaps, getMarkets);
  if (markets === null) return unavailable;
  if ("error" in markets) {
    gaps.push({ field: "positionAPY", reason: `Markets unavailable: ${markets.error} (${markets.detail})` });
    return unavailable;
  }
  const result = aggregatePositionYield(positions, markets.markets, collateralUSD);
  gaps.push(...result.gaps);
  return { avgSupplyAPY: result.avgSupplyAPY, netPositionAPY: result.netPositionAPY };
}

/** Accrued KSKD, its stored-oracle price and the net APY including emissions. A missing price is a gap only when rewards are not known zero. */
async function readEmissions(user: string, netPositionAPY: number | null, collateralUSD: number | null, gaps: ReadGap[]) {
  const accrued = await readField("emissionAPY", gaps, async () => {
    const rewards = await getUserRewards({ address: user });
    if ("error" in rewards) throw new Error(`Rewards unavailable: ${rewards.error}${"detail" in rewards ? ` (${rewards.detail})` : ""}`);
    const value = rewards.accruedKSKD;
    if (!Number.isFinite(value) || value < 0) throw new Error("Invalid accrued rewards");
    return value;
  });
  const priceGaps: ReadGap[] = [];
  const kskdPriceRaw = await readField("emissionAPY", priceGaps, async () => {
    await verifyStoredUsdBase();
    return readStoredPrice(TOKENS.KSKD);
  });
  if (accrued !== 0) gaps.push(...priceGaps.map(gap => ({ ...gap, reason: "KSKD price: " + gap.reason })));
  const kskdPriceUSD = kskdPriceRaw === null ? null : Number(kskdPriceRaw) / 1e8;

  let netPositionAPYWithEmissions: number | null = null;
  if (netPositionAPY !== null && accrued === 0) netPositionAPYWithEmissions = netPositionAPY;
  if (netPositionAPY !== null && accrued !== null && accrued > 0 && kskdPriceUSD !== null && collateralUSD !== null) {
    if (collateralUSD <= 0) gaps.push({ field: "emissionAPY", reason: "Emission APY denominator is zero" });
    else {
      const annualizedEmissionUSD = accrued * kskdPriceUSD * (365 / EPOCH_DAYS);
      netPositionAPYWithEmissions = Math.round((netPositionAPY + annualizedEmissionUSD / collateralUSD * 100) * 100) / 100;
    }
  }
  return { pendingKSKDRewards: accrued, kskdPriceUSD, netPositionAPYWithEmissions };
}

/** Supplier/borrower KSKD emission eligibility from KaskadStrategy. */
async function readEligibility(user: string, gaps: ReadGap[]): Promise<Eligibility> {
  const eligibilityProvider = new ethers.JsonRpcProvider(RPC_URL);
  try {
    const eligibility = await readField("eligibility", gaps, async (): Promise<Eligibility> => {
      const strategy = new ethers.Contract(
        CONTRACTS.kaskadStrategy,
        [
          "function isEligibleSupplier(address,uint256) view returns (bool)",
          "function isEligibleBorrower(address,uint256) view returns (bool)",
          "function userEpochState(address) view returns (uint256,uint256,uint256,uint64,uint64,uint64,bool,bool)",
          "function supplierUptimeThresholdBps() view returns (uint16)",
          "function borrowerUptimeThresholdBps() view returns (uint16)",
        ],
        eligibilityProvider
      );
      const state = await strategy.userEpochState(user);
      const currentEpoch = Number(state[0]);
      const supplierSince = Number(state[3]);
      const borrowerSince = Number(state[4]);
      const isSupplierEligible = Boolean(state[6]);
      const isBorrowerEligible = Boolean(state[7]);
      const supThresh = await strategy.supplierUptimeThresholdBps();
      const borThresh = await strategy.borrowerUptimeThresholdBps();
      return {
        isSupplierEligible,
        isBorrowerEligible,
        supplierEligibleSince: supplierSince > 0 ? new Date(supplierSince * 1000).toISOString() : null,
        borrowerEligibleSince: borrowerSince > 0 ? new Date(borrowerSince * 1000).toISOString() : null,
        supplierUptimeThresholdPct: `${(Number(supThresh) / 100).toFixed(1)}%`,
        borrowerUptimeThresholdPct: `${(Number(borThresh) / 100).toFixed(1)}%`,
        currentEpoch,
        note: `Epoch ${currentEpoch}: supplier ${isSupplierEligible ? "✓ eligible" : "✗ not eligible"} | borrower ${isBorrowerEligible ? "✓ eligible" : "✗ not eligible"}. Eligibility gates KSKD emission rewards each epoch.`,
      };
    });
    return eligibility ?? {
      isSupplierEligible: null,
      isBorrowerEligible: null,
      supplierEligibleSince: null,
      borrowerEligibleSince: null,
      supplierUptimeThresholdPct: "n/a",
      borrowerUptimeThresholdPct: "n/a",
      currentEpoch: null,
      note: "Eligibility unavailable",
    };
  } finally {
    eligibilityProvider.destroy();
  }
}

export async function getPosition(
  userAddress: string
): Promise<PositionResult | PositionInputError | CallFailure> {
  if (!isAddress(userAddress)) {
    return { error: "Invalid Ethereum address", details: userAddress };
  }

  return safeCall(async (): Promise<PositionResult> => {
    const addresses = await pool.getReservesList();
    const gaps: ReadGap[] = [];
    const activeAddresses = addresses.filter(a => !DEAD_POOL_ADDRESSES.has(a.toLowerCase()));
    const fresh = CHAIN_ID === 38833
      ? await readField("signedAccountData", gaps, () => freshIgraAccountData(userAddress, activeAddresses)) : null;
    const accountData = fresh?.accountData ?? await readField("accountData", gaps, async () => { await verifyStoredUsdBase(); return pool.getUserAccountData(userAddress); });
    const positions: PositionEntry[] = [];
    for (const addr of activeAddresses) {
      const position = await readPosition(userAddress, addr, fresh?.prices ?? null);
      if (position) positions.push(position);
    }

    const stakedKSKD = await readField("stakedKSKD", gaps, async () => {
      const shares = await new ERC20Contract(CONTRACTS.stKSKDVault).balanceOf(userAddress);
      return Math.round(Number((shares * 1_000_000n) / WAD)) / 1_000_000;
    });

    const collateralUSD = accountData === null ? null : baseToUSD(accountData.totalCollateralBase);
    const { avgSupplyAPY, netPositionAPY } = await readPositionYield(positions, collateralUSD, gaps);
    const emissions = await readEmissions(userAddress, netPositionAPY, collateralUSD, gaps);
    const eligibility = await readEligibility(userAddress, gaps);

    return {
      status: gaps.length || positions.some(p => p.gaps.length) ? ReadStatus.Partial : ReadStatus.Available,
      gaps,
      accountPriceSource: fresh ? PriceSource.FreshSigned : accountData ? PriceSource.Stored : PriceSource.Unavailable,
      address: userAddress,
      ...summarizeAccount(accountData),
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
