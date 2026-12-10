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
const USER = fakeAddress("a1");
// Discard port: anything not pointed at a stand-in is refused locally instead of reaching a public endpoint.
const UNREACHABLE_URL = "http://127.0.0.1:9/";
/** Fixed wall clock of the in-process tests, in seconds. */
const NOW = 1_900_000_000n;
const USD_UNIT = 10n ** 8n;
/** Fast limits for in-process reads. */
const TIMEOUTS = { rpcMs: 2_000, priceServiceMs: 2_000, callMs: 5_000 };
/** Revert data of an error outside the known set, reported only by its selector. */
const UNKNOWN_ERROR = "0x2730eb48";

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
  "function BASE_CURRENCY() view returns (address)",
  "function BASE_CURRENCY_UNIT() view returns (uint256)",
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

/** Five reserves with signed feeds of one signed oracle; the consumer reports the offered price, else the stored one. */
function createChain() {
  return {
    chainId: 38833n,
    blockNumber: 2_000_000,
    assets: [1, 2, 3, 4, 5].map((index) => ({
      address: fakeAddress(`d${index}`),
      // null: the price oracle has no source for the asset.
      feed: fakeAddress(`e${index}`),
      assetId: id(`ASSET${index}/USD`).toLowerCase(),
      signedPrice: BigInt(index) * 100_000_000n + 1n,
      storedPrice: BigInt(index) * 100_000_000n,
    })),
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
    // On the first eth_call: drop every connection and refuse new ones for this many milliseconds.
    outageMs: 0,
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
  const call = WRAPPER_ABI.parseTransaction({ data });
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

function callPriceOracle(chain, data) {
  const call = ORACLE_ABI.parseTransaction({ data });
  if (call.name === "BASE_CURRENCY") return ORACLE_ABI.encodeFunctionResult(call.name, [chain.baseCurrency]);
  if (call.name === "BASE_CURRENCY_UNIT") return ORACLE_ABI.encodeFunctionResult(call.name, [chain.baseUnit]);
  const asset = chain.assets.find((candidate) => sameAddress(call.args[0], candidate.address));
  return ORACLE_ABI.encodeFunctionResult("getSourceOfAsset", [asset?.feed ?? ZeroAddress]);
}

function callSignedOracle(chain, data) {
  const call = SIGNED_ORACLE_ABI.parseTransaction({ data });
  if (call.name === "validSigner") {
    return SIGNED_ORACLE_ABI.encodeFunctionResult("validSigner", [chain.signers.has(call.args[0].toLowerCase())]);
  }
  const revert = chain.updateReverts.get(call.args[0].toLowerCase());
  if (revert !== undefined) throw new Revert(revert);
  return "0x";
}

function ethCall(chain, to, data) {
  if (sameAddress(to, WRAPPER)) return callWrapper(chain, data);
  if (sameAddress(to, PRICE_ORACLE)) return callPriceOracle(chain, data);
  if (sameAddress(to, POOL_ADDRESSES_PROVIDER)) {
    const call = REGISTRY_ABI.parseTransaction({ data });
    const value = call.name === "getPool" ? chain.registryPool : chain.registryOracle;
    return REGISTRY_ABI.encodeFunctionResult(call.name, [value]);
  }
  if (sameAddress(to, SIGNED_ORACLE)) return callSignedOracle(chain, data);
  const asset = chain.assets.find((candidate) => candidate.feed !== null && sameAddress(to, candidate.feed));
  if (asset !== undefined) {
    const call = FEED_ABI.parseTransaction({ data });
    const value = call.name === "assetId" ? asset.assetId : chain.feedOracle;
    return FEED_ABI.encodeFunctionResult(call.name, [value]);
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
  try {
    switch (request.method) {
      case "eth_chainId":
        return { ...reply, result: chain.rawChainId ?? `0x${chain.chainId.toString(16)}` };
      case "eth_blockNumber":
        return { ...reply, result: `0x${chain.blockNumber.toString(16)}` };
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
    // A silent node accepts the request and never answers.
    if (chain.silent || (chain.silentCalls && hasCall)) return;
    if (chain.outageMs > 0 && hasCall) {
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
 * Chain and price service stand-ins for one test; `arrange` edits the chain, `payload(chain)` or `priceReply`
 * sets the price service reply. Resolves to { chain, rpc, service, options, read }.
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
  return { chain, rpc, service, options, read };
}

/**
 * Runs `code` in a fresh node with `env`; `report(value)` in it sends the result back.
 * Resolves to { code, stdout, stderr, report, elapsedMs }; the child is killed after `limitMs`.
 */
function runChild(code, env, limitMs = 15_000) {
  const prelude = `const report = (value) => require("node:fs").writeSync(3, JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v));\nconst DIST = ${JSON.stringify(DIST)};\n`;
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
        elapsedMs: Date.now() - started,
      });
    });
  });
}

module.exports = {
  FUTURE_OBSERVATION,
  NOW,
  POOL,
  POOL_ADDRESSES_PROVIDER,
  PRICE_ORACLE,
  SIGNED_ORACLE,
  SIGNER,
  STALE_OBSERVATION,
  TIMEOUTS,
  UI_ABI,
  UI_POOL_DATA_PROVIDER,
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
  reserveRow,
  runChild,
  signedPayload,
  startCountingPriceService,
  startIgra,
  startPriceService,
  startRpc,
  statusReply,
};
