import { Contract, Interface, ZeroAddress, isError } from "ethers";
import type { ErrorCode, Result } from "ethers";
import {
  ROBINHOOD_CHAIN_ID,
  ROBINHOOD_CONTRACTS,
  ROBINHOOD_ENDPOINTS,
  ROBINHOOD_EXPLORER_URL,
  ROBINHOOD_NETWORK,
  ROBINHOOD_TIMEOUTS,
  ReadOnlyJsonRpcProvider,
  ReadRpcMethod,
  RobinhoodTool,
} from "./robinhood-config.js";
import type { RobinhoodEndpoints, RobinhoodTimeouts } from "./robinhood-config.js";
import {
  OracleStatus,
  PriceSource,
  RobinhoodErrorCode,
  RobinhoodReadError,
  SignedPriceServiceStatus,
  aprToApyPct,
  baseToUsd,
  bpsToPct,
  capTokens,
  debtCeilingUsd,
  displaySymbol,
  healthFactorView,
  isoTimestamp,
  liquidationBonusPct,
  oracleStatusOf,
  parseAddress,
  parseNuntiusPayload,
  priceSourceOf,
  priceToUsd,
  rayToAprPct,
  resultDataOf,
  revertDataOf,
  revertName,
  selectSignedUpdates,
  signedTimestamp,
  toWrapperTuple,
  tokenAmount,
  usdValue,
  utilizationRate,
  withDeadline,
} from "./robinhood-codec.js";
import type { HealthFactorView, SignedPriceUpdate } from "./robinhood-codec.js";

const PROTOCOL = "Kaskad Protocol";
const MAX_SIGNED_UPDATES = 64;
export const MAX_PRICE_RESPONSE_BYTES = 1_048_576;
const CHAIN_ID_HEX = /^0x[0-9a-fA-F]{1,16}$/;
const PRICE_NOTE =
  "Signed prices are applied inside an eth_call simulation at the pinned block and reported only when the on-chain oracle accepts them; this server never submits them.";

const PRICE_UPDATES =
  "(bytes32 assetId,uint256 price,uint256 timestamp,uint8 numSources,bytes32 sourcesHash,bytes signature)[]";

// AggregatedReserveData of the Aave v3.3 UiPoolDataProviderV3; unnamed components are not read here.
const RESERVE_COMPONENTS = [
  "address underlyingAsset",
  "string",
  "string symbol",
  "uint256 decimals",
  "uint256 baseLTVasCollateral",
  "uint256 reserveLiquidationThreshold",
  "uint256 reserveLiquidationBonus",
  "uint256 reserveFactor",
  "bool usageAsCollateralEnabled",
  "bool borrowingEnabled",
  "bool isActive",
  "bool isFrozen",
  "uint128",
  "uint128",
  "uint128 liquidityRate",
  "uint128 variableBorrowRate",
  "uint40",
  "address aTokenAddress",
  "address variableDebtTokenAddress",
  "address",
  "uint256 availableLiquidity",
  "uint256",
  "uint256 priceInMarketReferenceCurrency",
  "address priceOracle",
  "uint256",
  "uint256",
  "uint256",
  "uint256",
  "bool isPaused",
  "bool isSiloedBorrowing",
  "uint128",
  "uint128",
  "uint128",
  "bool flashLoanEnabled",
  "uint256 debtCeiling",
  "uint256 debtCeilingDecimals",
  "uint256 borrowCap",
  "uint256 supplyCap",
  "bool borrowableInIsolation",
  "bool virtualAccActive",
  "uint128 virtualUnderlyingBalance",
  "uint128",
].join(",");
const BASE_CURRENCY = "(uint256 marketReferenceCurrencyUnit,int256,int256,uint8)";
const USER_RESERVE =
  "(address underlyingAsset,uint256 scaledATokenBalance,bool usageAsCollateralEnabledOnUser,uint256 scaledVariableDebt)";

const UI = new Interface([
  `function getReservesData(address provider) view returns ((${RESERVE_COMPONENTS})[] reserves, ${BASE_CURRENCY} baseCurrency)`,
  `function getUserReservesData(address provider, address user) view returns (${USER_RESERVE}[] userReserves, uint8 eModeCategoryId)`,
]);
const WRAPPER = new Interface([
  `function getReservesData(${PRICE_UPDATES} prices, address provider)`,
  `function getUserAccountData(${PRICE_UPDATES} prices, address provider, address user)`,
]);
const POOL = new Interface([
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
]);
const ERC20_ABI = [
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
];
const FEED_ABI = [
  "function assetId() view returns (bytes32)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
];
const ADDRESSES_PROVIDER_ABI = ["function getPriceOracleSentinel() view returns (address)"];
const SENTINEL_ABI = [
  "function isBorrowAllowed() view returns (bool)",
  "function isLiquidationAllowed() view returns (bool)",
];

