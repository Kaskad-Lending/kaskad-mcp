// Reads reserve prices and account data through the price wrapper, which applies signed updates inside one
// eth_call and returns its result as a ResultData revert. The wrapper's getters are checked at runtime.
import { AbiCoder, Interface, ZeroAddress } from "ethers";
import type { Result } from "ethers";
import { CONTRACTS, IGRA_ENDPOINTS, IGRA_TIMEOUTS } from "./config.js";
import ABI from "./abi/IUiPoolDataProviderV3.json";
import {
  IgraPriceError,
  assertIgraChain,
  callAt,
  checksumAddress,
  createIgraProvider,
  pinIgraBlock,
  readAt,
  sameAddress,
  toIgraError,
  withIgraDeadline,
} from "./igra-provider.js";
import type { IgraPin, IgraReadOptions } from "./igra-provider.js";
import type { FreshIgraUpdates, SignedUpdate } from "./igra-prices.js";
import { resultDataOf, revertDataOf, revertName, toWrapperTuple } from "./robinhood-codec.js";

const USD_UNIT = 100_000_000n;
const PRICE_UPDATES =
  "(bytes32 assetId,uint256 price,uint256 timestamp,uint8 numSources,bytes32 sourcesHash,bytes signature)[]";
const ACCOUNT_DATA = ["uint256", "uint256", "uint256", "uint256", "uint256", "uint256"];

const WRAPPER = new Interface([
  "error ResultData(bytes data)",
  "error PriceUpdateFailed(bytes32 assetId, bytes reason)",
  "function oracle() view returns (address)",
  "function uiDataProvider() view returns (address)",
  `function getReservesData(${PRICE_UPDATES} prices, address provider)`,
  `function getUserAccountData(${PRICE_UPDATES} prices, address provider, address user)`,
]);
const REGISTRY = new Interface([
  "function getPriceOracle() view returns (address)",
  "function getPool() view returns (address)",
]);
const PRICE_ORACLE = new Interface([
  "function BASE_CURRENCY() view returns (address)",
  "function BASE_CURRENCY_UNIT() view returns (uint256)",
]);
const UI = new Interface(ABI);

enum WrapperReply {
  Result = "result",
  Rejected = "rejected",
}

type WrapperOutcome =
  | { readonly kind: WrapperReply.Result; readonly data: string }
  | { readonly kind: WrapperReply.Rejected; readonly assetId: string; readonly reason: string };

interface Applied {
  /** Updates of the call that produced `data`. */
  readonly offered: SignedUpdate[];
  /** ResultData payload; null when the wrapper rejected every update. */
  readonly data: string | null;
  /** Rejected updates by lower-case reserve address. */
  readonly errors: Map<string, string>;
}

export interface ConsumerPrices {
  /** Positive reserve price by lower-case reserve address. */
  readonly prices: Map<string, bigint>;
  /** Assets without a positive reserve price. */
  readonly errors: Map<string, string>;
}

export interface ConsumedPrices extends ConsumerPrices {
  /** Updates of the wrapper call that produced `prices`; empty when it rejected all. */
  readonly offered: SignedUpdate[];
}

export interface IgraAccountData {
  readonly totalCollateralBase: bigint;
  readonly totalDebtBase: bigint;
  readonly availableBorrowsBase: bigint;
  readonly currentLiquidationThreshold: bigint;
  readonly ltv: bigint;
  readonly healthFactor: bigint;
}

export interface FreshIgraAccount {
  readonly accountData: IgraAccountData;
  /** Updates the wrapper applied to this read. */
  readonly offered: SignedUpdate[];
  /** Assets whose update the wrapper rejected, by lower-case reserve address. */
  readonly errors: Map<string, string>;
  readonly blockNumber: number;
}

function uint(value: unknown): bigint {
  if (typeof value !== "bigint") throw new IgraPriceError("contract returned undecodable data");
  return value;
}

export function assertUsdBase(currency: unknown, unit: unknown): void {
  if (!sameAddress(currency, ZeroAddress) || unit !== USD_UNIT) {
    throw new IgraPriceError("Unsupported oracle base denomination: expected USD / 1e8");
  }
}

