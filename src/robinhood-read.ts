import { ethers, isAddress } from "ethers";
import { createRobinhoodProvider, ROBINHOOD_CHAIN_ID, ROBINHOOD_CONTRACTS, ROBINHOOD_EXPLORER_URL, ROBINHOOD_READ_ONLY_TOOLS, ROBINHOOD_RPC_URL, ROBINHOOD_TOKEN_BY_ADDRESS, ROBINHOOD_TOKENS } from "./robinhood-config.js";
const POOL_ABI = ["function getReservesList() view returns (address[])", "function getReserveData(address) view returns ((uint256 data) configuration,uint128 liquidityIndex,uint128 currentLiquidityRate,uint128 variableBorrowIndex,uint128 currentVariableBorrowRate,uint128 currentStableBorrowRate,uint40 lastUpdateTimestamp,uint16 id,address aTokenAddress,address stableDebtTokenAddress,address variableDebtTokenAddress,address interestRateStrategyAddress,uint128 accruedToTreasury,uint128 unbacked,uint128 isolationModeTotalDebt)", "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)"];
const ORACLE_ABI = [
  "function getAssetsPrices(address[]) view returns (uint256[])",
  "function getAssetPrice(address) view returns (uint256)",
];
const ERC20_ABI = ["function decimals() view returns(uint8)", "function totalSupply() view returns(uint256)", "function balanceOf(address) view returns(uint256)"];
const NUNTIUS_ORACLE_ABI = ["function validSigner(address) view returns(bool)", "function updatePrice(bytes32,uint256,uint256,uint8,bytes32,bytes)"];
const AGGREGATOR_ABI = ["function assetId() view returns(bytes32)"];
const WRAPPER_ABI = ["error ResultData(bytes data)", "function getUserAccountData((bytes32 assetId,uint256 price,uint256 timestamp,uint8 numSources,bytes32 sourcesHash,bytes signature)[] prices,address provider,address user)"];

const NUNTIUS_URL = "https://nuntius.kaskad.live/prices";
type SignedPriceUpdate = { assetId: string; price: bigint; timestamp: bigint; numSources: number; sourcesHash: string; signature: string; signer: string };

const RAY_PERCENT = 10n ** 25n;
function message(error: unknown): string {
  const data = typeof error === "object" && error !== null && "data" in error ? (error as { data?: unknown }).data : null;
  const selector = typeof data === "string" && /^0x[0-9a-fA-F]{8}/.test(data) ? data.slice(0, 10) : null;
  return selector ? `custom error ${selector}` : "call reverted";
}
function round(value: number, decimals = 6): number { const factor = 10 ** decimals; return Math.round(value * factor) / factor; }
function amount(value: bigint, decimals: number): number { return Number(ethers.formatUnits(value, decimals)); }
function rayToApy(value: bigint): number { return Number((value * 10_000n) / RAY_PERCENT) / 10_000; }

