// Offline stand-in for the Igra JSON-RPC endpoint; the price service stand-in is shared with the Robinhood tests.
// Requiring this file configures Igra Mainnet with fake contract addresses before the compiled config loads.
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { AbiCoder, Interface, ZeroAddress, id } = require("ethers");
const { fakeAddress, jsonReply, priceEntry, startPriceService, statusReply } = require("./robinhood-stub.js");

const DIST = path.resolve(__dirname, "../../dist");
const PRICE_ORACLE = fakeAddress("c1");
const POOL = fakeAddress("c2");
const POOL_ADDRESSES_PROVIDER = fakeAddress("c3");
const UI_POOL_DATA_PROVIDER = fakeAddress("c4");
const WRAPPER = fakeAddress("c5");
const SIGNED_ORACLE = fakeAddress("c6");
const SIGNER = fakeAddress("c7");
const REWARDS_CONTROLLER = fakeAddress("c8");
const KASKAD_STRATEGY = fakeAddress("c9");
const ST_KSKD_VAULT = fakeAddress("ca");
/** Reward token; priced by the stored oracle, not a reserve. */
const KSKD = fakeAddress("d6");
const USER = fakeAddress("a1");
/** Symbol and decimals of reserves d1..d5, mapped to the configured tokens of the same name. */
const RESERVE_TOKENS = [
  ["USDC", 6],
  ["USDT", 6],
  ["WETH", 18],
  ["CBBTC", 8],
  ["IKAS", 18],
];
// Discard port: anything not pointed at a stand-in is refused locally instead of reaching a public endpoint.
const UNREACHABLE_URL = "http://127.0.0.1:9/";
/** Fixed wall clock of the in-process tests, in seconds. */
const NOW = 1_900_000_000n;
const USD_UNIT = 10n ** 8n;
/** Fast limits for in-process reads. */
const TIMEOUTS = { rpcMs: 2_000, priceServiceMs: 2_000, callMs: 5_000 };
/** Synthetic revert data that no ABI in this repository decodes, reported only by its selector. */
const UNKNOWN_ERROR = "0xffffffff";