/** Reserve prices of `addresses` from a getReservesData ResultData payload; a wrong base scale fails the batch. */
export function decodeConsumerPrices(result: string, addresses: readonly string[]): ConsumerPrices {
  const decoded = UI.decodeFunctionResult("getReservesData", result);
  const reserves = decoded[0] as Result;
  const base = decoded[1] as Result;
  if (base.marketReferenceCurrencyUnit !== USD_UNIT || base.marketReferenceCurrencyPriceInUsd !== USD_UNIT) {
    throw new IgraPriceError("Consumer base scale mismatch: expected USD / 1e8");
  }
  const rows = reserves.toArray() as Result[];
  const prices = new Map<string, bigint>();
  const errors = new Map<string, string>();
  for (const address of addresses) {
    const key = address.toLowerCase();
    const matches = rows.filter((row) => sameAddress(row.underlyingAsset, key));
    const price: unknown = matches.length === 1 ? matches[0].priceInMarketReferenceCurrency : null;
    if (typeof price === "bigint" && price > 0n) prices.set(key, price);
    else errors.set(key, "consumer reported no price for asset");
  }
  return { prices, errors };
}

/** The wrapper's per-asset rejection; null for any other revert. */
function priceUpdateFailure(revert: string): WrapperOutcome | null {
  try {
    const parsed = WRAPPER.parseError(revert);
    if (parsed?.name !== "PriceUpdateFailed") return null;
    const [assetId, reason] = parsed.args;
    return { kind: WrapperReply.Rejected, assetId: String(assetId).toLowerCase(), reason: revertName(String(reason)) };
  } catch {
    // known selector with undecodable arguments: reported as a plain revert
    return null;
  }
}

async function simulateWrapper(pin: IgraPin, data: string): Promise<WrapperOutcome> {
  try {
    await callAt(pin, CONTRACTS.uiDataProviderWrapper, data);
  } catch (error) {
    const revert = revertDataOf(error);
    if (revert === null) throw error;
    const result = resultDataOf(revert);
    if (result !== null) return { kind: WrapperReply.Result, data: result };
    const rejected = priceUpdateFailure(revert);
    if (rejected !== null) return rejected;
    throw new IgraPriceError(`wrapper reverted: ${revertName(revert)}`, { cause: error });
  }
  throw new IgraPriceError("wrapper returned without its result revert");
}

/** Simulates `encode(updates)`, dropping each update the wrapper rejects; at most one retry per update. */
async function applyUpdates(
  pin: IgraPin,
  updates: readonly SignedUpdate[],
  encode: (offered: readonly SignedUpdate[]) => string
): Promise<Applied> {
  const errors = new Map<string, string>();
  let offered = [...updates];
  while (offered.length > 0) {
    const outcome = await simulateWrapper(pin, encode(offered));
    if (outcome.kind === WrapperReply.Result) return { offered, data: outcome.data, errors };
    const rejected = offered.filter((update) => update.assetId === outcome.assetId);
    if (rejected.length === 0) throw new IgraPriceError("wrapper rejected an asset it was not offered");
    for (const update of rejected) {
      errors.set(update.asset.toLowerCase(), `wrapper rejected signed price: ${outcome.reason}`);
    }
    offered = offered.filter((update) => update.assetId !== outcome.assetId);
  }
  return { offered, data: null, errors };
}

/** Throws unless the wrapper, registry and price oracle are the configured deployment with a USD / 1e8 base. */
async function checkDeployment(pin: IgraPin, feedOracles: ReadonlySet<string>): Promise<void> {
  const [uiDataProvider, wrapperOracle, priceOracle, pool, currency, unit] = await Promise.all([
    readAt(pin, CONTRACTS.uiDataProviderWrapper, WRAPPER, "uiDataProvider"),
    readAt(pin, CONTRACTS.uiDataProviderWrapper, WRAPPER, "oracle"),
    readAt(pin, CONTRACTS.poolAddressesProvider, REGISTRY, "getPriceOracle"),
    readAt(pin, CONTRACTS.poolAddressesProvider, REGISTRY, "getPool"),
    readAt(pin, CONTRACTS.priceOracle, PRICE_ORACLE, "BASE_CURRENCY"),
    readAt(pin, CONTRACTS.priceOracle, PRICE_ORACLE, "BASE_CURRENCY_UNIT"),
  ]);
  const [feedOracle] = feedOracles;
  if (
    !sameAddress(uiDataProvider, CONTRACTS.uiPoolDataProvider) ||
    feedOracles.size !== 1 ||
    !sameAddress(wrapperOracle, feedOracle)
  ) {
    throw new IgraPriceError("Wrapper deployment binding mismatch");
  }
  if (!sameAddress(priceOracle, CONTRACTS.priceOracle) || !sameAddress(pool, CONTRACTS.poolProxy)) {
    throw new IgraPriceError("Pool provider binding mismatch");
  }
  assertUsdBase(currency, unit);
}

/**
 * Reserve prices as the consumer reports them with `updates` applied, in one eth_call at the pinned block.
 * `feedOracles` are the oracles the updated feeds read; the payload price is never used as a valuation.
 */