// CALL_EXCEPTION is listed because ethers raises it for any eth_call the node refuses; reverts are classified first.
const RPC_FAILURE_CODES: ErrorCode[] = [
  "TIMEOUT",
  "SERVER_ERROR",
  "NETWORK_ERROR",
  "UNKNOWN_ERROR",
  "UNSUPPORTED_OPERATION",
  "CALL_EXCEPTION",
];

interface Pin {
  provider: ReadOnlyJsonRpcProvider;
  blockTag: number;
  blockTimestamp: bigint;
}

interface PriceServiceSource {
  url: string;
  timeoutMs: number;
}

interface SignedPrices {
  status: SignedPriceServiceStatus;
  updates: SignedPriceUpdate[];
}

type Simulation = { ok: true; data: string } | { ok: false; revert: string };

interface Reserve {
  asset: string;
  symbol: string;
  decimals: number;
  ltvBps: bigint;
  liquidationThresholdBps: bigint;
  liquidationBonusBps: bigint;
  reserveFactorBps: bigint;
  usageAsCollateralEnabled: boolean;
  borrowingEnabled: boolean;
  active: boolean;
  frozen: boolean;
  paused: boolean;
  siloedBorrowing: boolean;
  borrowableInIsolation: boolean;
  flashLoanEnabled: boolean;
  liquidityRate: bigint;
  variableBorrowRate: bigint;
  aToken: string;
  variableDebtToken: string;
  priceFeed: string;
  availableLiquidity: bigint;
  price: bigint;
  debtCeiling: bigint;
  debtCeilingDecimals: bigint;
  borrowCap: bigint;
  supplyCap: bigint;
}

interface PricedReserve extends Reserve {
  priceSource: PriceSource;
  /** assetId() of the reserve's price feed; null when the feed reports none. */
  feedAssetId: string | null;
}

interface ReserveSet<T extends Reserve> {
  reserves: T[];
  priceUnit: bigint;
}

interface Market extends ReserveSet<PricedReserve> {
  /** The signed updates passed to the oracle for this read. */
  offered: SignedPriceUpdate[];
}

interface Holding {
  asset: string;
  scaledSupply: bigint;
  scaledDebt: bigint;
  usedAsCollateral: boolean;
}

export interface ChainStamp {
  protocol: string;
  network: string;
  chainId: number;
  blockNumber: number;
  capturedAt: string | null;
}

export interface OracleSummary {
  status: OracleStatus;
  signedPriceService: SignedPriceServiceStatus;
  /** Well-formed updates in the price service response. */
  signedUpdatesReceived: number;
  /** Updates passed to the oracle, at most MAX_SIGNED_UPDATES. */
  signedUpdatesOffered: number;
  signedPricesApplied: number;
  unavailableAssets: string[];
  reason: string | null;
}

/** Aave price-oracle sentinel flags; a null flag means the sentinel call reverted. */
export interface SentinelState {
  address: string;
  borrowAllowed: boolean | null;
  liquidationAllowed: boolean | null;
}

export interface PriceView {
  priceUSD: number | null;
  priceSource: PriceSource;
  priceTimestamp: string | null;
  priceAgeSeconds: number | null;
}

export interface RiskView {
  ltvPct: number;
  liquidationThresholdPct: number;
  liquidationBonusPct: number | null;
  reserveFactorPct: number;
  usageAsCollateralEnabled: boolean;
  borrowingEnabled: boolean;
  collateralOnly: boolean;
  active: boolean;
  frozen: boolean;
  paused: boolean;
}

export interface RobinhoodMarket extends PriceView {
  asset: string;
  address: string;
  decimals: number;
  supplyAPR: number;
  supplyAPY: number;
  borrowAPR: number | null;
  borrowAPY: number | null;
  totalSupplyTokens: number;
  totalBorrowTokens: number;
  liquidityAvailableTokens: number;
  utilizationRate: number;
  supplyCapTokens: number | null;
  borrowCapTokens: number | null;
  totalSupplyUSD: number | null;
  totalBorrowUSD: number | null;
  liquidityAvailableUSD: number | null;
  risk: RiskView;
}

