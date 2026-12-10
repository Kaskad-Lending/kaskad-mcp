// Fresh signed prices for Igra Mainnet reserves: each update is checked against its feed, the wall clock, the
// oracle's signer set and an updatePrice eth_call, then valued only by the consumer, all at one pinned block.
import { Interface, ZeroAddress } from "ethers";
import {
  CHAIN_ID,
  CONTRACTS,
  IGRA_ENDPOINTS,
  IGRA_MAINNET_CHAIN_ID,
  IGRA_TIMEOUTS,
  IS_TESTNET,
  SIGNED_PRICE_MAX_AGE_SECONDS,
  SIGNED_PRICE_MAX_FUTURE_SECONDS,
} from "./config.js";
import { consumeSignedPrices } from "./igra-consumer.js";
import type { ConsumedPrices } from "./igra-consumer.js";
import {
  IgraPriceError,
  callAt,
  checksumAddress,
  createIgraProvider,
  igraErrorText,
  pinIgraBlock,
  readAt,
  sameAddress,
  withIgraDeadline,
} from "./igra-provider.js";
import type { IgraPin, IgraReadOptions } from "./igra-provider.js";
import { PriceSource, parseSignedUpdate, revertDataOf, revertName, toWrapperTuple } from "./robinhood-codec.js";
import { MAX_PRICE_RESPONSE_BYTES, bodyText } from "./robinhood-read.js";

const SOURCE_ORACLE = new Interface(["function getSourceOfAsset(address) view returns (address)"]);
const FEED = new Interface(["function oracle() view returns (address)", "function assetId() view returns (bytes32)"]);
const SIGNED_ORACLE = new Interface([
  "function validSigner(address) view returns (bool)",
  "function updatePrice(bytes32,uint256,uint256,uint8,bytes32,bytes)",
]);

export interface SignedUpdate {
  asset: string;
  assetId: string;
  price: bigint;
  timestamp: bigint;
  numSources: number;
  sourcesHash: string;
  signature: string;
  signer: string;
}

export interface IgraAssetPrice {
  /** USD price with 8 decimals as the consumer reports it. */
  readonly price: bigint;
  /** FreshSigned only when the consumer reports exactly the signed price. */
  readonly source: PriceSource.FreshSigned | PriceSource.Stored;
  /** Signing time of the applied update; null for a stored price. */
  readonly signedAt: bigint | null;
}

/** Maps are keyed by lower-case reserve address. */
export interface FreshIgraUpdates {
  /** Applied updates: the consumer reports exactly their price. */
  readonly updates: Map<string, SignedUpdate>;
  /** Why an asset has no fresh price; an asset keeps its first error. */
  readonly errors: Map<string, string>;
  /** Positive consumer prices with `offered` applied. */
  readonly consumerPrices: Map<string, bigint>;
  readonly prices: Map<string, IgraAssetPrice>;
  /** Updates of the consumer call that produced `consumerPrices`. */
  readonly offered: SignedUpdate[];
  /** Block every eth_call was sent at; null when none was pinned. */
  readonly blockNumber: number | null;
}

export interface FreshIgraOptions extends IgraReadOptions {
  /** Wall clock in milliseconds since the epoch. */
  readonly now?: () => number;
}

interface PricePayload {
  readonly entries: readonly unknown[];
  readonly signer: unknown;
}

interface Candidate {
  readonly update: SignedUpdate;
  /** Lower-case oracle the asset's feed reads. */
  readonly oracle: string;
}

/** State of one freshIgraUpdates call; an asset's first error is never overwritten. */
class PriceRead {
  readonly updates = new Map<string, SignedUpdate>();
  readonly errors = new Map<string, string>();
  readonly consumerPrices = new Map<string, bigint>();
  readonly prices = new Map<string, IgraAssetPrice>();
  offered: SignedUpdate[] = [];
  blockNumber: number | null = null;

  /** `assets`: requested address by lower-case key. */
  constructor(readonly assets: ReadonlyMap<string, string>) {}

  fail(key: string, message: string): void {
    if (!this.errors.has(key)) this.errors.set(key, message);
  }

