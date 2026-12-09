// Offline stand-ins for the Robinhood JSON-RPC endpoint and the signed price service.
const http = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const { AbiCoder, Interface, getAddress, id } = require("ethers");
const { ROBINHOOD_CONTRACTS } = require("../../dist/robinhood-config.js");

const coder = AbiCoder.defaultAbiCoder();
const UINT256_MAX = 2n ** 256n - 1n;
const MAX_OBSERVATION_AGE = 3600n;
const MAX_FUTURE_SKEW = 300n;

const fakeAddress = (byte) => getAddress(`0x${byte.repeat(20)}`);
const USER = fakeAddress("a1");
const SENTINEL = fakeAddress("5e");
const PONS_ASSET_ID = id("PONS/USD");
const SPYM_ASSET_ID = id("SPYM/USD");

// [type, key, default] per AggregatedReserveData component in ABI order; a null key is never set by a test.
const RESERVE_FIELDS = [
  ["address", "asset", fakeAddress("00")],
  ["string", null, "Reserve"],
  ["string", "symbol", "TKN"],
  ["uint256", "decimals", 18n],
  ["uint256", "ltv", 0n],
  ["uint256", "liquidationThreshold", 0n],
  ["uint256", "liquidationBonus", 0n],
  ["uint256", "reserveFactor", 0n],
  ["bool", "usageAsCollateral", true],
  ["bool", "borrowing", false],
  ["bool", "active", true],
  ["bool", "frozen", false],
  ["uint128", null, 10n ** 27n],
  ["uint128", null, 10n ** 27n],
  ["uint128", "liquidityRate", 0n],
  ["uint128", "variableBorrowRate", 0n],
  ["uint40", null, 0n],
  ["address", "aToken", fakeAddress("00")],
  ["address", "debtToken", fakeAddress("00")],
  ["address", null, fakeAddress("00")],
  ["uint256", "availableLiquidity", 0n],
  ["uint256", null, 0n],
  ["uint256", "price", 0n],
  ["address", "feed", fakeAddress("00")],
  ["uint256", null, 0n],
  ["uint256", null, 0n],
  ["uint256", null, 0n],
  ["uint256", null, 0n],
  ["bool", "paused", false],
  ["bool", "siloed", false],
  ["uint128", null, 0n],
  ["uint128", null, 0n],
  ["uint128", null, 0n],
  ["bool", "flashLoan", false],
  ["uint256", "debtCeiling", 0n],
  ["uint256", "debtCeilingDecimals", 2n],
  ["uint256", "borrowCap", 0n],
  ["uint256", "supplyCap", 0n],
  ["bool", "borrowableInIsolation", false],
  ["bool", "virtualAccActive", true],
  ["uint128", "virtualBalance", 0n],
  ["uint128", null, 0n],
];
const RESERVES_RESULT = [
  `tuple(${RESERVE_FIELDS.map(([type]) => type).join(",")})[]`,
  "tuple(uint256,int256,int256,uint8)",
];
const PRICE_UPDATES =
  "(bytes32 assetId,uint256 price,uint256 timestamp,uint8 numSources,bytes32 sourcesHash,bytes signature)[]";