export interface RobinhoodMarkets extends ChainStamp {
  oracle: OracleSummary;
  sentinel: SentinelState | null;
  markets: RobinhoodMarket[];
  note: string;
}

export interface RobinhoodHolding extends PriceView {
  asset: string;
  address: string;
  decimals: number;
  suppliedTokens: number;
  borrowedTokens: number;
  usedAsCollateral: boolean;
  suppliedUSD: number | null;
  borrowedUSD: number | null;
}

export interface AccountRisk extends HealthFactorView {
  totalCollateralUSD: number;
  totalDebtUSD: number;
  availableBorrowsUSD: number;
  currentLiquidationThresholdPct: number;
  ltvPct: number;
}

export interface RobinhoodPosition extends ChainStamp {
  address: string;
  oracle: OracleSummary;
  sentinel: SentinelState | null;
  eModeCategoryId: number;
  positions: RobinhoodHolding[];
  accountRisk: AccountRisk | null;
  accountRiskReason: string | null;
  note: string;
}

export interface RobinhoodReserveMode extends RiskView {
  asset: string;
  address: string;
  borrowableInIsolation: boolean;
  siloedBorrowing: boolean;
  flashLoanEnabled: boolean;
  supplyCapTokens: number | null;
  borrowCapTokens: number | null;
  debtCeilingUSD: number | null;
}

export interface RobinhoodProtocolModes extends ChainStamp {
  sentinel: SentinelState | null;
  assets: RobinhoodReserveMode[];
}

export interface RobinhoodProtocolInfo {
  protocol: string;
  network: string;
  chainId: number;
  readOnly: boolean;
  writeToolsExposed: boolean;
  rpc: string;
  explorer: string;
  signedPriceService: string;
  contracts: typeof ROBINHOOD_CONTRACTS;
  tools: RobinhoodTool[];
  limitations: string[];
}

/** Read-only view of the Kaskad market on Robinhood Chain; every method reads one pinned block. */
export interface RobinhoodReader {
  getProtocolInfo(): RobinhoodProtocolInfo;
  getMarkets(): Promise<RobinhoodMarkets>;
  getPosition(address: string): Promise<RobinhoodPosition>;
  getProtocolModes(): Promise<RobinhoodProtocolModes>;
}

/** Maps any failure to an error whose message carries no text from a remote endpoint. */
export function toReadError(error: unknown): RobinhoodReadError {
  if (error instanceof RobinhoodReadError) return error;
  const revert = revertDataOf(error);
  if (revert !== null) {
    return new RobinhoodReadError(
      RobinhoodErrorCode.ContractError,
      `Robinhood contract call reverted: ${revertName(revert)}`,
      { cause: error }
    );
  }
  if (isError(error, "BAD_DATA")) {
    return new RobinhoodReadError(
      RobinhoodErrorCode.ContractError,
      "Robinhood contract returned data this server cannot decode",
      { cause: error }
    );
  }
  if (RPC_FAILURE_CODES.some((code) => isError(error, code))) {
    return new RobinhoodReadError(RobinhoodErrorCode.RpcUnavailable, "Robinhood RPC request failed", { cause: error });
  }
  return new RobinhoodReadError(RobinhoodErrorCode.Internal, "Robinhood read failed", { cause: error });
}

/** Result of an optional contract read; null when the call reverts or returns nothing decodable. */
async function readOrNull<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (revertDataOf(error) !== null || isError(error, "BAD_DATA")) return null;
    throw error;
  }
}

/** Verifies the chain id reported by the RPC and pins the latest block for every later read. */
async function pinBlock(provider: ReadOnlyJsonRpcProvider): Promise<Pin> {
  const [rawChainId, blockTag] = await Promise.all([
    provider.send(ReadRpcMethod.ChainId, []) as Promise<unknown>,
    provider.getBlockNumber(),
  ]);
  if (typeof rawChainId !== "string" || !CHAIN_ID_HEX.test(rawChainId)) {
    throw new RobinhoodReadError(RobinhoodErrorCode.RpcUnavailable, "Robinhood RPC returned a malformed chain id");
  }
  const chainId = BigInt(rawChainId);
  if (chainId !== ROBINHOOD_CHAIN_ID) {
    throw new RobinhoodReadError(
      RobinhoodErrorCode.ChainMismatch,
      `Robinhood chain lock failed: expected ${ROBINHOOD_CHAIN_ID}, received ${chainId}`
    );
  }
  const block = await provider.getBlock(blockTag);
  if (block === null) {
    throw new RobinhoodReadError(RobinhoodErrorCode.RpcUnavailable, "Robinhood RPC did not return the pinned block");
  }
  return { provider, blockTag, blockTimestamp: BigInt(block.timestamp) };
}

