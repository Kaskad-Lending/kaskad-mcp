import { verifyStoredUsdBase } from "../igra-consumer.js";
import { CONTRACTS, TOKEN_SYMBOLS, DEAD_POOL_ADDRESSES, TOKENS } from "../contracts.js";
import { CHAIN_ID, RPC_URL } from "../config.js";
import { getMarkets } from "./getMarkets.js";
import { getUserRewards } from "./getTokenomics.js";
import { safeCall } from "../rpc.js";
import { ethers, isAddress } from "ethers";
import { PoolContract, OracleContract, ERC20Contract } from "../typed-contracts.js";

import { freshIgraUpdates } from "../igra-prices.js";
import { ReadGap, readField, tokenUnits, usdValue } from "../read-state.js";

const WAD = 10n ** 18n;
const BASE_DECIMALS = 8; // Aave oracle: base currency USD with 8 decimals

const FRESH_WRAPPER_ABI = ["error ResultData(bytes data)", "function getUserAccountData((bytes32 assetId,uint256 price,uint256 timestamp,uint8 numSources,bytes32 sourcesHash,bytes signature)[] prices,address provider,address user)"];
function freshRevertData(error: unknown): string | null {
  const e = error as { data?: unknown; info?: { error?: { data?: unknown } } };
  return typeof e?.data === "string" ? e.data : typeof e?.info?.error?.data === "string" ? e.info.error.data : null;
}
async function freshIgraAccountData(user: string, addresses: string[]) {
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


interface PositionEntry {
  asset: string;
  address: string;
  supplied: number | null;
  borrowed: number | null;
  suppliedUSD: number | null;
  borrowedUSD: number | null;
  gaps: ReadGap[];
}

interface PositionResult {
  status: "available" | "partial";
  gaps: ReadGap[];
  accountPriceSource: "fresh-signed" | "stored" | "unavailable";
  address: string;
  totalCollateralUSD: number | null;
  totalDebtUSD: number | null;
  availableBorrowsUSD: number | null;
  healthFactor: number | string | null;
  ltv: number | null;
  liquidationThreshold: number | null;
  avgSupplyAPY: number | null;
  netPositionAPY: number | null;
  netPositionAPYWithEmissions: number | null;
  pendingKSKDRewards: number | null;
  kskdPriceUSD: number | null;
  eligibility: {
    isSupplierEligible: boolean | null;
    isBorrowerEligible: boolean | null;
    supplierEligibleSince: string | null;
    borrowerEligibleSince: string | null;
    supplierUptimeThresholdPct: string;
    borrowerUptimeThresholdPct: string;
    currentEpoch: number | null;
    note: string;
  };
  positions: PositionEntry[];
}

/** Convert base-8 Aave value → human USD */
export function baseToUSD(val: bigint): number {
  return Number((val * 1_000_000n) / 10n ** BigInt(BASE_DECIMALS)) / 1_000_000;
}

/** Convert WAD healthFactor → number (capped at 999 for "infinite") */
export function wadToHF(val: bigint): number | string {
  if (val === 0n) return "N/A";
  if (val > 10n ** 30n) return "∞";
  return Math.round(Number((val * 10_000n) / WAD)) / 10_000;
}

const pool = new PoolContract(CONTRACTS.poolProxy);
const oracle = new OracleContract(CONTRACTS.priceOracle);

export async function getPosition(
  userAddress: string
): Promise<PositionResult | { error: string; details?: string; rpc?: string }> {
  if (!isAddress(userAddress)) {
    return { error: "Invalid Ethereum address", details: userAddress };
  }

  return safeCall(async () => {
    const addresses = await pool.getReservesList();
    const gaps: ReadGap[] = [];
    const activeAddresses = addresses.filter(a => !DEAD_POOL_ADDRESSES.has(a.toLowerCase()));
    const fresh = CHAIN_ID === 38833
      ? await readField("signedAccountData", gaps, () => freshIgraAccountData(userAddress, activeAddresses)) : null;
    const accountData = fresh?.accountData ?? await readField("accountData", gaps, async () => { await verifyStoredUsdBase(); return pool.getUserAccountData(userAddress); });
    const positions: PositionEntry[] = [];
    for (const addr of activeAddresses) {
      const assetGaps: ReadGap[] = [];
      const token = new ERC20Contract(addr);
      const decimals = await readField("decimals", assetGaps, async () => {
        const value = await token.decimals();
        if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error("Invalid decimals");
        return value;
      });
      const reserve = await readField("reserve", assetGaps, () => pool.getReserveData(addr));
      const suppliedRaw = reserve === null ? null : await readField("supplied", assetGaps, () => new ERC20Contract(reserve.aTokenAddress).balanceOf(userAddress));
      const borrowedRaw = reserve === null ? null : await readField("borrowed", assetGaps, () => new ERC20Contract(reserve.variableDebtTokenAddress).balanceOf(userAddress));
      if (suppliedRaw === 0n && borrowedRaw === 0n && !assetGaps.length) continue;
      const price = fresh?.prices.get(addr.toLowerCase()) ?? await readField("priceUSD", assetGaps, async () => {
        await verifyStoredUsdBase();
        const value = await oracle.getAssetPrice(addr);
        if (value <= 0n) throw new Error("Non-positive oracle price");
        return value;
      });
      const supplied = tokenUnits(suppliedRaw, decimals);
      const borrowed = tokenUnits(borrowedRaw, decimals);
      const priceUSD = price === null ? null : Number(price) / 1e8;
      positions.push({ asset: TOKEN_SYMBOLS[addr.toLowerCase()] ?? addr, address: addr,
        supplied, borrowed, suppliedUSD: usdValue(supplied, priceUSD), borrowedUSD: usdValue(borrowed, priceUSD), gaps: assetGaps });
    }

    // Read stKSKD vault position
    const stKSKDToken = new ERC20Contract(CONTRACTS.stKSKDVault);
    let stakedKSKD: number | null = null;
    try {
      const stShares = await stKSKDToken.balanceOf(userAddress);
      stakedKSKD = Math.round(Number((stShares * 1_000_000n) / WAD)) / 1_000_000;
    } catch (error) { gaps.push({ field: "stakedKSKD", reason: String(error) }); }

    // Compute APY metrics
    let netPositionAPY: number | null = null;
    let avgSupplyAPY: number | null = null;
    try {
      if (!accountData) throw new Error("Account valuation unavailable");
      const marketsData = await getMarkets();
      if ("error" in marketsData) throw new Error("markets unavailable");
      const marketMap: Record<string, { supplyAPY: number | null; borrowAPY: number | null }> = {};
      marketsData.markets.forEach((mk) => {
        marketMap[mk.asset.toUpperCase()] = mk;
      });

      let totalSupplyYieldUSD = 0;
      let totalBorrowCostUSD = 0;
      let totalSuppliedUSD = 0;
      const totalCollateralUSD = baseToUSD(accountData.totalCollateralBase);

      for (const pos of positions) {
        const mk = marketMap[pos.asset?.toUpperCase()];
        if (!mk || mk.supplyAPY === null || mk.borrowAPY === null || pos.suppliedUSD === null || pos.borrowedUSD === null) throw new Error("Incomplete position yield inputs");
        totalSupplyYieldUSD += pos.suppliedUSD * (mk.supplyAPY / 100);
        totalBorrowCostUSD += pos.borrowedUSD * (mk.borrowAPY / 100);
        totalSuppliedUSD += pos.suppliedUSD;
      }

      avgSupplyAPY = totalSuppliedUSD > 0
        ? Math.round((totalSupplyYieldUSD / totalSuppliedUSD) * 10000) / 100
        : 0;

      if (totalCollateralUSD === 0) netPositionAPY = 0;
      if (totalCollateralUSD > 0) {
        netPositionAPY = Math.round(((totalSupplyYieldUSD - totalBorrowCostUSD) / totalCollateralUSD) * 10000) / 100;
      }
    } catch (error) { gaps.push({ field: "positionAPY", reason: String(error) }); }

    // Emission APY: annualize pending KSKD rewards using live oracle price
    let pendingKSKDRewards: number | null = null;
    let kskdPriceUSD: number | null = null;
    let netPositionAPYWithEmissions: number | null = null;
    try {
      const oracle = new OracleContract(CONTRACTS.priceOracle);
      if (!accountData || netPositionAPY === null) throw new Error("Account yield unavailable");
      const rewardsData = await getUserRewards({ address: userAddress });
      if ("error" in rewardsData) throw new Error("Rewards unavailable: " + rewardsData.error);
      const accrued = rewardsData.accruedKSKD;
      if (typeof accrued !== "number" || !Number.isFinite(accrued) || accrued < 0) throw new Error("Invalid accrued rewards");
      pendingKSKDRewards = accrued;
      if (accrued === 0) {
        // Known zero rewards require no reward-token price; preserve the base yield.
        netPositionAPYWithEmissions = netPositionAPY;
      } else {
        await verifyStoredUsdBase();
        const kskdPriceRaw = await oracle.getAssetPrice(TOKENS.KSKD);
        if (kskdPriceRaw <= 0n) throw new Error("Invalid KSKD price");
        kskdPriceUSD = Number(kskdPriceRaw) / 1e8;
        const annualizedEmissionUSD = accrued * kskdPriceUSD * (365 / 30);
        const collateral = baseToUSD(accountData.totalCollateralBase);
        if (collateral <= 0) throw new Error("Emission APY denominator is zero");
        netPositionAPYWithEmissions = Math.round((netPositionAPY + annualizedEmissionUSD / collateral * 100) * 100) / 100;
      }
    } catch (error) { gaps.push({ field: "emissionAPY", reason: String(error) }); }

    // Eligibility: read live supplier/borrower KSKD emission eligibility from KaskadStrategy
    let eligibility: {
      isSupplierEligible: boolean | null;
      isBorrowerEligible: boolean | null;
      supplierEligibleSince: string | null;
      borrowerEligibleSince: string | null;
      supplierUptimeThresholdPct: string;
      borrowerUptimeThresholdPct: string;
      currentEpoch: number | null;
      note: string;
    } = {
      isSupplierEligible: null,
      isBorrowerEligible: null,
      supplierEligibleSince: null,
      borrowerEligibleSince: null,
      supplierUptimeThresholdPct: "n/a",
      borrowerUptimeThresholdPct: "n/a",
      currentEpoch: null,
      note: "Eligibility unavailable",
    };
    const eligibilityProvider = new ethers.JsonRpcProvider(RPC_URL);
    try {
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
      const state = await strategy.userEpochState(userAddress);
      const currentEpoch = Number(state[0]);
      const supplierSince = Number(state[3]);
      const borrowerSince = Number(state[4]);
      const isSupplierEligible = Boolean(state[6]);
      const isBorrowerEligible = Boolean(state[7]);
      const supThresh = await strategy.supplierUptimeThresholdBps();
      const borThresh = await strategy.borrowerUptimeThresholdBps();

      eligibility = {
        isSupplierEligible,
        isBorrowerEligible,
        supplierEligibleSince: supplierSince > 0 ? new Date(supplierSince * 1000).toISOString() : null,
        borrowerEligibleSince: borrowerSince > 0 ? new Date(borrowerSince * 1000).toISOString() : null,
        supplierUptimeThresholdPct: `${(Number(supThresh) / 100).toFixed(1)}%`,
        borrowerUptimeThresholdPct: `${(Number(borThresh) / 100).toFixed(1)}%`,
        currentEpoch,
        note: `Epoch ${currentEpoch}: supplier ${isSupplierEligible ? "✓ eligible" : "✗ not eligible"} | borrower ${isBorrowerEligible ? "✓ eligible" : "✗ not eligible"}. Eligibility gates KSKD emission rewards each epoch.`,
      };
    } catch (error) { gaps.push({ field: "eligibility", reason: String(error) }); }
    finally { eligibilityProvider.destroy(); }

    return {
      status: gaps.length || positions.some(p => p.gaps.length) ? "partial" : "available",
      gaps,
      accountPriceSource: fresh ? "fresh-signed" : accountData ? "stored" : "unavailable",
      address: userAddress,
      totalCollateralUSD: accountData ? Math.round(baseToUSD(accountData.totalCollateralBase) * 100) / 100 : null,
      totalDebtUSD: accountData ? Math.round(baseToUSD(accountData.totalDebtBase) * 100) / 100 : null,
      availableBorrowsUSD: accountData ? Math.round(baseToUSD(accountData.availableBorrowsBase) * 100) / 100 : null,
      healthFactor: accountData ? wadToHF(accountData.healthFactor) : null,
      ltv: accountData ? Number(accountData.ltv) / 100 : null,
      liquidationThreshold: accountData ? Number(accountData.currentLiquidationThreshold) / 100 : null,
      avgSupplyAPY,
      netPositionAPY,
      netPositionAPYWithEmissions,
      pendingKSKDRewards,
      kskdPriceUSD,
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