  /** Drops every price; assets without an error get `message`. */
  failBatch(message: string): FreshIgraUpdates {
    this.updates.clear();
    this.consumerPrices.clear();
    this.prices.clear();
    this.offered = [];
    for (const key of this.assets.keys()) this.fail(key, message);
    return this.snapshot();
  }

  record(consumed: ConsumedPrices): void {
    for (const [key, message] of consumed.errors) this.fail(key, message);
    for (const update of consumed.offered) {
      const key = update.asset.toLowerCase();
      const price = consumed.prices.get(key);
      if (price === undefined) continue;
      const applied = price === update.price;
      this.consumerPrices.set(key, price);
      this.prices.set(
        key,
        applied
          ? { price, source: PriceSource.FreshSigned, signedAt: update.timestamp }
          : { price, source: PriceSource.Stored, signedAt: null }
      );
      if (applied) this.updates.set(key, update);
    }
    this.offered = [...consumed.offered];
  }

  /** Copies, so work still running after a deadline cannot change a returned result. */
  snapshot(): FreshIgraUpdates {
    return {
      updates: new Map(this.updates),
      errors: new Map(this.errors),
      consumerPrices: new Map(this.consumerPrices),
      prices: new Map(this.prices),
      offered: [...this.offered],
      blockNumber: this.blockNumber,
    };
  }
}

/** Price service entries; throws a short IgraPriceError for any transport, status, size or shape failure. */
async function fetchPricePayload(url: string, timeoutMs: number, cancel: AbortSignal): Promise<PricePayload> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let text: string | null;
  try {
    const response = await fetch(url, {
      redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.any([timeout, cancel]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new IgraPriceError(`price service HTTP ${response.status}`);
    }
    text = await bodyText(response, MAX_PRICE_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof IgraPriceError) throw error;
    throw new IgraPriceError(timeout.aborted ? "price service timeout" : "price service request failed", {
      cause: error,
    });
  }
  if (text === null) throw new IgraPriceError("price service response too large");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new IgraPriceError("price service response is not JSON", { cause: error });
  }
  const { prices, signer } = (typeof body === "object" && body !== null ? body : {}) as {
    prices?: unknown;
    signer?: unknown;
  };
  if (!Array.isArray(prices)) throw new IgraPriceError("price service response has no prices array");
  return { entries: prices, signer };
}

function entryField(entry: unknown, name: string): unknown {
  return typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>)[name] : undefined;
}

/** The single payload entry for `assetId`, shape-checked; Igra also refuses a zero price, source count or time. */
function selectUpdate(asset: string, assetId: string, payload: PricePayload): SignedUpdate {
  const matches = payload.entries.filter((entry) => {
    const id = entryField(entry, "asset_id");
    return typeof id === "string" && id.toLowerCase() === assetId;
  });
  if (matches.length === 0) throw new IgraPriceError("no signed price for asset");
  if (matches.length > 1) throw new IgraPriceError("duplicate signed price for asset");
  const parsed = parseSignedUpdate(matches[0]);
  const signer = checksumAddress(entryField(matches[0], "signer") ?? payload.signer);
  if (parsed === null || signer === null || parsed.price === 0n || parsed.timestamp === 0n || parsed.numSources === 0) {
    throw new IgraPriceError("malformed signed price payload");
  }
  return { asset, ...parsed, signer };
}

/** Wall-clock freshness; the chain's block time is never used. */
function checkFreshness(timestamp: bigint, nowSeconds: bigint): void {
  if (timestamp > nowSeconds + SIGNED_PRICE_MAX_FUTURE_SECONDS) {
    throw new IgraPriceError("signed price timestamp is in the future");
  }
  if (timestamp < nowSeconds - SIGNED_PRICE_MAX_AGE_SECONDS) throw new IgraPriceError("signed price is too old");
}

/** eth_call of updatePrice at the pinned block; a revert is reported by error name or selector only. */
async function simulateUpdate(pin: IgraPin, oracle: string, update: SignedUpdate): Promise<void> {
  try {
    await callAt(pin, oracle, SIGNED_ORACLE.encodeFunctionData("updatePrice", toWrapperTuple(update)));
  } catch (error) {
    const revert = revertDataOf(error);
    if (revert === null) throw error;
    throw new IgraPriceError(`updatePrice reverted: ${revertName(revert)}`, { cause: error });
  }
}