/** Response body as text; null once it exceeds `maxBytes`, with the rest left unread. */
export async function bodyText(response: Response, maxBytes: number): Promise<string | null> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

/** Signed price updates currently published by the price service; never throws. */
async function fetchSignedPrices(url: string, timeoutMs: number): Promise<SignedPrices> {
  const failed = (status: SignedPriceServiceStatus): SignedPrices => ({ status, updates: [] });
  let text: string | null;
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return failed(SignedPriceServiceStatus.HttpError);
    }
    text = await bodyText(response, MAX_PRICE_RESPONSE_BYTES);
  } catch {
    return failed(SignedPriceServiceStatus.Unreachable);
  }
  if (text === null) return failed(SignedPriceServiceStatus.TooLarge);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return failed(SignedPriceServiceStatus.Malformed);
  }
  const updates = parseNuntiusPayload(body);
  return updates === null ? failed(SignedPriceServiceStatus.Malformed) : { status: SignedPriceServiceStatus.Ok, updates };
}

/** eth_call of a wrapper function at the pinned block; the wrapper delivers its result as a revert. */
async function simulate(pin: Pin, data: string): Promise<Simulation> {
  try {
    await pin.provider.call({ to: ROBINHOOD_CONTRACTS.uiDataProviderWrapper, data, blockTag: pin.blockTag });
  } catch (error) {
    const revert = revertDataOf(error);
    if (revert === null) throw error;
    const result = resultDataOf(revert);
    return result === null ? { ok: false, revert: revertName(revert) } : { ok: true, data: result };
  }
  throw new RobinhoodReadError(
    RobinhoodErrorCode.ContractError,
    "Robinhood price wrapper returned without its result revert"
  );
}

function toReserve(row: Result): Reserve {
  return {
    asset: row.underlyingAsset as string,
    symbol: displaySymbol(row.symbol as string),
    decimals: Number(row.decimals),
    ltvBps: row.baseLTVasCollateral as bigint,
    liquidationThresholdBps: row.reserveLiquidationThreshold as bigint,
    liquidationBonusBps: row.reserveLiquidationBonus as bigint,
    reserveFactorBps: row.reserveFactor as bigint,
    usageAsCollateralEnabled: row.usageAsCollateralEnabled as boolean,
    borrowingEnabled: row.borrowingEnabled as boolean,
    active: row.isActive as boolean,
    frozen: row.isFrozen as boolean,
    paused: row.isPaused as boolean,
    siloedBorrowing: row.isSiloedBorrowing as boolean,
    borrowableInIsolation: row.borrowableInIsolation as boolean,
    flashLoanEnabled: row.flashLoanEnabled as boolean,
    liquidityRate: row.liquidityRate as bigint,
    variableBorrowRate: row.variableBorrowRate as bigint,
    aToken: row.aTokenAddress as string,
    variableDebtToken: row.variableDebtTokenAddress as string,
    priceFeed: row.priceOracle as string,
    availableLiquidity: (row.virtualAccActive ? row.virtualUnderlyingBalance : row.availableLiquidity) as bigint,
    price: row.priceInMarketReferenceCurrency as bigint,
    debtCeiling: row.debtCeiling as bigint,
    debtCeilingDecimals: row.debtCeilingDecimals as bigint,
    borrowCap: row.borrowCap as bigint,
    supplyCap: row.supplyCap as bigint,
  };
}

/** Every pool reserve as the protocol sees it after applying `updates` inside the simulation. */
async function readReserves(pin: Pin, updates: SignedPriceUpdate[]): Promise<ReserveSet<Reserve>> {
  const data = WRAPPER.encodeFunctionData("getReservesData", [
    updates.map(toWrapperTuple),
    ROBINHOOD_CONTRACTS.poolAddressesProvider,
  ]);
  const simulation = await simulate(pin, data);
  if (!simulation.ok) {
    throw new RobinhoodReadError(
      RobinhoodErrorCode.ContractError,
      `Robinhood price wrapper reverted: ${simulation.revert}`
    );
  }
  const [rows, baseCurrency] = UI.decodeFunctionResult("getReservesData", simulation.data);
  return {
    reserves: (rows as Result).map((row: Result) => toReserve(row)),
    priceUnit: baseCurrency.marketReferenceCurrencyUnit as bigint,
  };
}