export async function consumeSignedPrices(
  pin: IgraPin,
  updates: readonly SignedUpdate[],
  feedOracles: ReadonlySet<string>
): Promise<ConsumedPrices> {
  await checkDeployment(pin, feedOracles);
  const applied = await applyUpdates(pin, updates, (offered) =>
    WRAPPER.encodeFunctionData("getReservesData", [offered.map(toWrapperTuple), CONTRACTS.poolAddressesProvider])
  );
  if (applied.data === null) return { offered: [], prices: new Map(), errors: applied.errors };
  const decoded = decodeConsumerPrices(
    applied.data,
    applied.offered.map((update) => update.asset)
  );
  return { offered: applied.offered, prices: decoded.prices, errors: new Map([...applied.errors, ...decoded.errors]) };
}

export interface StoredBaseOptions extends IgraReadOptions {
  /** Block to read at; the latest block when absent. */
  readonly blockTag?: number;
}

async function storedBasePin(provider: IgraPin["provider"], blockTag: number | undefined): Promise<IgraPin> {
  if (blockTag === undefined) return pinIgraBlock(provider);
  await assertIgraChain(provider);
  return { provider, blockTag };
}

async function readStoredBase(provider: IgraPin["provider"], blockTag: number | undefined): Promise<void> {
  const pin = await storedBasePin(provider, blockTag);
  const [currency, unit] = await Promise.all([
    readAt(pin, CONTRACTS.priceOracle, PRICE_ORACLE, "BASE_CURRENCY"),
    readAt(pin, CONTRACTS.priceOracle, PRICE_ORACLE, "BASE_CURRENCY_UNIT"),
  ]);
  assertUsdBase(currency, unit);
}

/** Throws an IgraPriceError unless the configured price oracle reports a USD / 1e8 base at `blockTag` or the latest block. */
export async function verifyStoredUsdBase(options: StoredBaseOptions = {}): Promise<void> {
  const { endpoints = IGRA_ENDPOINTS, timeouts = IGRA_TIMEOUTS, blockTag } = options;
  const provider = createIgraProvider(endpoints.rpcUrl, timeouts.rpcMs);
  try {
    await withIgraDeadline(readStoredBase(provider, blockTag), timeouts.callMs);
  } catch (error) {
    throw toIgraError(error);
  } finally {
    provider.destroy();
  }
}

async function readAccount(pin: IgraPin, offered: readonly SignedUpdate[], user: string): Promise<FreshIgraAccount> {
  await assertIgraChain(pin.provider);
  const applied = await applyUpdates(pin, offered, (updates) =>
    WRAPPER.encodeFunctionData("getUserAccountData", [
      updates.map(toWrapperTuple),
      CONTRACTS.poolAddressesProvider,
      user,
    ])
  );
  if (applied.data === null) throw new IgraPriceError("wrapper rejected every signed price");
  const values = AbiCoder.defaultAbiCoder().decode(ACCOUNT_DATA, applied.data).toArray();
  const [totalCollateralBase, totalDebtBase, availableBorrowsBase, currentLiquidationThreshold, ltv, healthFactor] =
    values.map(uint);
  return {
    accountData: { totalCollateralBase, totalDebtBase, availableBorrowsBase, currentLiquidationThreshold, ltv, healthFactor },
    offered: applied.offered,
    errors: applied.errors,
    blockNumber: pin.blockTag,
  };
}

/**
 * Pool account data of `user` with the offered updates of `fresh` applied, at the block `fresh` was read at.
 * Updates the wrapper rejects are dropped and named in `errors`; any other failure throws an IgraPriceError.
 */
export async function freshIgraAccountData(
  fresh: FreshIgraUpdates,
  user: string,
  options: IgraReadOptions = {}
): Promise<FreshIgraAccount> {
  const account = checksumAddress(user);
  if (account === null) throw new IgraPriceError("invalid user address");
  if (fresh.blockNumber === null || fresh.offered.length === 0) {
    throw new IgraPriceError("no fresh signed prices to apply");
  }
  const { endpoints = IGRA_ENDPOINTS, timeouts = IGRA_TIMEOUTS } = options;
  const provider = createIgraProvider(endpoints.rpcUrl, timeouts.rpcMs);
  try {
    const pin: IgraPin = { provider, blockTag: fresh.blockNumber };
    return await withIgraDeadline(readAccount(pin, fresh.offered, account), timeouts.callMs);
  } catch (error) {
    throw toIgraError(error);
  } finally {
    provider.destroy();
  }
}
