import { ethers } from "ethers";
import { CHAIN_ID, CONTRACTS, RPC_URL } from "./config.js";
import { consumeSignedPrices } from "./igra-consumer.js";
import { readError } from "./read-state.js";

export interface SignedUpdate {
  asset: string; assetId: string; price: bigint; timestamp: bigint;
  numSources: number; sourcesHash: string; signature: string; signer: string;
}
const SOURCE_ABI = ["function getSourceOfAsset(address) view returns(address)"];
const FEED_ABI = ["function oracle() view returns(address)", "function assetId() view returns(bytes32)"];
const ORACLE_ABI = ["function validSigner(address) view returns(bool)", "function updatePrice(bytes32,uint256,uint256,uint8,bytes32,bytes)"];
// Active signed-price route shared with the Robinhood read-only implementation.
const IGRA_NUNTIUS_PRICES_URL = "https://nuntius.kaskad.live/prices";

/** Shape checks supplement, never replace, deployed signer and freshness enforcement. */
export async function validateSignedUpdate(
  asset: string, assetId: string, raw: Record<string, unknown>, fallbackSigner: unknown,
  validSigner: (signer: string) => Promise<boolean>, simulate: (update: SignedUpdate) => Promise<unknown>,
): Promise<SignedUpdate> {
  const update = {
    asset, assetId, price: BigInt(String(raw.price)), timestamp: BigInt(String(raw.timestamp)),
    numSources: Number(raw.num_sources), sourcesHash: String(raw.sources_hash),
    signature: String(raw.signature), signer: String(raw.signer ?? fallbackSigner ?? ""),
  };
  if (String(raw.asset_id).toLowerCase() !== assetId.toLowerCase() || update.price <= 0n || update.timestamp <= 0n ||
      !Number.isInteger(update.numSources) || update.numSources < 1 || update.numSources > 255 ||
      !ethers.isHexString(update.sourcesHash, 32) || !ethers.isHexString(update.signature) ||
      !ethers.isAddress(update.signer)) throw new Error("Malformed signed price payload");
  if (!(await validSigner(update.signer))) throw new Error("Signed price signer is not authorized");
  // eth_call only: update acceptance is NOT consumer freshness or scale proof.
  // consumeSignedPrices must succeed before any payload can support valuation.
  await simulate(update);
  return update;
}

export async function freshIgraUpdates(addresses: string[]) {
  const updates = new Map<string, SignedUpdate>();
  const errors = new Map<string, string>();
  const consumerPrices = new Map<string, bigint>();
  const oracleAddresses = new Set<string>();
  if (CHAIN_ID !== 38833) return { updates, errors, consumerPrices };
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  try {
    const network = await provider.getNetwork();
    if (network.chainId !== BigInt(CHAIN_ID)) throw new Error("Igra price RPC chain mismatch");
    const response = await fetch(IGRA_NUNTIUS_PRICES_URL, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Signed price HTTP ${response.status}`);
    const body = await response.json() as { prices?: Record<string, unknown>[]; signer?: string };
    if (!Array.isArray(body.prices)) throw new Error("Missing signed prices array");
    const sourceOracle = new ethers.Contract(CONTRACTS.priceOracle, SOURCE_ABI, provider);
    await Promise.all(addresses.map(async (asset) => {
      const key = asset.toLowerCase();
      try {
        const source = await sourceOracle.getSourceOfAsset(asset);
        const feed = new ethers.Contract(source, FEED_ABI, provider);
        const assetId = String(await feed.assetId()).toLowerCase();
        const oracleAddress = String(await feed.oracle()).toLowerCase();
        oracleAddresses.add(oracleAddress);
        const oracle = new ethers.Contract(oracleAddress, ORACLE_ABI, provider);
        const candidates = body.prices!.filter(raw => String(raw.asset_id).toLowerCase() === assetId);
        if (candidates.length !== 1) throw new Error("Missing or duplicate signed asset payload");
        const update = await validateSignedUpdate(asset, assetId, candidates[0], body.signer,
          signer => oracle.validSigner(signer),
          u => oracle.updatePrice.staticCall(u.assetId, u.price, u.timestamp, u.numSources, u.sourcesHash, u.signature));
        updates.set(key, update);
      } catch (error) { errors.set(key, readError(error).reason); }
    }));
    if (updates.size) {
      const accepted = await consumeSignedPrices(provider, [...updates.values()], oracleAddresses);
      for (const [key, value] of accepted) consumerPrices.set(key, value);
    }
  } catch (error) {
    updates.clear();
    consumerPrices.clear();
    for (const asset of addresses) errors.set(asset.toLowerCase(), readError(error).reason);
  } finally { provider.destroy(); }
  return { updates, errors, consumerPrices };
}