/** assetId() of a price feed; null when the feed reports none. */
function readFeedAssetId(pin: Pin, feedAddress: string): Promise<string | null> {
  const feed = new Contract(feedAddress, FEED_ABI, pin.provider);
  return readOrNull(feed.assetId({ blockTag: pin.blockTag }) as Promise<string>);
}

/** Reserves priced with the updates that fit the limit, each tagged by whether the price exists without them. */
async function loadMarket(pin: Pin, received: SignedPriceUpdate[]): Promise<Market> {
  const stored = await readReserves(pin, []);
  // With no update to place, no price can be fresh-signed and the feed asset ids are not needed.
  const feedAssetIds: (string | null)[] =
    received.length === 0
      ? stored.reserves.map(() => null)
      : await Promise.all(stored.reserves.map((reserve) => readFeedAssetId(pin, reserve.priceFeed)));
  const baseline = new Map(
    stored.reserves.map((reserve, index) => [reserve.asset, { price: reserve.price, feedAssetId: feedAssetIds[index] }])
  );
  const marketAssetIds = feedAssetIds.filter((assetId): assetId is string => assetId !== null);
  const offered = selectSignedUpdates(received, marketAssetIds, MAX_SIGNED_UPDATES);
  const fresh = offered.length === 0 ? stored : await readReserves(pin, offered);
  return {
    priceUnit: fresh.priceUnit,
    offered,
    reserves: fresh.reserves.map((reserve) => {
      const before = baseline.get(reserve.asset);
      return {
        ...reserve,
        priceSource: priceSourceOf(reserve.price, before?.price ?? 0n),
        feedAssetId: before?.feedAssetId ?? null,
      };
    }),
  };
}

async function readSentinel(pin: Pin): Promise<SentinelState | null> {
  const overrides = { blockTag: pin.blockTag };
  const addressesProvider = new Contract(ROBINHOOD_CONTRACTS.poolAddressesProvider, ADDRESSES_PROVIDER_ABI, pin.provider);
  const address = (await addressesProvider.getPriceOracleSentinel(overrides)) as string;
  if (address === ZeroAddress) return null;
  const sentinel = new Contract(address, SENTINEL_ABI, pin.provider);
  const [borrowAllowed, liquidationAllowed] = await Promise.all([
    readOrNull(sentinel.isBorrowAllowed(overrides) as Promise<boolean>),
    readOrNull(sentinel.isLiquidationAllowed(overrides) as Promise<boolean>),
  ]);
  return { address, borrowAllowed, liquidationAllowed };
}

/** When the reported price was produced: signing time for a signed update, feed round time otherwise. */
async function priceTimestamp(pin: Pin, offered: SignedPriceUpdate[], reserve: PricedReserve): Promise<bigint | null> {
  switch (reserve.priceSource) {
    case PriceSource.Unavailable:
      return null;
    case PriceSource.Stored: {
      const feed = new Contract(reserve.priceFeed, FEED_ABI, pin.provider);
      const round = await readOrNull(feed.latestRoundData({ blockTag: pin.blockTag }) as Promise<Result>);
      return round === null ? null : (round.updatedAt as bigint);
    }
    case PriceSource.FreshSigned:
      return reserve.feedAssetId === null ? null : signedTimestamp(offered, reserve.feedAssetId, reserve.price);
  }
}

async function priceView(
  pin: Pin,
  offered: SignedPriceUpdate[],
  reserve: PricedReserve,
  priceUnit: bigint
): Promise<PriceView> {
  const timestamp = await priceTimestamp(pin, offered, reserve);
  const age = timestamp === null ? null : pin.blockTimestamp - timestamp;
  return {
    priceUSD: reserve.priceSource === PriceSource.Unavailable ? null : priceToUsd(reserve.price, priceUnit),
    priceSource: reserve.priceSource,
    priceTimestamp: timestamp === null ? null : isoTimestamp(timestamp),
    priceAgeSeconds: age === null ? null : Number(age < 0n ? 0n : age),
  };
}

function usdOrNull(amount: bigint, reserve: PricedReserve, priceUnit: bigint): number | null {
  if (reserve.priceSource === PriceSource.Unavailable) return null;
  return usdValue(amount, reserve.decimals, reserve.price, priceUnit);
}