/** Mainnet env with fake contracts and unreachable endpoints; `overrides` win, undefined deletes. */
function igraEnv(overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("KASKAD_")));
  Object.assign(env, {
    KASKAD_NETWORK: "mainnet",
    KASKAD_RPC_URL: UNREACHABLE_URL,
    KASKAD_SIGNED_PRICES_URL: UNREACHABLE_URL,
    KASKAD_CONTRACT_PRICE_ORACLE: PRICE_ORACLE,
    KASKAD_CONTRACT_POOL_PROXY: POOL,
    KASKAD_CONTRACT_POOL_ADDRESSES_PROVIDER: POOL_ADDRESSES_PROVIDER,
    KASKAD_CONTRACT_UI_POOL_DATA_PROVIDER: UI_POOL_DATA_PROVIDER,
    KASKAD_CONTRACT_UI_DATA_PROVIDER_WRAPPER: WRAPPER,
    KASKAD_CONTRACT_REWARDS_CONTROLLER: REWARDS_CONTROLLER,
    KASKAD_CONTRACT_KASKAD_STRATEGY: KASKAD_STRATEGY,
    KASKAD_CONTRACT_ST_KSKD_VAULT: ST_KSKD_VAULT,
    KASKAD_TOKEN_KSKD: KSKD,
    ...Object.fromEntries(RESERVE_TOKENS.map(([symbol], index) => [`KASKAD_TOKEN_${symbol}`, fakeAddress(`d${index + 1}`)])),
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

for (const name of Object.keys(process.env)) {
  if (name.startsWith("KASKAD_")) delete process.env[name];
}
Object.assign(process.env, igraEnv());
const config = require("../../dist/config.js");
assert.equal(config.NETWORK, "mainnet");
assert.equal(config.CONTRACTS.uiDataProviderWrapper, WRAPPER);

const coder = AbiCoder.defaultAbiCoder();
const PRICE_UPDATES =
  "(bytes32 assetId,uint256 price,uint256 timestamp,uint8 numSources,bytes32 sourcesHash,bytes signature)[]";
const ORACLE_ABI = new Interface([
  "function getSourceOfAsset(address) view returns (address)",
  "function getAssetPrice(address) view returns (uint256)",
  "function BASE_CURRENCY() view returns (address)",
  "function BASE_CURRENCY_UNIT() view returns (uint256)",
]);
const POOL_ABI = new Interface(require(path.join(DIST, "abi/Pool.json")));
const RESERVE_DATA = POOL_ABI.getFunction("getReserveData").outputs[0].components;
const ERC20_ABI = new Interface(require(path.join(DIST, "abi/ERC20.json")));
const REWARDS_ABI = new Interface(require(path.join(DIST, "abi/KaskadRewardsController.json")));
const STRATEGY_ABI = new Interface([
  "function userEpochState(address) view returns (uint256,uint256,uint256,uint64,uint64,uint64,bool,bool)",
  "function supplierUptimeThresholdBps() view returns (uint16)",
  "function borrowerUptimeThresholdBps() view returns (uint16)",
]);
const REGISTRY_ABI = new Interface([
  "function getPriceOracle() view returns (address)",
  "function getPool() view returns (address)",
]);
const FEED_ABI = new Interface([
  "function assetId() view returns (bytes32)",
  "function oracle() view returns (address)",
]);
const SIGNED_ORACLE_ABI = new Interface([
  "function validSigner(address) view returns (bool)",
  "function updatePrice(bytes32,uint256,uint256,uint8,bytes32,bytes)",
]);
const WRAPPER_ABI = new Interface([
  "error ResultData(bytes data)",
  "error PriceUpdateFailed(bytes32 assetId, bytes reason)",
  "function oracle() view returns (address)",
  "function uiDataProvider() view returns (address)",
  `function getReservesData(${PRICE_UPDATES} prices, address provider)`,
  `function getUserAccountData(${PRICE_UPDATES} prices, address provider, address user)`,
]);
const ERRORS_ABI = new Interface(["error StaleObservation()", "error FutureObservation()"]);
const UI_ABI = new Interface(require(path.join(DIST, "abi/IUiPoolDataProviderV3.json")));
const RESERVE_COMPONENTS = UI_ABI.getFunction("getReservesData").outputs[0].arrayChildren.components;

const STALE_OBSERVATION = ERRORS_ABI.encodeErrorResult("StaleObservation", []);
const FUTURE_OBSERVATION = ERRORS_ABI.encodeErrorResult("FutureObservation", []);

class Revert extends Error {
  constructor(data) {
    super("execution reverted");
    this.rpcError = { code: 3, message: "execution reverted", data };
  }
}

const sameAddress = (left, right) => typeof left === "string" && left.toLowerCase() === right.toLowerCase();

const RAY = 10n ** 27n;

/** Reserve `d<index>` with a signed feed, 1M supplied, 250k borrowed, 3% / 5% rates and a 10% reserve factor. */
function reserveAsset(index, symbol, decimals) {
  const unit = 10n ** BigInt(decimals);
  return {
    address: fakeAddress(`d${index}`),
    // null: the price oracle has no source for the asset.
    feed: fakeAddress(`e${index}`),
    assetId: id(`ASSET${index}/USD`).toLowerCase(),
    signedPrice: BigInt(index) * 100_000_000n + 1n,
    storedPrice: BigInt(index) * 100_000_000n,
    symbol,
    decimals,
    aToken: fakeAddress(`${index}a`),
    debtToken: fakeAddress(`${index}b`),
    totalSupply: 1_000_000n * unit,
    totalBorrow: 250_000n * unit,
    // Balances of every account.
    supplied: 0n,
    borrowed: 0n,
    liquidityRate: (3n * RAY) / 100n,
    borrowRate: (5n * RAY) / 100n,
    reserveFactorBps: 1_000n,
  };
}

/**
 * Five reserves with signed feeds of one signed oracle; the consumer reports the offered price, else the stored one.
 * Every account supplies 1000 USDC and borrows 0.5 WETH.
 */
function createChain() {
  const assets = RESERVE_TOKENS.map(([symbol, decimals], index) => reserveAsset(index + 1, symbol, decimals));
  assets[0].supplied = 1_000_000_000n;
  assets[2].borrowed = 5n * 10n ** 17n;
  return {
    chainId: 38833n,
    blockNumber: 2_000_000,
    // Added to the block number after each eth_blockNumber.
    blockStep: 0,
    assets,
    contracts: {
      wrapper: WRAPPER,
      priceOracle: PRICE_ORACLE,
      poolAddressesProvider: POOL_ADDRESSES_PROVIDER,
      pool: POOL,
      rewardsController: REWARDS_CONTROLLER,
      kaskadStrategy: KASKAD_STRATEGY,
      stKSKDVault: ST_KSKD_VAULT,
    },
    kskd: KSKD,
    kskdPrice: 5_000_000n,
    // Pool's own getUserAccountData; `account` is the wrapper's signed valuation.
    storedAccount: [9_000_000_000n, 4_000_000_000n, 2_000_000_000n, 8_000n, 7_500n, 15n * 10n ** 17n],
    accruedKSKD: 0n,
    epochState: [7n, 0n, 0n, 1_800_000_000n, 0n, 0n, true, false],
    uptimeThresholdsBps: [8_000n, 9_000n],
    stakedShares: 15n * 10n ** 17n,
    signers: new Set([SIGNER.toLowerCase()]),
    feedOracle: SIGNED_ORACLE,
    wrapperOracle: SIGNED_ORACLE,
    wrapperUiDataProvider: UI_POOL_DATA_PROVIDER,
    registryOracle: PRICE_ORACLE,
    registryPool: POOL,
    baseCurrency: ZeroAddress,
    baseUnit: USD_UNIT,
    resultBase: { unit: USD_UNIT, priceInUsd: USD_UNIT },
    account: [10_000_000_000n, 4_000_000_000n, 2_000_000_000n, 8_000n, 7_500n, 2n * 10n ** 18n],
    // Failure switches, all off by default.
    silent: false,
    // Answer eth_chainId and eth_blockNumber, never a batch that holds an eth_call.
    silentCalls: false,
    rawChainId: null,
    // assetId → revert data of its updatePrice simulation.
    updateReverts: new Map(),
    // assetId → inner reason of the wrapper's PriceUpdateFailed revert.
    rejectAssetIds: new Map(),
    // Revert data the wrapper sends instead of its result.
    wrapperRevertData: null,
    // Cut the wrapper's ResultData payload to 32 bytes.
    truncateResult: false,
    // Lower-case reserve address → price the consumer reports regardless of the offered updates.
    consumerPrices: new Map(),
    // Lower-case reserve addresses the consumer leaves out.
    omitReserves: new Set(),
    // Lower-case token address → revert data of its stored getAssetPrice.
    storedPriceReverts: new Map(),
    // Revert data of the pool's getUserAccountData; null answers it.
    storedAccountRevert: null,
    rewardsReverts: false,
    // Selectors of eth_calls never answered, nor is any batch holding one.
    silentSelectors: new Set(),
    // Selectors of eth_calls whose connection is closed unanswered, as is that of any batch holding one.
    droppedSelectors: new Set(),
    // Selectors of eth_calls answered with HTTP 503, as is any batch holding one.
    httpErrorSelectors: new Set(),
    // Selectors of eth_calls answered with HTTP 200 and a body that is not JSON, as is any batch holding one.
    nonJsonSelectors: new Set(),
    // Message of a JSON-RPC error (code -32000) that answers `request` instead of its result; null answers it.
    rpcErrorMessage: () => null,
    // On the first request `outageStarts(items)` accepts: drop every connection and refuse new ones for this many milliseconds.
    outageMs: 0,
    outageStarts: (items) => items.some((item) => item.method === "eth_call"),
    outages: 0,
    // { method, to, selector, blockTag } per JSON-RPC request.
    requests: [],
    // { name, assetIds, user } per wrapper simulation.
    wrapperCalls: [],
  };
}

/** Price service body with one fresh entry per asset, signed at `timestamp`. */
function signedPayload(chain, timestamp = NOW - 30n) {
  return { signer: SIGNER, prices: chain.assets.map((asset) => priceEntry(asset.assetId, asset.signedPrice, timestamp)) };
}

function reserveRow(asset, price) {
  return RESERVE_COMPONENTS.map((component) => {
    if (component.name === "underlyingAsset") return asset;
    if (component.name === "priceInMarketReferenceCurrency") return price;
    if (component.type === "address") return ZeroAddress;
    if (component.type === "string") return "";
    if (component.type === "bool") return false;
    return 0n;
  });
}

function reservesResult(chain, offered) {
  const rows = chain.assets
    .filter((asset) => !chain.omitReserves.has(asset.address.toLowerCase()))
    .map((asset) => {
      const update = offered.find((candidate) => candidate.assetId === asset.assetId);
      const price = chain.consumerPrices.get(asset.address.toLowerCase()) ?? update?.price ?? asset.storedPrice;
      return reserveRow(asset.address, price);
    });
  const base = [chain.resultBase.unit, chain.resultBase.priceInUsd, 0n, 8];
  return UI_ABI.encodeFunctionResult("getReservesData", [rows, base]);
}

function callWrapper(chain, data) {
  const call = parseCall(WRAPPER_ABI, data);
  if (call.name === "oracle") return WRAPPER_ABI.encodeFunctionResult("oracle", [chain.wrapperOracle]);
  if (call.name === "uiDataProvider") {
    return WRAPPER_ABI.encodeFunctionResult("uiDataProvider", [chain.wrapperUiDataProvider]);
  }
  const offered = call.args.prices.map((update) => ({ assetId: update.assetId.toLowerCase(), price: update.price }));
  chain.wrapperCalls.push({
    name: call.name,
    assetIds: offered.map((update) => update.assetId),
    user: call.name === "getUserAccountData" ? call.args.user : null,
  });
  const rejected = offered.find((update) => chain.rejectAssetIds.has(update.assetId));
  if (rejected !== undefined) {
    const reason = chain.rejectAssetIds.get(rejected.assetId);
    throw new Revert(WRAPPER_ABI.encodeErrorResult("PriceUpdateFailed", [rejected.assetId, reason]));
  }
  if (chain.wrapperRevertData !== null) throw new Revert(chain.wrapperRevertData);
  const inner =
    call.name === "getReservesData" ? reservesResult(chain, offered) : coder.encode(Array(6).fill("uint256"), chain.account);
  throw new Revert(WRAPPER_ABI.encodeErrorResult("ResultData", [chain.truncateResult ? inner.slice(0, 66) : inner]));
}

/** Parsed call of `data`; a selector outside `abi` reverts without data, like a contract without that function. */
function parseCall(abi, data) {
  const call = abi.parseTransaction({ data });
  if (call === null) throw new Revert("0x");
  return call;
}

const assetAt = (chain, address) => chain.assets.find((candidate) => sameAddress(address, candidate.address));

function callPriceOracle(chain, data) {
  const call = parseCall(ORACLE_ABI, data);
  if (call.name === "BASE_CURRENCY") return ORACLE_ABI.encodeFunctionResult(call.name, [chain.baseCurrency]);
  if (call.name === "BASE_CURRENCY_UNIT") return ORACLE_ABI.encodeFunctionResult(call.name, [chain.baseUnit]);
  const asset = assetAt(chain, call.args[0]);
  if (call.name === "getSourceOfAsset") return ORACLE_ABI.encodeFunctionResult(call.name, [asset?.feed ?? ZeroAddress]);
  const price = sameAddress(call.args[0], chain.kskd) ? chain.kskdPrice : asset?.storedPrice;
  const revert = chain.storedPriceReverts.get(call.args[0].toLowerCase());
  if (price === undefined || revert !== undefined) throw new Revert(revert ?? "0x");
  return ORACLE_ABI.encodeFunctionResult(call.name, [price]);
}

function callPool(chain, data) {
  const call = parseCall(POOL_ABI, data);
  if (call.name === "getReservesList") return POOL_ABI.encodeFunctionResult(call.name, [chain.assets.map((asset) => asset.address)]);
  if (call.name === "getUserAccountData") {
    if (chain.storedAccountRevert !== null) throw new Revert(chain.storedAccountRevert);
    return POOL_ABI.encodeFunctionResult(call.name, chain.storedAccount);
  }
  const asset = call.name === "getReserveData" ? assetAt(chain, call.args[0]) : undefined;
  if (asset === undefined) throw new Revert("0x");
  const fields = {
    configuration: [asset.reserveFactorBps << 64n],
    currentLiquidityRate: asset.liquidityRate,
    currentVariableBorrowRate: asset.borrowRate,
    aTokenAddress: asset.aToken,
    variableDebtTokenAddress: asset.debtToken,
  };
  const row = RESERVE_DATA.map((component) => fields[component.name] ?? (component.type === "address" ? ZeroAddress : 0n));
  return POOL_ABI.encodeFunctionResult(call.name, [row]);
}

/** ERC-20 view values of `to`: a reserve, its aToken or debt token, or the stKSKD vault; null for any other address. */
function tokenAt(chain, to) {
  for (const asset of chain.assets) {
    if (sameAddress(to, asset.address)) return { decimals: asset.decimals, symbol: asset.symbol, totalSupply: 0n, balanceOf: 0n };
    if (sameAddress(to, asset.aToken)) return { decimals: asset.decimals, symbol: `a${asset.symbol}`, totalSupply: asset.totalSupply, balanceOf: asset.supplied };
    if (sameAddress(to, asset.debtToken)) return { decimals: asset.decimals, symbol: `d${asset.symbol}`, totalSupply: asset.totalBorrow, balanceOf: asset.borrowed };
  }
  if (sameAddress(to, chain.contracts.stKSKDVault)) return { decimals: 18, symbol: "stKSKD", totalSupply: chain.stakedShares, balanceOf: chain.stakedShares };
  return null;
}

function callRewards(chain, data) {
  const call = parseCall(REWARDS_ABI, data);
  if (call.name !== "getClaimableRewards" || chain.rewardsReverts) throw new Revert("0x");
  return REWARDS_ABI.encodeFunctionResult(call.name, [[chain.kskd], [chain.accruedKSKD]]);
}

function callStrategy(chain, data) {
  const call = parseCall(STRATEGY_ABI, data);
  if (call.name === "userEpochState") return STRATEGY_ABI.encodeFunctionResult(call.name, chain.epochState);
  const [supplier, borrower] = chain.uptimeThresholdsBps;
  return STRATEGY_ABI.encodeFunctionResult(call.name, [call.name === "supplierUptimeThresholdBps" ? supplier : borrower]);
}

function callSignedOracle(chain, data) {
  const call = parseCall(SIGNED_ORACLE_ABI, data);
  if (call.name === "validSigner") {
    return SIGNED_ORACLE_ABI.encodeFunctionResult("validSigner", [chain.signers.has(call.args[0].toLowerCase())]);
  }
  const revert = chain.updateReverts.get(call.args[0].toLowerCase());
  if (revert !== undefined) throw new Revert(revert);
  return "0x";
}

function ethCall(chain, to, data) {
  const { contracts } = chain;
  if (sameAddress(to, contracts.wrapper)) return callWrapper(chain, data);
  if (sameAddress(to, contracts.priceOracle)) return callPriceOracle(chain, data);
  if (sameAddress(to, contracts.poolAddressesProvider)) {
    const call = parseCall(REGISTRY_ABI, data);
    const value = call.name === "getPool" ? chain.registryPool : chain.registryOracle;
    return REGISTRY_ABI.encodeFunctionResult(call.name, [value]);
  }
  if (sameAddress(to, SIGNED_ORACLE)) return callSignedOracle(chain, data);
  if (sameAddress(to, contracts.pool)) return callPool(chain, data);
  if (sameAddress(to, contracts.rewardsController)) return callRewards(chain, data);
  if (sameAddress(to, contracts.kaskadStrategy)) return callStrategy(chain, data);
  const asset = chain.assets.find((candidate) => candidate.feed !== null && sameAddress(to, candidate.feed));
  if (asset !== undefined) {
    const call = parseCall(FEED_ABI, data);
    const value = call.name === "assetId" ? asset.assetId : chain.feedOracle;
    return FEED_ABI.encodeFunctionResult(call.name, [value]);
  }
  const token = tokenAt(chain, to);
  if (token !== null) {
    const call = parseCall(ERC20_ABI, data);
    if (!(call.name in token)) throw new Revert("0x");
    return ERC20_ABI.encodeFunctionResult(call.name, [token[call.name]]);
  }
  throw new Revert("0x");
}

function logRequest(chain, request) {
  const [call, blockTag] = Array.isArray(request.params) ? request.params : [];
  chain.requests.push({
    method: request.method,
    to: typeof call?.to === "string" ? call.to.toLowerCase() : null,
    selector: typeof call?.data === "string" ? call.data.slice(0, 10) : null,
    blockTag: blockTag ?? null,
  });
}

function answer(chain, request) {
  const reply = { jsonrpc: "2.0", id: request.id };
  const message = chain.rpcErrorMessage(request);
  if (message !== null) return { ...reply, error: { code: -32000, message } };
  try {
    switch (request.method) {
      case "eth_chainId":
        return { ...reply, result: chain.rawChainId ?? `0x${chain.chainId.toString(16)}` };
      case "eth_blockNumber": {
        const block = chain.blockNumber;
        chain.blockNumber += chain.blockStep;
        return { ...reply, result: `0x${block.toString(16)}` };
      }
      case "eth_call":
        return { ...reply, result: ethCall(chain, request.params[0].to, request.params[0].data) };
      default:
        return { ...reply, error: { code: -32601, message: `the method ${request.method} does not exist/is not available` } };
    }
  } catch (error) {
    if (error instanceof Revert) return { ...reply, error: error.rpcError };
    throw error;
  }
}

function listen(server, port = 0) {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function connectionCount(server) {
  return new Promise((resolve, reject) => {
    server.getConnections((error, count) => (error ? reject(error) : resolve(count)));
  });
}

/** Starts the JSON-RPC stand-in for `chain`; resolves to { url, close, lingeringConnections }. */
async function startRpc(chain) {
  let outageTimer = null;
  const server = http.createServer(async (request, response) => {
    const body = JSON.parse(await readBody(request));
    const items = Array.isArray(body) ? body : [body];
    for (const item of items) logRequest(chain, item);
    const hasCall = items.some((item) => item.method === "eth_call");
    const callsAny = (selectors) =>
      items.some((item) => item.method === "eth_call" && selectors.has(String(item.params?.[0]?.data).slice(0, 10)));
    // A silent node accepts the request and never answers.
    if (chain.silent || (chain.silentCalls && hasCall) || callsAny(chain.silentSelectors)) return;
    if (callsAny(chain.droppedSelectors)) {
      request.socket.destroy();
      return;
    }
    if (callsAny(chain.httpErrorSelectors)) {
      response.writeHead(503, { "content-type": "text/plain" });
      response.end("upstream detail");
      return;
    }
    if (callsAny(chain.nonJsonSelectors)) {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html>upstream detail</html>");
      return;
    }
    if (chain.outageMs > 0 && chain.outageStarts(items)) {
      const refuseMs = chain.outageMs;
      chain.outageMs = 0;
      chain.outages += 1;
      server.close();
      server.closeAllConnections();
      outageTimer = setTimeout(() => {
        outageTimer = null;
        server.listen(port, "127.0.0.1");
      }, refuseMs);
      return;
    }
    const result = Array.isArray(body) ? items.map((item) => answer(chain, item)) : answer(chain, body);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(result));
  });
  const url = await listen(server);
  const port = server.address().port;
  const close = () =>
    new Promise((resolve) => {
      clearTimeout(outageTimer);
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections();
    });
  /** Client connections still open after waiting up to `waitMs` for them to close. */
  const lingeringConnections = async (waitMs = 2_000) => {
    const deadline = Date.now() + waitMs;
    let count = await connectionCount(server);
    while (count > 0 && Date.now() < deadline) {
      await delay(10);
      count = await connectionCount(server);
    }
    return count;
  };
  return { url, close, lingeringConnections };
}

/** Price service stand-in that counts its requests. */
async function startCountingPriceService(respond) {
  const hits = { count: 0 };
  const service = await startPriceService((response) => {
    hits.count += 1;
    respond(response);
  });
  return { ...service, hits };
}

/**
 * Child code that awaits each `[tool, ...args]` of dist/tools in order, passing `{ timeouts, endpoints?, now }` last
 * with the clock at NOW, and reports the answers.
 */
function toolCode(calls, { timeouts = TIMEOUTS, endpoints } = {}) {
  return `
    const options = { timeouts: ${JSON.stringify(timeouts)}, ${endpoints ? `endpoints: ${JSON.stringify(endpoints)}, ` : ""}now: () => ${Number(NOW) * 1000} };
    (async () => {
      const answers = [];
      for (const [tool, ...args] of ${JSON.stringify(calls)}) {
        answers.push(await require(require("node:path").join(DIST, "tools", tool + ".js"))[tool](...args, options));
      }
      report(answers);
    })();
  `;
}

/**
 * Chain and price service stand-ins for one test; `arrange` edits the chain, `env()` points the config at them, `runTools(calls)` runs `toolCode` in a child.
 */
async function startIgra(t, { arrange, payload = signedPayload, priceReply, timeouts = TIMEOUTS } = {}) {
  const { freshIgraUpdates } = require(path.join(DIST, "igra-prices.js"));
  const chain = createChain();
  if (arrange) arrange(chain);
  const rpc = await startRpc(chain);
  const service = await startCountingPriceService(priceReply ?? jsonReply(payload(chain)));
  t.after(() => Promise.all([rpc.close(), service.close()]));
  const options = {
    endpoints: { rpcUrl: rpc.url, signedPricesUrl: service.url },
    timeouts,
    now: () => Number(NOW) * 1000,
  };
  const read = () => freshIgraUpdates(chain.assets.map((asset) => asset.address), options);
  const env = (overrides = {}) => igraEnv({ KASKAD_RPC_URL: rpc.url, KASKAD_SIGNED_PRICES_URL: service.url, ...overrides });
  const runTools = (calls, { env: overrides, timeouts: limits = timeouts, endpoints, prelude = "", limitMs } = {}) =>
    runChild(prelude + toolCode(calls, { timeouts: limits, endpoints }), env(overrides), limitMs);
  return { chain, rpc, service, options, read, env, runTools };
}

/** Child prelude that refuses every TCP connection to a host other than loopback and logs it to stderr. */
const LOOPBACK_GUARD = `{
  const net = require("node:net");
  const connect = net.Socket.prototype.connect;
  const loopback = new Set(["127.0.0.1", "::1", "localhost"]);
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const target = typeof first === "object" && first !== null ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
    // http agents pass path: null for TCP; only a non-empty path is an IPC socket.
    if (!target.path && !loopback.has(target.host ?? "localhost")) {
      const message = "loopback guard refused " + target.host + ":" + target.port;
      process.stderr.write(message + "\\n");
      process.nextTick(() => this.destroy(new Error(message)));
      return this;
    }
    return connect.apply(this, args);
  };
}
`;
const REFUSED = /^loopback guard refused (.+)$/gm;

/** `host:port` of every connection the loopback guard refused, from a child's stderr. */
const refusedConnections = (stderr) => [...stderr.matchAll(REFUSED)].map((match) => match[1]);

/**
 * Runs `code` in a fresh node with `env` behind the loopback guard; `report(value)` in it sends the result back.
 * Resolves to { code, stdout, stderr, report, refused, elapsedMs }; the child is killed after `limitMs`.
 */
function runChild(code, env, limitMs = 15_000) {
  const prelude = `${LOOPBACK_GUARD}const report = (value) => require("node:fs").writeSync(3, JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v));\nconst DIST = ${JSON.stringify(DIST)};\n`;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, ["-e", prelude + code], { env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    const out = { stdout: "", stderr: "", report: "" };
    child.stdout.on("data", (chunk) => (out.stdout += chunk));
    child.stderr.on("data", (chunk) => (out.stderr += chunk));
    child.stdio[3].on("data", (chunk) => (out.report += chunk));
    const killer = setTimeout(() => child.kill("SIGKILL"), limitMs);
    child.on("error", reject);
    child.on("close", (exitCode) => {
      clearTimeout(killer);
      resolve({
        code: exitCode,
        stdout: out.stdout,
        stderr: out.stderr,
        report: out.report === "" ? null : JSON.parse(out.report),
        refused: refusedConnections(out.stderr),
        elapsedMs: Date.now() - started,
      });
    });
  });
}

module.exports = {
  DIST,
  FUTURE_OBSERVATION,
  KASKAD_STRATEGY,
  KSKD,
  LOOPBACK_GUARD,
  NOW,
  POOL_ADDRESSES_PROVIDER,
  PRICE_ORACLE,
  SIGNED_ORACLE,
  STALE_OBSERVATION,
  STRATEGY_ABI,
  TIMEOUTS,
  UI_ABI,
  UNKNOWN_ERROR,
  UNREACHABLE_URL,
  USD_UNIT,
  USER,
  WRAPPER,
  WRAPPER_ABI,
  createChain,
  fakeAddress,
  igraEnv,
  jsonReply,
  priceEntry,
  refusedConnections,
  reserveAsset,
  reserveRow,
  runChild,
  signedPayload,
  startCountingPriceService,
  startIgra,
  startPriceService,
  startRpc,
  statusReply,
};