function parseSignedUpdate(raw: Record<string, unknown>, rootSigner: unknown): SignedPriceUpdate | null {
  try {
    const assetId = String(raw.asset_id ?? "").toLowerCase();
    const sourcesHash = String(raw.sources_hash ?? "");
    const signature = String(raw.signature ?? "");
    const signer = String(raw.signer ?? rootSigner ?? "");
    if (!/^0x[0-9a-f]{64}$/.test(assetId) || !/^0x[0-9a-fA-F]{64}$/.test(sourcesHash) || !/^0x[0-9a-fA-F]{130}$/.test(signature) || !isAddress(signer)) return null;
    return { assetId, price: BigInt(String(raw.price)), timestamp: BigInt(String(raw.timestamp)), numSources: Number(raw.num_sources), sourcesHash, signature, signer };
  } catch { return null; }
}
async function freshNuntiusUpdates(provider: ethers.JsonRpcProvider): Promise<{ updates: Map<string, SignedPriceUpdate>; reason: string | null }> {
  try {
    const response = await fetch(NUNTIUS_URL, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const body = await response.json() as { prices?: Record<string, unknown>[]; signer?: unknown };
    const candidates = (Array.isArray(body.prices) ? body.prices : []).map((raw) => parseSignedUpdate(raw, body.signer)).filter((item): item is SignedPriceUpdate => item !== null);
    const oracle = new ethers.Contract(ROBINHOOD_CONTRACTS.kaskadPriceOracle, NUNTIUS_ORACLE_ABI, provider);
    const valid = await Promise.all(candidates.map(async (update) => {
      try {
        if (!(await oracle.validSigner(update.signer))) return null;
        await oracle.updatePrice.staticCall(update.assetId, update.price, update.timestamp, update.numSources, update.sourcesHash, update.signature);
        return update;
      } catch { return null; }
    }));
    return { updates: new Map(valid.filter((item): item is SignedPriceUpdate => item !== null).map((update) => [update.assetId, update])), reason: null };
  } catch (error) { return { updates: new Map(), reason: "Fresh Nuntius payload unavailable: " + (error instanceof Error ? error.message : String(error)) }; }
}
async function reserveNuntiusAssetIds(provider: ethers.JsonRpcProvider, reserves: string[]) {
  const oracle = new ethers.Contract(ROBINHOOD_CONTRACTS.priceOracle, ["function getSourceOfAsset(address) view returns(address)"], provider);
  const pairs = await Promise.all(reserves.map(async (asset) => {
    try { const source = await oracle.getSourceOfAsset(asset) as string; const feed = new ethers.Contract(source, AGGREGATOR_ABI, provider); return [asset.toLowerCase(), String(await feed.assetId()).toLowerCase()] as const; }
    catch { return [asset.toLowerCase(), null] as const; }
  }));
  return new Map(pairs);
}


function revertData(error: unknown): string | null { const e = error as { data?: unknown; info?: { error?: { data?: unknown } } }; return typeof e?.data === "string" ? e.data : typeof e?.info?.error?.data === "string" ? e.info.error.data : null; }
async function wrapperAccountData(provider: ethers.JsonRpcProvider, updates: SignedPriceUpdate[], user: string): Promise<bigint[]> {
  const iface = new ethers.Interface(WRAPPER_ABI);
  const prices = updates.map((update) => [update.assetId, update.price, update.timestamp, update.numSources, update.sourcesHash, update.signature]);
  const data = iface.encodeFunctionData("getUserAccountData", [prices, ROBINHOOD_CONTRACTS.poolAddressesProvider, user]);
  try { await provider.call({ to: ROBINHOOD_CONTRACTS.uiDataProviderWrapper, data }); throw new Error("Wrapper returned normally instead of ResultData revert"); }
  catch (error) {
    const raw = revertData(error);
    if (!raw) throw error;
    const parsed = iface.parseError(raw);
    if (!parsed || parsed.name !== "ResultData") throw new Error("Wrapper price read failed: " + raw.slice(0, 10));
    return ethers.AbiCoder.defaultAbiCoder().decode(["uint256", "uint256", "uint256", "uint256", "uint256", "uint256"], String(parsed.args[0])) as unknown as bigint[];
  }
}

function decodeReserveConfig(data: bigint) { return { ltvBps: Number(data & 0xffffn), liquidationThresholdBps: Number((data >> 16n) & 0xffffn), liquidationBonusBps: Number((data >> 32n) & 0xffffn), active: Boolean((data >> 56n) & 1n), frozen: Boolean((data >> 57n) & 1n), borrowingEnabled: Boolean((data >> 58n) & 1n), paused: Boolean((data >> 60n) & 1n), borrowableInIsolation: Boolean((data >> 61n) & 1n), siloedBorrowing: Boolean((data >> 62n) & 1n), reserveFactorBps: Number((data >> 64n) & 0xffffn), debtCeilingUsdCents: Number((data >> 212n) & ((1n << 40n) - 1n)) }; }
async function context() { const provider = createRobinhoodProvider(); const network = await provider.getNetwork(); if (network.chainId !== ROBINHOOD_CHAIN_ID) throw new Error(`Robinhood chain lock failed: expected ${ROBINHOOD_CHAIN_ID}, received ${network.chainId}`); const [blockNumber, block] = await Promise.all([provider.getBlockNumber(), provider.getBlock("latest")]); return { provider, blockNumber, capturedAt: block ? new Date(Number(block.timestamp) * 1000).toISOString() : null }; }
async function marketContext() { const ctx = await context(); const pool = new ethers.Contract(ROBINHOOD_CONTRACTS.poolProxy, POOL_ABI, ctx.provider); const reserves = (await pool.getReservesList() as string[]).filter(address => Boolean(ROBINHOOD_TOKEN_BY_ADDRESS[address.toLowerCase()])); return { ...ctx, pool, reserves }; }
async function oraclePrices(provider: ethers.JsonRpcProvider, reserves: string[]) {
  const [fresh, assetIds] = await Promise.all([freshNuntiusUpdates(provider), reserveNuntiusAssetIds(provider, reserves)]);
  const oracle = new ethers.Contract(ROBINHOOD_CONTRACTS.priceOracle, ORACLE_ABI, provider);
  const reads = await Promise.all(reserves.map(async (asset) => {
    const assetId = assetIds.get(asset.toLowerCase());
    const update = assetId ? fresh.updates.get(assetId) : undefined;
    if (update) return { asset, price: update.price, source: "fresh-signed", timestamp: new Date(Number(update.timestamp) * 1000).toISOString(), error: null as string | null };
    try { return { asset, price: await oracle.getAssetPrice(asset) as bigint, source: "stored", timestamp: null as string | null, error: null as string | null }; }
    catch (error) { return { asset, price: null, source: "unavailable", timestamp: null as string | null, error: message(error) }; }
  }));
  const failures = reads.filter((read) => read.price === null);
  const status = failures.length === 0 ? "available" as const : failures.length === reads.length ? "unavailable" as const : "partial" as const;
  const unavailable = failures.map((read) => (ROBINHOOD_TOKEN_BY_ADDRESS[read.asset.toLowerCase()] ?? read.asset) + " (" + read.error + ")");
  const reserveIds = new Set([...assetIds.values()].filter((id): id is string => id !== null));
  const updates = [...fresh.updates.values()].filter((update) => reserveIds.has(update.assetId));
  return { status, prices: reads.map((read) => read.price), sources: reads.map((read) => read.source), timestamps: reads.map((read) => read.timestamp), updates, reason: unavailable.length ? "Price unavailable for " + unavailable.join(", ") + "." + (fresh.reason ? " " + fresh.reason : "") : fresh.reason };
}
export function getRobinhoodProtocolInfo() { return { protocol: "Kaskad Protocol", network: "Robinhood Chain", chainId: Number(ROBINHOOD_CHAIN_ID), readOnly: true, writeToolsExposed: false, rpc: ROBINHOOD_RPC_URL, explorer: ROBINHOOD_EXPLORER_URL, contracts: ROBINHOOD_CONTRACTS, supportedAssets: Object.entries(ROBINHOOD_TOKENS).map(([symbol, address]) => ({ symbol, address, borrowing: ["USDG", "WETH", "wtHOOD", "wtWMT"].includes(symbol), collateralOnly: ["NVDA", "TSLA", "PONS", "TIBBIR"].includes(symbol) })), tools: ROBINHOOD_READ_ONLY_TOOLS, limitations: ["No signer, wallet key, transaction simulation, approval, or write capability is loaded by this server.", "Robinhood Nuntius payloads are fetched read-only, verified against the deployed signer registry, and simulated by eth_call; this server never submits them.", "History is not exposed until a Robinhood-specific indexer is independently verified."] }; }
export async function getRobinhoodMarkets() { const { provider, blockNumber, capturedAt, pool, reserves } = await marketContext(); const oracle = await oraclePrices(provider, reserves); const markets = []; for (let index = 0; index < reserves.length; index++) { const asset = reserves[index]; const reserve = await pool.getReserveData(asset); const config = decodeReserveConfig(reserve.configuration.data as bigint); const token = new ethers.Contract(asset, ERC20_ABI, provider); const aToken = new ethers.Contract(reserve.aTokenAddress, ERC20_ABI, provider); const variableDebt = new ethers.Contract(reserve.variableDebtTokenAddress, ERC20_ABI, provider); const [decimals, supplied, borrowed] = await Promise.all([token.decimals() as Promise<bigint>, aToken.totalSupply() as Promise<bigint>, variableDebt.totalSupply() as Promise<bigint>]); const tokenDecimals = Number(decimals); const suppliedTokens = amount(supplied, tokenDecimals); const borrowedTokens = amount(borrowed, tokenDecimals); const availableTokens = Math.max(suppliedTokens - borrowedTokens, 0); const price = oracle.prices?.[index] ?? null; const priceUsd = price === null ? null : amount(price, 8); markets.push({ asset: ROBINHOOD_TOKEN_BY_ADDRESS[asset.toLowerCase()], address: asset, decimals: tokenDecimals, supplyAPY: round(rayToApy(reserve.currentLiquidityRate as bigint), 4), borrowAPY: round(rayToApy(reserve.currentVariableBorrowRate as bigint), 4), totalSupplyTokens: round(suppliedTokens), totalBorrowTokens: round(borrowedTokens), liquidityAvailableTokens: round(availableTokens), utilizationRate: suppliedTokens > 0 ? round(borrowedTokens / suppliedTokens, 6) : 0, priceUSD: priceUsd, priceSource: oracle.sources[index], priceTimestamp: oracle.timestamps[index], totalSupplyUSD: priceUsd === null ? null : round(suppliedTokens * priceUsd, 2), totalBorrowUSD: priceUsd === null ? null : round(borrowedTokens * priceUsd, 2), liquidityAvailableUSD: priceUsd === null ? null : round(availableTokens * priceUsd, 2), risk: { ltvPct: config.ltvBps / 100, liquidationThresholdPct: config.liquidationThresholdBps / 100, liquidationBonusBps: config.liquidationBonusBps, reserveFactorPct: config.reserveFactorBps / 100, borrowingEnabled: config.borrowingEnabled, collateralOnly: !config.borrowingEnabled, active: config.active, frozen: config.frozen, paused: config.paused } }); } return { protocol: "Kaskad Protocol", network: "Robinhood Chain", chainId: Number(ROBINHOOD_CHAIN_ID), blockNumber, capturedAt, oracle: { status: oracle.status, reason: oracle.reason, freshPayloadsVerified: oracle.updates.length }, markets, note: "Fresh Nuntius payloads are signer-verified and eth_call-simulated only; no price update is submitted by this server." }; }
export async function getRobinhoodPosition(userAddress: string) {
  if (!isAddress(userAddress)) return { error: "Invalid Ethereum address", address: userAddress };
  const { provider, blockNumber, capturedAt, pool, reserves } = await marketContext();
  const oracle = await oraclePrices(provider, reserves);
  const positions = [];
  for (let index = 0; index < reserves.length; index++) {
    const asset = reserves[index];
    const reserve = await pool.getReserveData(asset);
    const token = new ethers.Contract(asset, ERC20_ABI, provider);
    const aToken = new ethers.Contract(reserve.aTokenAddress, ERC20_ABI, provider);
    const variableDebt = new ethers.Contract(reserve.variableDebtTokenAddress, ERC20_ABI, provider);
    const [decimals, supplied, borrowed] = await Promise.all([token.decimals() as Promise<bigint>, aToken.balanceOf(userAddress) as Promise<bigint>, variableDebt.balanceOf(userAddress) as Promise<bigint>]);
    if (supplied === 0n && borrowed === 0n) continue;
    const tokenDecimals = Number(decimals);
    const price = oracle.prices[index];
    const priceUsd = price === null ? null : amount(price, 8);
    const suppliedTokens = amount(supplied, tokenDecimals);
    const borrowedTokens = amount(borrowed, tokenDecimals);
    positions.push({ asset: ROBINHOOD_TOKEN_BY_ADDRESS[asset.toLowerCase()], address: asset, decimals: tokenDecimals, suppliedTokens: round(suppliedTokens), borrowedTokens: round(borrowedTokens), suppliedUSD: priceUsd === null ? null : round(suppliedTokens * priceUsd, 2), borrowedUSD: priceUsd === null ? null : round(borrowedTokens * priceUsd, 2), priceSource: oracle.sources[index], priceTimestamp: oracle.timestamps[index] });
  }
  let accountData = null;
  let accountDataReason: string | null = null;
  try {
    const data = await wrapperAccountData(provider, oracle.updates, userAddress);
    accountData = { totalCollateralUSD: round(amount(data[0], 8), 2), totalDebtUSD: round(amount(data[1], 8), 2), availableBorrowsUSD: round(amount(data[2], 8), 2), currentLiquidationThresholdPct: Number(data[3]) / 100, ltvPct: Number(data[4]) / 100, healthFactor: data[5] > 10n ** 30n ? "infinite" : round(Number(data[5]) / 1e18, 4) };
  } catch (error) { accountDataReason = "Fresh wrapper account valuation unavailable: " + message(error); }
  return { address: userAddress, network: "Robinhood Chain", chainId: Number(ROBINHOOD_CHAIN_ID), blockNumber, capturedAt, oracle: { status: oracle.status, reason: oracle.reason, freshPayloadsVerified: oracle.updates.length }, positions, accountRisk: accountData, accountRiskReason: accountDataReason, note: "Nuntius prices are fresh signed payloads validated by eth_call; this server never submits them." };
}
export async function getRobinhoodProtocolModes() { const { blockNumber, capturedAt, pool, reserves } = await marketContext(); const assets = []; for (const asset of reserves) { const reserve = await pool.getReserveData(asset); const config = decodeReserveConfig(reserve.configuration.data as bigint); assets.push({ asset: ROBINHOOD_TOKEN_BY_ADDRESS[asset.toLowerCase()], address: asset, borrowingEnabled: config.borrowingEnabled, collateralOnly: !config.borrowingEnabled, ltvPct: config.ltvBps / 100, liquidationThresholdPct: config.liquidationThresholdBps / 100, liquidationBonusBps: config.liquidationBonusBps, reserveFactorPct: config.reserveFactorBps / 100, active: config.active, frozen: config.frozen, paused: config.paused, borrowableInIsolation: config.borrowableInIsolation, siloedBorrowing: config.siloedBorrowing, debtCeilingUSD: config.debtCeilingUsdCents / 100 }); } return { network: "Robinhood Chain", chainId: Number(ROBINHOOD_CHAIN_ID), blockNumber, capturedAt, assets }; }