const wrapper = new Interface([
  `function getReservesData(${PRICE_UPDATES} prices, address provider)`,
  `function getUserAccountData(${PRICE_UPDATES} prices, address provider, address user)`,
  "error ResultData(bytes data)",
  "error StaleObservation()",
]);
const ui = new Interface([
  "function getUserReservesData(address provider, address user) view returns ((address,uint256,bool,uint256)[], uint8)",
]);
const addressesProvider = new Interface(["function getPriceOracleSentinel() view returns (address)"]);
const sentinel = new Interface([
  "function isBorrowAllowed() view returns (bool)",
  "function isLiquidationAllowed() view returns (bool)",
]);
const erc20 = new Interface([
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);
const feed = new Interface([
  "function assetId() view returns (bytes32)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
]);

class Revert extends Error {
  constructor(data) {
    super("execution reverted");
    this.rpcError = { code: 3, message: "execution reverted", data };
  }
}

const sameAddress = (left, right) => left.toLowerCase() === right.toLowerCase();

/**
 * Three reserves at one block: USDG (unsigned feed, borrowable), PONS (signed feed, collateral only)
 * and wtSPYM (signed feed, borrowable). A signed feed has no price unless a fresh update is simulated.
 */
function createChain() {
  const blockTimestamp = 1_800_000_000n;
  return {
    chainId: 4663n,
    blockNumber: 1_000_000,
    blockTimestamp,
    priceUnit: 10n ** 8n,
    sentinel: { address: SENTINEL, borrowAllowed: true, liquidationAllowed: true },
    reserves: [
      {
        asset: fakeAddress("01"),
        symbol: "USDG",
        decimals: 6n,
        ltv: 7500n,
        liquidationThreshold: 8000n,
        liquidationBonus: 10500n,
        reserveFactor: 1000n,
        borrowing: true,
        liquidityRate: 5n * 10n ** 24n,
        variableBorrowRate: 2n * 10n ** 25n,
        aToken: fakeAddress("11"),
        debtToken: fakeAddress("21"),
        feed: fakeAddress("31"),
        virtualBalance: 600_000_000n,
        availableLiquidity: 999_000_000n,
        borrowCap: 800_000n,
        supplyCap: 1_250_000n,
        assetId: null,
        storedPrice: 100_010_000n,
        feedUpdatedAt: blockTimestamp - 500n,
        totalSupplied: 1_000_000_000n,
        totalBorrowed: 400_000_000n,
      },
      {
        asset: fakeAddress("02"),
        symbol: "PONS",
        ltv: 3500n,
        liquidationThreshold: 5000n,
        liquidationBonus: 11200n,
        reserveFactor: 2000n,
        aToken: fakeAddress("12"),
        debtToken: fakeAddress("22"),
        feed: fakeAddress("32"),
        virtualBalance: 2_000n * 10n ** 18n,
        borrowCap: 1n,
        supplyCap: 125_000n,
        debtCeiling: 5_000_000n,
        assetId: PONS_ASSET_ID,
        storedPrice: 0n,
        totalSupplied: 2_000n * 10n ** 18n,
        totalBorrowed: 0n,
      },
      {
        asset: fakeAddress("03"),
        symbol: "wtSPYM",
        ltv: 3000n,
        liquidationThreshold: 4000n,
        liquidationBonus: 11000n,
        reserveFactor: 1500n,
        borrowing: true,
        variableBorrowRate: 4n * 10n ** 25n,
        aToken: fakeAddress("13"),
        debtToken: fakeAddress("23"),
        feed: fakeAddress("33"),
        virtualBalance: 3n * 10n ** 18n,
        assetId: SPYM_ASSET_ID,
        storedPrice: 0n,
        totalSupplied: 4n * 10n ** 18n,
        totalBorrowed: 1n * 10n ** 18n,
      },
    ],
    holdings: new Map([
      [
        USER.toLowerCase(),
        [
          { asset: fakeAddress("01"), scaledSupply: 0n, scaledDebt: 40_000_000n, collateral: false, supplied: 0n, borrowed: 50_000_000n },
          { asset: fakeAddress("02"), scaledSupply: 900n * 10n ** 18n, scaledDebt: 0n, collateral: true, supplied: 1_000n * 10n ** 18n, borrowed: 0n },
          { asset: fakeAddress("03"), scaledSupply: 0n, scaledDebt: 0n, collateral: false, supplied: 0n, borrowed: 0n },
        ],
      ],
    ]),
    accounts: new Map([
      [USER.toLowerCase(), [10_000_000_000n, 5_001_000_000n, 1_000_000_000n, 5000n, 3500n, 999_960_000_000_000_000n]],
    ]),
    eModeCategoryId: 0n,
    // Failure switches, all off by default.
    silent: false,
    httpStatus: null,
    // Extra headers of the `httpStatus` reply.
    httpHeaders: {},
    httpRequests: 0,
    callError: null,
    // Address whose calls get `callError`; null applies it to every call.
    callErrorTarget: null,
    rawChainId: null,
    blockMissing: false,
    wrapperReturns: false,
    reservesRevertData: null,
    requests: [],
  };
}

/** Price the simulated oracle accepts for a reserve, mirroring the adapter's observation-age window. */
function acceptedPrice(chain, reserve, updates) {
  const update = updates.find((candidate) => candidate.assetId === reserve.assetId);
  if (update === undefined) return reserve.storedPrice;
  const tooOld = chain.blockTimestamp - update.timestamp > MAX_OBSERVATION_AGE;
  const tooNew = update.timestamp > chain.blockTimestamp + MAX_FUTURE_SKEW;
  return tooOld || tooNew ? reserve.storedPrice : update.price;
}

function reserveRow(chain, reserve, updates) {
  const values = { ...reserve, price: acceptedPrice(chain, reserve, updates) };
  return RESERVE_FIELDS.map(([, key, fallback]) => (key !== null && values[key] !== undefined ? values[key] : fallback));
}

function resultRevert(types, values) {
  return new Revert(wrapper.encodeErrorResult("ResultData", [coder.encode(types, values)]));
}

function callWrapper(chain, data) {
  if (chain.wrapperReturns) return "0x";
  const call = wrapper.parseTransaction({ data });
  const updates = call.args.prices.map((update) => ({
    assetId: update.assetId,
    price: update.price,
    timestamp: update.timestamp,
  }));
  if (call.name === "getReservesData") {
    if (chain.reservesRevertData !== null) throw new Revert(chain.reservesRevertData);
    const rows = chain.reserves.map((reserve) => reserveRow(chain, reserve, updates));
    throw resultRevert(RESERVES_RESULT, [rows, [chain.priceUnit, chain.priceUnit, chain.priceUnit, 8]]);
  }
  const holdings = chain.holdings.get(call.args.user.toLowerCase()) ?? [];
  const unpriced = holdings.some((holding) => {
    const reserve = chain.reserves.find((candidate) => sameAddress(candidate.asset, holding.asset));
    const held = holding.scaledSupply > 0n || holding.scaledDebt > 0n;
    return held && reserve !== undefined && acceptedPrice(chain, reserve, updates) === 0n;
  });
  if (unpriced) throw new Revert(wrapper.encodeErrorResult("StaleObservation", []));
  const account = chain.accounts.get(call.args.user.toLowerCase()) ?? [0n, 0n, 0n, 0n, 0n, UINT256_MAX];
  throw resultRevert(Array(6).fill("uint256"), account);
}

function callUi(chain, data) {
  const call = ui.parseTransaction({ data });
  const holdings = chain.holdings.get(call.args.user.toLowerCase()) ?? [];
  const rows = holdings.map((holding) => [holding.asset, holding.scaledSupply, holding.collateral, holding.scaledDebt]);
  return ui.encodeFunctionResult("getUserReservesData", [rows, chain.eModeCategoryId]);
}

function callSentinel(chain, data) {
  const call = sentinel.parseTransaction({ data });
  const allowed = call.name === "isBorrowAllowed" ? chain.sentinel.borrowAllowed : chain.sentinel.liquidationAllowed;
  if (allowed === null) throw new Revert("0x");
  return sentinel.encodeFunctionResult(call.name, [allowed]);
}

function callToken(chain, reserve, isDebt, data) {
  const call = erc20.parseTransaction({ data });
  if (call.name === "totalSupply") {
    return erc20.encodeFunctionResult("totalSupply", [isDebt ? reserve.totalBorrowed : reserve.totalSupplied]);
  }
  const holdings = chain.holdings.get(call.args.account.toLowerCase()) ?? [];
  const holding = holdings.find((candidate) => sameAddress(candidate.asset, reserve.asset));
  const balance = holding === undefined ? 0n : isDebt ? holding.borrowed : holding.supplied;
  return erc20.encodeFunctionResult("balanceOf", [balance]);
}

function callFeed(reserve, data) {
  if (reserve.feedReverts) throw new Revert("0x");
  // An address without code answers every call with empty data and no revert.
  if (reserve.feedWithoutCode) return "0x";
  const call = feed.parseTransaction({ data });
  if (call.name === "assetId") {
    if (reserve.assetId === null) throw new Revert("0x");
    return feed.encodeFunctionResult("assetId", [reserve.assetId]);
  }
  if (reserve.storedPrice === 0n) throw new Revert(wrapper.encodeErrorResult("StaleObservation", []));
  const startedAt = reserve.feedUpdatedAt - 60n;
  return feed.encodeFunctionResult("latestRoundData", [1n, reserve.storedPrice, startedAt, reserve.feedUpdatedAt, 1n]);
}

function ethCall(chain, to, data) {
  if (sameAddress(to, ROBINHOOD_CONTRACTS.uiDataProviderWrapper)) return callWrapper(chain, data);
  if (sameAddress(to, ROBINHOOD_CONTRACTS.uiPoolDataProvider)) return callUi(chain, data);
  if (sameAddress(to, ROBINHOOD_CONTRACTS.poolAddressesProvider)) {
    return addressesProvider.encodeFunctionResult("getPriceOracleSentinel", [chain.sentinel.address]);
  }
  if (sameAddress(to, SENTINEL)) return callSentinel(chain, data);
  for (const reserve of chain.reserves) {
    if (sameAddress(to, reserve.aToken)) return callToken(chain, reserve, false, data);
    if (sameAddress(to, reserve.debtToken)) return callToken(chain, reserve, true, data);
    if (sameAddress(to, reserve.feed)) return callFeed(reserve, data);
  }
  throw new Revert("0x");
}

function blockHeader(chain) {
  const zeroHash = `0x${"00".repeat(32)}`;
  return {
    hash: id("block"),
    parentHash: zeroHash,
    number: `0x${chain.blockNumber.toString(16)}`,
    timestamp: `0x${chain.blockTimestamp.toString(16)}`,
    nonce: "0x0000000000000000",
    difficulty: "0x0",
    gasLimit: "0x1",
    gasUsed: "0x0",
    miner: fakeAddress("00"),
    extraData: "0x",
    transactions: [],
  };
}

function answer(chain, request) {
  chain.requests.push({ method: request.method, params: request.params });
  const reply = { jsonrpc: "2.0", id: request.id };
  try {
    switch (request.method) {
      case "eth_chainId":
        return { ...reply, result: chain.rawChainId ?? `0x${chain.chainId.toString(16)}` };
      case "eth_blockNumber":
        return { ...reply, result: `0x${chain.blockNumber.toString(16)}` };
      case "eth_getBlockByNumber":
        return { ...reply, result: chain.blockMissing ? null : blockHeader(chain) };
      case "eth_call": {
        const { to, data } = request.params[0];
        const targeted = chain.callErrorTarget === null || sameAddress(to, chain.callErrorTarget);
        if (chain.callError !== null && targeted) return { ...reply, error: chain.callError };
        return { ...reply, result: ethCall(chain, to, data) };
      }
      default:
        return { ...reply, error: { code: -32601, message: `the method ${request.method} does not exist/is not available` } };
    }
  } catch (error) {
    if (error instanceof Revert) return { ...reply, error: error.rpcError };
    throw error;
  }
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function shutdown(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

function connectionCount(server) {
  return new Promise((resolve, reject) => {
    server.getConnections((error, count) => (error ? reject(error) : resolve(count)));
  });
}

/** Client connections still open after waiting up to `waitMs` for them to close. */
async function lingeringConnections(server, waitMs = 2_000) {
  const deadline = Date.now() + waitMs;
  let count = await connectionCount(server);
  while (count > 0 && Date.now() < deadline) {
    await delay(10);
    count = await connectionCount(server);
  }
  return count;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

/** Starts the JSON-RPC stand-in for `chain`; resolves to { url, close, lingeringConnections }. */
async function startRpc(chain) {
  const server = http.createServer(async (request, response) => {
    const body = JSON.parse(await readBody(request));
    chain.httpRequests += 1;
    // A silent node accepts the request and never answers.
    if (chain.silent) return;
    if (chain.httpStatus !== null) {
      response.writeHead(chain.httpStatus, { "content-type": "text/plain", ...chain.httpHeaders });
      response.end("upstream node says: internal detail");
      return;
    }
    const result = Array.isArray(body) ? body.map((item) => answer(chain, item)) : answer(chain, body);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(result));
  });
  const url = await listen(server);
  return { url, close: () => shutdown(server), lingeringConnections: () => lingeringConnections(server) };
}

/** One signed-price entry in the wire format of the price service. */
function priceEntry(assetId, price, timestamp) {
  return {
    asset_id: assetId,
    asset_symbol: "stub",
    price: price.toString(),
    timestamp: Number(timestamp),
    num_sources: 3,
    sources_hash: id("sources"),
    signature: `0x${"ab".repeat(65)}`,
  };
}

/** Starts the price-service stand-in; `respond(response)` writes the HTTP reply. */
async function startPriceService(respond) {
  const server = http.createServer((request, response) => respond(response));
  const url = await listen(server);
  return { url: `${url}/prices`, close: () => shutdown(server) };
}

const jsonReply = (body) => (response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

const statusReply = (status, text) => (response) => {
  response.writeHead(status, { "content-type": "text/plain" });
  response.end(text);
};

module.exports = {
  PONS_ASSET_ID,
  SPYM_ASSET_ID,
  USER,
  SENTINEL,
  createChain,
  fakeAddress,
  jsonReply,
  priceEntry,
  startPriceService,
  startRpc,
  statusReply,
};