function riskView(reserve: Reserve): RiskView {
  return {
    ltvPct: bpsToPct(reserve.ltvBps),
    liquidationThresholdPct: bpsToPct(reserve.liquidationThresholdBps),
    liquidationBonusPct: liquidationBonusPct(reserve.liquidationBonusBps),
    reserveFactorPct: bpsToPct(reserve.reserveFactorBps),
    usageAsCollateralEnabled: reserve.usageAsCollateralEnabled,
    borrowingEnabled: reserve.borrowingEnabled,
    collateralOnly: !reserve.borrowingEnabled && reserve.liquidationThresholdBps > 0n,
    active: reserve.active,
    frozen: reserve.frozen,
    paused: reserve.paused,
  };
}

function oracleSummary(market: Market, signed: SignedPrices): OracleSummary {
  const unavailable = market.reserves
    .filter((reserve) => reserve.priceSource === PriceSource.Unavailable)
    .map((reserve) => reserve.symbol);
  const withheld = signed.updates.length - market.offered.length;
  const notes: string[] = [];
  if (unavailable.length > 0) {
    notes.push(`The on-chain oracle accepts no price for ${unavailable.join(", ")} at this block.`);
  }
  if (withheld > 0) {
    notes.push(
      `Not offered to the oracle: ${withheld} of ${signed.updates.length} signed updates; a call offers at most ${MAX_SIGNED_UPDATES}.`
    );
  }
  if (signed.status !== SignedPriceServiceStatus.Ok) {
    notes.push(`The signed price service was not readable (${signed.status}).`);
  }
  return {
    status: oracleStatusOf(unavailable.length, market.reserves.length),
    signedPriceService: signed.status,
    signedUpdatesReceived: signed.updates.length,
    signedUpdatesOffered: market.offered.length,
    signedPricesApplied: market.reserves.filter((reserve) => reserve.priceSource === PriceSource.FreshSigned).length,
    unavailableAssets: unavailable,
    reason: notes.length === 0 ? null : notes.join(" "),
  };
}

function chainStamp(pin: Pin): ChainStamp {
  return {
    protocol: PROTOCOL,
    network: ROBINHOOD_NETWORK,
    chainId: Number(ROBINHOOD_CHAIN_ID),
    blockNumber: pin.blockTag,
    capturedAt: isoTimestamp(pin.blockTimestamp),
  };
}

function token(address: string, pin: Pin): Contract {
  return new Contract(address, ERC20_ABI, pin.provider);
}

async function describeMarket(
  pin: Pin,
  offered: SignedPriceUpdate[],
  reserve: PricedReserve,
  priceUnit: bigint
): Promise<RobinhoodMarket> {
  const overrides = { blockTag: pin.blockTag };
  const [supplied, borrowed, price] = await Promise.all([
    token(reserve.aToken, pin).totalSupply(overrides) as Promise<bigint>,
    token(reserve.variableDebtToken, pin).totalSupply(overrides) as Promise<bigint>,
    priceView(pin, offered, reserve, priceUnit),
  ]);
  const supplyApr = rayToAprPct(reserve.liquidityRate);
  const borrowApr = reserve.borrowingEnabled ? rayToAprPct(reserve.variableBorrowRate) : null;
  return {
    asset: reserve.symbol,
    address: reserve.asset,
    decimals: reserve.decimals,
    supplyAPR: supplyApr,
    supplyAPY: aprToApyPct(supplyApr),
    borrowAPR: borrowApr,
    borrowAPY: borrowApr === null ? null : aprToApyPct(borrowApr),
    totalSupplyTokens: tokenAmount(supplied, reserve.decimals),
    totalBorrowTokens: tokenAmount(borrowed, reserve.decimals),
    liquidityAvailableTokens: tokenAmount(reserve.availableLiquidity, reserve.decimals),
    utilizationRate: utilizationRate(borrowed, reserve.availableLiquidity),
    supplyCapTokens: capTokens(reserve.supplyCap),
    borrowCapTokens: capTokens(reserve.borrowCap),
    ...price,
    totalSupplyUSD: usdOrNull(supplied, reserve, priceUnit),
    totalBorrowUSD: usdOrNull(borrowed, reserve, priceUnit),
    liquidityAvailableUSD: usdOrNull(reserve.availableLiquidity, reserve, priceUnit),
    risk: riskView(reserve),
  };
}

function describeMode(reserve: Reserve): RobinhoodReserveMode {
  return {
    asset: reserve.symbol,
    address: reserve.asset,
    ...riskView(reserve),
    borrowableInIsolation: reserve.borrowableInIsolation,
    siloedBorrowing: reserve.siloedBorrowing,
    flashLoanEnabled: reserve.flashLoanEnabled,
    supplyCapTokens: capTokens(reserve.supplyCap),
    borrowCapTokens: capTokens(reserve.borrowCap),
    debtCeilingUSD: debtCeilingUsd(reserve.debtCeiling, reserve.debtCeilingDecimals),
  };
}

