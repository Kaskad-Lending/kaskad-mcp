import { Agent as HttpAgent } from "http";
import { Agent as HttpsAgent } from "https";
import { FetchRequest, JsonRpcProvider, makeError } from "ethers";
import type { JsonRpcPayload, JsonRpcResult } from "ethers";
import { RobinhoodErrorCode, RobinhoodReadError } from "./robinhood-codec.js";

export const ROBINHOOD_CHAIN_ID = 4663n;
export const ROBINHOOD_NETWORK = "Robinhood Chain";
const ROBINHOOD_RPC_URL = "https://rpc.mainnet.chain.robinhood.com";
export const ROBINHOOD_EXPLORER_URL = "https://robinhoodchain.blockscout.com";
const ROBINHOOD_NUNTIUS_URL = "https://nuntius.kaskad.live/prices";

export interface RobinhoodTimeouts {
  /** One JSON-RPC HTTP request. */
  readonly rpcMs: number;
  /** The signed price service request. */
  readonly priceServiceMs: number;
  /** One whole tool call. */
  readonly toolMs: number;
}

export const ROBINHOOD_TIMEOUTS: RobinhoodTimeouts = { rpcMs: 10_000, priceServiceMs: 8_000, toolMs: 30_000 };

export const ROBINHOOD_CONTRACTS = {
  poolProxy: "0x91D1D9294a5e735746FA3e68BF88286cA6c485d5",
  poolAddressesProvider: "0x3e9a28d988eE889B47bF257F0e103960721475d0",
  uiPoolDataProvider: "0x246d0527B89DA0126876De377666902647600EA9",
  uiDataProviderWrapper: "0xD0aeCb6d38a09C33d02396ed2D3b0F7eDcF8F669",
  priceOracle: "0x1fB1Bb18297467181a0698D2BA332B95cD13FB30",
  kaskadPriceOracle: "0xB4922b744cc395E05Cc962d55FA63FBab0599ec2",
} as const;

export enum RobinhoodTool {
  GetProtocolInfo = "getProtocolInfo",
  GetMarkets = "getMarkets",
  GetPosition = "getPosition",
  GetProtocolModes = "getProtocolModes",
}

/** The only JSON-RPC methods this server may send. */
export enum ReadRpcMethod {
  ChainId = "eth_chainId",
  BlockNumber = "eth_blockNumber",
  GetBlockByNumber = "eth_getBlockByNumber",
  Call = "eth_call",
}

const READ_RPC_METHODS: ReadonlySet<string> = new Set(Object.values(ReadRpcMethod));

export interface RobinhoodEndpoints {
  readonly rpcUrl: string;
  readonly nuntiusUrl: string;
}

export const ROBINHOOD_ENDPOINTS: RobinhoodEndpoints = {
  rpcUrl: ROBINHOOD_RPC_URL,
  nuntiusUrl: ROBINHOOD_NUNTIUS_URL,
};

/** JsonRpcProvider for one fixed chain that refuses every method outside ReadRpcMethod and owns its HTTP connections. */
export class ReadOnlyJsonRpcProvider extends JsonRpcProvider {
  readonly #closeConnections: () => void;

  constructor(
    rpcUrl: string = ROBINHOOD_RPC_URL,
    timeoutMs: number = ROBINHOOD_TIMEOUTS.rpcMs,
    chainId: bigint = ROBINHOOD_CHAIN_ID
  ) {
    const Agent = /^https:/i.test(rpcUrl) ? HttpsAgent : HttpAgent;
    const agent = new Agent({ keepAlive: true });
    const getUrl = FetchRequest.createGetUrlFunc({ agent });
    let open = true;
    const request = new FetchRequest(rpcUrl);
    request.timeout = timeoutMs;
    // ethers retries a throttled request by itself; once closed, such a retry must not open a connection.
    request.getUrlFunc = async (req, signal) => {
      if (!open) {
        throw makeError("provider destroyed; cancelled request", "UNSUPPORTED_OPERATION", { operation: "getUrl" });
      }
      return getUrl(req, signal);
    };
    // staticNetwork stops ethers from probing the chain id itself; readers verify it with an explicit eth_chainId.
    super(request, Number(chainId), { staticNetwork: true });
    this.#closeConnections = () => {
      open = false;
      agent.destroy();
    };
  }

  /** Also closes the provider's connections: ethers leaves the socket of a timed-out request open. */
  override destroy(): void {
    super.destroy();
    this.#closeConnections();
  }

  override async _send(payload: JsonRpcPayload | Array<JsonRpcPayload>): Promise<Array<JsonRpcResult>> {
    const payloads = Array.isArray(payload) ? payload : [payload];
    const blocked = payloads.find((item) => !READ_RPC_METHODS.has(item.method));
    if (blocked) {
      throw new RobinhoodReadError(
        RobinhoodErrorCode.MethodNotAllowed,
        `RPC method ${blocked.method} is not allowed by the read-only provider`
      );
    }
    return super._send(payload);
  }
}
