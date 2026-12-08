// ABI source: lending-monorepo 946aba48e302ce8de5030227fdb496a79c493df7,
// pkg/apps/interface/public/abis/IUiPoolDataProviderV3.05c9934ff1bcafc6.json.
// Wrapper source: src/ui/UiDataProviderWrapper.sol; deployed getters and ResultData
// are checked at runtime. Explorer had bytecode but no verified source/ABI.
import { ethers } from "ethers";
import { CONTRACTS, RPC_URL } from "./config.js";
import ABI from "./abi/IUiPoolDataProviderV3.json";
import type { SignedUpdate } from "./igra-prices.js";
const WRAPPER = new ethers.Interface([
  "error ResultData(bytes data)",
  "function oracle() view returns(address)", "function uiDataProvider() view returns(address)",
  "function getReservesData((bytes32 assetId,uint256 price,uint256 timestamp,uint8 numSources,bytes32 sourcesHash,bytes signature)[] prices,address provider)",
]);
const UI = new ethers.Interface(ABI);
export function assertUsdBase(currency: string, unit: bigint) {
  if (currency.toLowerCase() !== ethers.ZeroAddress || unit !== 100000000n)
    throw new Error("Unsupported oracle base denomination: expected USD / 1e8");
}
export async function verifyUsdBase(provider: ethers.JsonRpcProvider, blockTag?: number) {
  const oracle = new ethers.Contract(CONTRACTS.priceOracle, ["function BASE_CURRENCY() view returns(address)", "function BASE_CURRENCY_UNIT() view returns(uint256)"], provider);
  assertUsdBase(await oracle.BASE_CURRENCY({blockTag}), await oracle.BASE_CURRENCY_UNIT({blockTag}));
}
export function decodeConsumerPrices(data: string, addresses: string[]): Map<string, bigint> {
  const parsed = WRAPPER.parseError(data);
  if (!parsed || parsed.name !== "ResultData") throw new Error("Consumer rejected signed prices");
  const [reserves, base] = UI.decodeFunctionResult("getReservesData", parsed.args[0]);
  if (base.marketReferenceCurrencyUnit !== 100000000n || base.marketReferenceCurrencyPriceInUsd !== 100000000n)
    throw new Error("Consumer base scale mismatch: expected USD / 1e8");
  const prices = new Map<string, bigint>();
  for (const address of addresses) {
    const matches = reserves.filter((r: any) => r.underlyingAsset.toLowerCase() === address.toLowerCase());
    if (matches.length !== 1 || matches[0].priceInMarketReferenceCurrency <= 0n) throw new Error("Missing/invalid consumer reserve price");
    prices.set(address.toLowerCase(), matches[0].priceInMarketReferenceCurrency);
  }
  return prices;
}
/** Updates and consuming AaveOracle read share ONE eth_call. Never use payload price as valuation. */
export async function consumeSignedPrices(provider: ethers.JsonRpcProvider, updates: SignedUpdate[], oracleAddresses: Set<string>) {
  const blockTag = await provider.getBlockNumber();
  await verifyUsdBase(provider, blockTag);
  const wrapper = new ethers.Contract(CONTRACTS.uiDataProviderWrapper, WRAPPER, provider);
  if ((await wrapper.uiDataProvider({blockTag})).toLowerCase() !== CONTRACTS.uiPoolDataProvider.toLowerCase() ||
      oracleAddresses.size !== 1 || !oracleAddresses.has((await wrapper.oracle({blockTag})).toLowerCase()))
    throw new Error("Wrapper deployment binding mismatch");
  const registry = new ethers.Contract(CONTRACTS.poolAddressesProvider, ["function getPriceOracle() view returns(address)", "function getPool() view returns(address)"], provider);
  if ((await registry.getPriceOracle({blockTag})).toLowerCase() !== CONTRACTS.priceOracle.toLowerCase() ||
      (await registry.getPool({blockTag})).toLowerCase() !== CONTRACTS.poolProxy.toLowerCase()) throw new Error("Pool provider binding mismatch");
  const data = WRAPPER.encodeFunctionData("getReservesData", [updates.map(u => [u.assetId,u.price,u.timestamp,u.numSources,u.sourcesHash,u.signature]), CONTRACTS.poolAddressesProvider]);
  try {
    await provider.call({to: CONTRACTS.uiDataProviderWrapper, data, blockTag});
  } catch (error) {
    const e = error as any;
    const raw = e?.data ?? e?.info?.error?.data;
    if (typeof raw !== "string") throw error;
    return decodeConsumerPrices(raw, updates.map(u => u.asset));
  }
  throw new Error("Wrapper returned normally without ResultData");
}

export async function verifyStoredUsdBase() {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  try { await verifyUsdBase(provider); } finally { provider.destroy(); }
}