async function readHoldings(pin: Pin, user: string): Promise<{ holdings: Holding[]; eModeCategoryId: number }> {
  const ui = new Contract(ROBINHOOD_CONTRACTS.uiPoolDataProvider, UI, pin.provider);
  const [rows, eModeCategoryId] = (await ui.getUserReservesData(ROBINHOOD_CONTRACTS.poolAddressesProvider, user, {
    blockTag: pin.blockTag,
  })) as [Result, bigint];
  const holdings = rows.map((row: Result) => ({
    asset: row.underlyingAsset as string,
    scaledSupply: row.scaledATokenBalance as bigint,
    scaledDebt: row.scaledVariableDebt as bigint,
    usedAsCollateral: row.usageAsCollateralEnabledOnUser as boolean,
  }));
  return { holdings, eModeCategoryId: Number(eModeCategoryId) };
}

async function describeHolding(
  pin: Pin,
  offered: SignedPriceUpdate[],
  user: string,
  holding: Holding,
  reserve: PricedReserve,
  priceUnit: bigint
): Promise<RobinhoodHolding> {
  const overrides = { blockTag: pin.blockTag };
  const [supplied, borrowed, price] = await Promise.all([
    holding.scaledSupply === 0n ? 0n : (token(reserve.aToken, pin).balanceOf(user, overrides) as Promise<bigint>),
    holding.scaledDebt === 0n ? 0n : (token(reserve.variableDebtToken, pin).balanceOf(user, overrides) as Promise<bigint>),
    priceView(pin, offered, reserve, priceUnit),
  ]);
  return {
    asset: reserve.symbol,
    address: reserve.asset,
    decimals: reserve.decimals,
    suppliedTokens: tokenAmount(supplied, reserve.decimals),
    borrowedTokens: tokenAmount(borrowed, reserve.decimals),
    usedAsCollateral: holding.usedAsCollateral && holding.scaledSupply > 0n,
    suppliedUSD: usdOrNull(supplied, reserve, priceUnit),
    borrowedUSD: usdOrNull(borrowed, reserve, priceUnit),
    ...price,
  };
}

function readAccount(pin: Pin, offered: SignedPriceUpdate[], user: string): Promise<Simulation> {
  const data = WRAPPER.encodeFunctionData("getUserAccountData", [
    offered.map(toWrapperTuple),
    ROBINHOOD_CONTRACTS.poolAddressesProvider,
    user,
  ]);
  return simulate(pin, data);
}

function describeAccount(
  simulation: Simulation,
  priceUnit: bigint
): Pick<RobinhoodPosition, "accountRisk" | "accountRiskReason"> {
  if (!simulation.ok) {
    return {
      accountRisk: null,
      accountRiskReason:
        `The pool could not value this account at this block (${simulation.revert}). ` +
        "This happens when an asset the account holds has no price the on-chain oracle accepts.",
    };
  }
  const account = POOL.decodeFunctionResult("getUserAccountData", simulation.data);
  return {
    accountRisk: {
      totalCollateralUSD: baseToUsd(account.totalCollateralBase as bigint, priceUnit),
      totalDebtUSD: baseToUsd(account.totalDebtBase as bigint, priceUnit),
      availableBorrowsUSD: baseToUsd(account.availableBorrowsBase as bigint, priceUnit),
      currentLiquidationThresholdPct: bpsToPct(account.currentLiquidationThreshold as bigint),
      ltvPct: bpsToPct(account.ltv as bigint),
      ...healthFactorView(account.healthFactor as bigint),
    },
    accountRiskReason: null,
  };
}

async function readMarkets(provider: ReadOnlyJsonRpcProvider, source: PriceServiceSource): Promise<RobinhoodMarkets> {
  const [pin, signed] = await Promise.all([pinBlock(provider), fetchSignedPrices(source.url, source.timeoutMs)]);
  const [market, sentinel] = await Promise.all([loadMarket(pin, signed.updates), readSentinel(pin)]);
  const markets = await Promise.all(
    market.reserves.map((reserve) => describeMarket(pin, market.offered, reserve, market.priceUnit))
  );
  return { ...chainStamp(pin), oracle: oracleSummary(market, signed), sentinel, markets, note: PRICE_NOTE };
}

