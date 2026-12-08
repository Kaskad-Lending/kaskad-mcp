import { ethers } from "ethers";

export const ROBINHOOD_CHAIN_ID = 4663n;
export const ROBINHOOD_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
export const ROBINHOOD_EXPLORER_URL = "https://robinhoodchain.blockscout.com";
export const ROBINHOOD_CONTRACTS = {
  poolProxy: "0x91D1D9294a5e735746FA3e68BF88286cA6c485d5",
  poolAddressesProvider: "0x3e9a28d988eE889B47bF257F0e103960721475d0",
  uiPoolDataProvider: "0x246d0527B89DA0126876De377666902647600EA9",
  uiDataProviderWrapper: "0xD0aeCb6d38a09C33d02396ed2D3b0F7eDcF8F669",
  priceOracle: "0x1fB1Bb18297467181a0698D2BA332B95cD13FB30",
  kaskadPriceOracle: "0xB4922b744cc395E05Cc962d55FA63FBab0599ec2",
} as const;
export const ROBINHOOD_TOKENS = {
  USDG: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
  WETH: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
  NVDA: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC",
  TSLA: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d",
  PONS: "0x39dBED3a2bd333467115dE45665cC57F813C4571",
  wtHOOD: "0xca678d0d69F9E815d1A4f4dF05C904b2DDE017f8",
  wtWMT: "0x23A0944e82766242dA76cb0f77e0b7812e5487EA",
  TIBBIR: "0x4db7374E966097be94C6680d49156D580F097Bbf",
} as const;
export const ROBINHOOD_TOKEN_BY_ADDRESS: Record<string, keyof typeof ROBINHOOD_TOKENS> = Object.fromEntries(Object.entries(ROBINHOOD_TOKENS).map(([symbol, address]) => [address.toLowerCase(), symbol as keyof typeof ROBINHOOD_TOKENS]));
export const ROBINHOOD_READ_ONLY_TOOLS = ["getProtocolInfo", "getMarkets", "getPosition", "getProtocolModes"] as const;
export function createRobinhoodProvider(): ethers.JsonRpcProvider { return new ethers.JsonRpcProvider(ROBINHOOD_RPC_URL, Number(ROBINHOOD_CHAIN_ID), { staticNetwork: true }); }