async function prepareUpdate(pin: IgraPin, asset: string, payload: PricePayload, nowSeconds: bigint): Promise<Candidate> {
  const feed = await readAt(pin, CONTRACTS.priceOracle, SOURCE_ORACLE, "getSourceOfAsset", [asset]);
  if (typeof feed !== "string" || sameAddress(feed, ZeroAddress)) throw new IgraPriceError("no price source for asset");
  const [assetId, oracle] = await Promise.all([readAt(pin, feed, FEED, "assetId"), readAt(pin, feed, FEED, "oracle")]);
  if (typeof assetId !== "string" || typeof oracle !== "string") {
    throw new IgraPriceError("contract returned undecodable data");
  }
  const update = selectUpdate(asset, assetId.toLowerCase(), payload);
  checkFreshness(update.timestamp, nowSeconds);
  if ((await readAt(pin, oracle, SIGNED_ORACLE, "validSigner", [update.signer])) !== true) {
    throw new IgraPriceError("signed price signer is not authorized");
  }
  await simulateUpdate(pin, oracle, update);
  return { update, oracle: oracle.toLowerCase() };
}

async function readFresh(
  read: PriceRead,
  provider: IgraPin["provider"],
  options: Required<FreshIgraOptions>,
  cancel: AbortSignal
): Promise<void> {
  const [pin, payload] = await Promise.all([
    pinIgraBlock(provider),
    fetchPricePayload(options.endpoints.signedPricesUrl, options.timeouts.priceServiceMs, cancel),
  ]);
  read.blockNumber = pin.blockTag;
  const nowSeconds = BigInt(Math.floor(options.now() / 1000));
  const pending = [...read.assets].filter(([key]) => !read.errors.has(key));
  const candidates = await Promise.all(
    pending.map(async ([key, asset]) => {
      try {
        return await prepareUpdate(pin, asset, payload, nowSeconds);
      } catch (error) {
        read.fail(key, igraErrorText(error));
        return null;
      }
    })
  );
  const accepted = candidates.filter((candidate): candidate is Candidate => candidate !== null);
  if (accepted.length === 0) return;
  read.record(
    await consumeSignedPrices(
      pin,
      accepted.map((candidate) => candidate.update),
      new Set(accepted.map((candidate) => candidate.oracle))
    )
  );
}

/**
 * Fresh signed prices of `addresses` on Igra Mainnet; never throws. A failure of one asset is reported in `errors`
 * for that asset only; a failure of the price service, chain, deployment or deadline is reported for every asset.
 */
export async function freshIgraUpdates(
  addresses: readonly string[],
  options: FreshIgraOptions = {}
): Promise<FreshIgraUpdates> {
  const read = new PriceRead(new Map(addresses.map((address) => [address.toLowerCase(), address])));
  if (IS_TESTNET) return read.snapshot();
  if (CHAIN_ID !== IGRA_MAINNET_CHAIN_ID) return read.failBatch(`signed prices disabled: chain id ${CHAIN_ID}`);
  if (checksumAddress(CONTRACTS.uiDataProviderWrapper) === null) {
    return read.failBatch("Igra wrapper address not configured");
  }
  for (const [key, asset] of read.assets) {
    if (checksumAddress(asset) === null) read.fail(key, "invalid asset address");
  }
  if (read.errors.size === read.assets.size) return read.snapshot();
  const resolved: Required<FreshIgraOptions> = {
    endpoints: options.endpoints ?? IGRA_ENDPOINTS,
    timeouts: options.timeouts ?? IGRA_TIMEOUTS,
    now: options.now ?? Date.now,
  };
  const provider = createIgraProvider(resolved.endpoints.rpcUrl, resolved.timeouts.rpcMs);
  const cancel = new AbortController();
  try {
    await withIgraDeadline(readFresh(read, provider, resolved, cancel.signal), resolved.timeouts.callMs);
    return read.snapshot();
  } catch (error) {
    return read.failBatch(igraErrorText(error));
  } finally {
    cancel.abort();
    provider.destroy();
  }
}