async function readPosition(
  provider: ReadOnlyJsonRpcProvider,
  source: PriceServiceSource,
  user: string
): Promise<RobinhoodPosition> {
  const [pin, signed] = await Promise.all([pinBlock(provider), fetchSignedPrices(source.url, source.timeoutMs)]);
  const [market, sentinel, { holdings, eModeCategoryId }] = await Promise.all([
    loadMarket(pin, signed.updates),
    readSentinel(pin),
    readHoldings(pin, user),
  ]);
  const reserves = new Map(market.reserves.map((reserve) => [reserve.asset, reserve]));
  // Matched before any balance read starts, so a mismatch leaves no request in flight.
  const held = holdings
    .filter((holding) => holding.scaledSupply > 0n || holding.scaledDebt > 0n)
    .map((holding) => {
      const reserve = reserves.get(holding.asset);
      if (reserve === undefined) {
        throw new RobinhoodReadError(
          RobinhoodErrorCode.ContractError,
          "Robinhood account holds a reserve missing from the market read"
        );
      }
      return { holding, reserve };
    });
  // The account is valued with the same updates as the market, so both describe one oracle state.
  const [positions, account] = await Promise.all([
    Promise.all(
      held.map(({ holding, reserve }) => describeHolding(pin, market.offered, user, holding, reserve, market.priceUnit))
    ),
    readAccount(pin, market.offered, user),
  ]);
  return {
    address: user,
    ...chainStamp(pin),
    oracle: oracleSummary(market, signed),
    sentinel,
    eModeCategoryId,
    positions,
    ...describeAccount(account, market.priceUnit),
    note: PRICE_NOTE,
  };
}

async function readProtocolModes(provider: ReadOnlyJsonRpcProvider): Promise<RobinhoodProtocolModes> {
  const pin = await pinBlock(provider);
  const [market, sentinel] = await Promise.all([readReserves(pin, []), readSentinel(pin)]);
  return { ...chainStamp(pin), sentinel, assets: market.reserves.map(describeMode) };
}

function protocolInfo(endpoints: RobinhoodEndpoints): RobinhoodProtocolInfo {
  return {
    protocol: PROTOCOL,
    network: ROBINHOOD_NETWORK,
    chainId: Number(ROBINHOOD_CHAIN_ID),
    readOnly: true,
    writeToolsExposed: false,
    rpc: endpoints.rpcUrl,
    explorer: ROBINHOOD_EXPLORER_URL,
    signedPriceService: endpoints.nuntiusUrl,
    contracts: ROBINHOOD_CONTRACTS,
    tools: Object.values(RobinhoodTool),
    limitations: [
      "No signer or private key is constructed or read; state-changing contract functions are invoked only via eth_call; no transaction is signed or broadcast.",
      "Signed prices are fetched from the Kaskad price service and applied only inside an eth_call simulation; a price is reported only when the on-chain oracle accepts it at the pinned block.",
      "The reserve list, borrowability and risk parameters are read live from the pool; use getMarkets or getProtocolModes instead of a static asset list.",
      "Every response describes one block (blockNumber, capturedAt); rates, prices and health factors change between blocks.",
      "Indexed data such as past liquidations, rate snapshots and per-wallet transaction lists is not exposed for Robinhood Chain.",
    ],
  };
}

/** Runs one tool read on its own provider, bounded by the tool deadline. */
async function runRead<T>(
  endpoints: RobinhoodEndpoints,
  timeouts: RobinhoodTimeouts,
  read: (provider: ReadOnlyJsonRpcProvider) => Promise<T>
): Promise<T> {
  const provider = new ReadOnlyJsonRpcProvider(endpoints.rpcUrl, timeouts.rpcMs);
  try {
    return await withDeadline(read(provider), timeouts.toolMs);
  } catch (error) {
    throw toReadError(error);
  } finally {
    provider.destroy();
  }
}

export function createRobinhoodReader(
  endpoints: RobinhoodEndpoints = ROBINHOOD_ENDPOINTS,
  timeouts: RobinhoodTimeouts = ROBINHOOD_TIMEOUTS
): RobinhoodReader {
  const source: PriceServiceSource = { url: endpoints.nuntiusUrl, timeoutMs: timeouts.priceServiceMs };
  return {
    getProtocolInfo: () => protocolInfo(endpoints),
    getMarkets: () => runRead(endpoints, timeouts, (provider) => readMarkets(provider, source)),
    getPosition: async (address) => {
      const user = parseAddress(address);
      return runRead(endpoints, timeouts, (provider) => readPosition(provider, source, user));
    },
    getProtocolModes: () => runRead(endpoints, timeouts, readProtocolModes),
  };
}
