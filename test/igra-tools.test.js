const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { AbiCoder, id } = require("ethers");
const stub = require("./helpers/igra-stub.js");
const { MAX_REASON_LENGTH } = require("../dist/read-state.js");
const { IGRA_TIMEOUTS } = require("../dist/config.js");

const [USDC, USDT, WETH, CBBTC, IKAS] = [1, 2, 3, 4, 5].map((index) => stub.fakeAddress(`d${index}`));
const SIGNED_AT = new Date(Number(stub.NOW - 30n) * 1000).toISOString();
const ALL_TOOLS = [["getMarkets"], ["getPosition", stub.USER], ["checkHealthFactor", stub.USER, 1.5]];
const STALE_REASON = "updatePrice reverted: StaleObservation";
const WRAPPER_MISSING = "Igra wrapper address not configured";
const GET_ASSET_PRICE = id("getAssetPrice(address)").slice(0, 10);
const GET_USER_ACCOUNT_DATA = id("getUserAccountData(address)").slice(0, 10);

/** Answers of `calls` from a child behind the loopback guard; fails on a refused connection or a crash. */
async function answers(igra, calls, options) {
  const child = await igra.runTools(calls, options);
  assert.deepEqual(child.refused, []);
  assert.equal(child.code, 0, child.stderr);
  return child.report;
}

/** Price service body signed at NOW - 30 s for every asset except those at `skipped` indices. */
const payloadWithout = (...skipped) => (chain) => {
  const body = stub.signedPayload(chain);
  const ids = new Set(skipped.map((index) => chain.assets[index].assetId));
  return { ...body, prices: body.prices.filter((entry) => !ids.has(entry.asset_id)) };
};

const pick = (object, keys) => Object.fromEntries(keys.map((key) => [key, object[key]]));
const PRICE_KEYS = ["priceSource", "priceTimestamp", "priceAgeSeconds"];
const market = (result, address) => result.markets.find((entry) => entry.address === address);
const holding = (result, address) => result.positions.find((entry) => entry.address === address);
const FRESH = { priceSource: "fresh-signed", priceTimestamp: SIGNED_AT, priceAgeSeconds: 30 };
const STORED = { priceSource: "stored", priceTimestamp: null, priceAgeSeconds: null };

/** Settling bound of a get_position whose calls hit two 800 ms RPC timeouts, child start included. */
const SETTLE_LIMIT_MS = 6_000;

/** Key paths of `value` in output order; an array contributes the paths of its element with the most keys. */
function keyPaths(value, path = "") {
  if (Array.isArray(value)) {
    return value
      .map((item) => keyPaths(item, `${path}[]`))
      .reduce((longest, paths) => (paths.length > longest.length ? paths : longest), []);
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => {
    const child = path ? `${path}.${key}` : key;
    return [child, ...keyPaths(item, child)];
  });
}

const GAP_KEYS = ["field", "reason"];
const within = (path, keys) => keys.map((key) => `${path}.${key}`);
const MARKETS_KEYS = [
  "protocol", "network", "chainId", "isTestnet", "blockNumber", "status",
  "oracle", ...within("oracle", ["status", "reason"]),
  "markets",
  ...within("markets[]", ["asset", "address", "status", "gaps"]),
  ...within("markets[].gaps[]", GAP_KEYS),
  ...within("markets[]", [
    "decimals", "supplyAPY", "borrowAPY", "totalSupplyTokens", "totalBorrowTokens", "liquidityAvailableTokens",
    "priceUSD", ...PRICE_KEYS, "signedPriceError", "totalSupplyUSD", "totalBorrowUSD", "liquidityAvailableUSD",
    "utilizationRate", "reserveFactor", "reserveFactorBps",
  ]),
];
const POSITION_KEYS = [
  "status", "gaps", ...within("gaps[]", GAP_KEYS), "accountPriceSource", "address",
  "totalCollateralUSD", "totalDebtUSD", "availableBorrowsUSD", "healthFactor", "ltv", "liquidationThreshold",
  "avgSupplyAPY", "netPositionAPY", "netPositionAPYWithEmissions", "pendingKSKDRewards", "kskdPriceUSD",
  "eligibility",
  ...within("eligibility", [
    "isSupplierEligible", "isBorrowerEligible", "supplierEligibleSince", "borrowerEligibleSince",
    "supplierUptimeThresholdPct", "borrowerUptimeThresholdPct", "currentEpoch", "note",
  ]),
  "positions",
  ...within("positions[]", ["asset", "address", "supplied", "borrowed", "suppliedUSD", "borrowedUSD", ...PRICE_KEYS, "gaps"]),
  ...within("positions[].gaps[]", GAP_KEYS),
  "staking", ...within("staking", ["stKSKDVault", "stakedKSKD", "note"]),
];
const HEALTH_KEYS = [
  "address", "healthFactor", "totalCollateralUSD", "totalDebtUSD", "availableBorrowsUSD", "liquidationThreshold",
  "alert", "alertLevel", "message", "threshold", "recommendedAction", "status", "accountPriceSource",
  "gaps", ...within("gaps[]", GAP_KEYS),
];

/** Every reason and signed-path error of the three answers. */
function reasonsOf(markets, position, health) {
  return [
    ...markets.markets.flatMap((entry) => [entry.signedPriceError, ...entry.gaps.map((gap) => gap.reason)]),
    markets.oracle.reason,
    ...position.gaps.map((gap) => gap.reason),
    ...position.positions.flatMap((entry) => entry.gaps.map((gap) => gap.reason)),
    ...health.gaps.map((gap) => gap.reason),
  ].filter((reason) => reason !== null);
}

describe("igra tools: price source", () => {
  it("labels every price fresh-signed with its signing time and 30 s age, one price request per tool call", async (t) => {
    const igra = await stub.startIgra(t);
    const [alone] = await answers(igra, [["getPosition", stub.USER]]);
    assert.equal(igra.service.hits.count, 1);
    const [markets, health] = await answers(igra, [["getMarkets"], ["checkHealthFactor", stub.USER, 1.5]]);
    assert.equal(igra.service.hits.count, 3);

    assert.equal(markets.status, "available");
    assert.deepEqual(markets.oracle, { status: "available", reason: null });
    for (const entry of markets.markets) {
      assert.deepEqual(pick(entry, [...PRICE_KEYS, "signedPriceError", "status", "gaps"]), {
        ...FRESH, signedPriceError: null, status: "available", gaps: [],
      });
    }
    assert.deepEqual(markets.markets.map((entry) => entry.priceUSD), [1.00000001, 2.00000001, 3.00000001, 4.00000001, 5.00000001]);

    assert.deepEqual(pick(alone, ["status", "gaps", "accountPriceSource", "totalCollateralUSD", "healthFactor"]), {
      status: "available", gaps: [], accountPriceSource: "fresh-signed", totalCollateralUSD: 100, healthFactor: 2,
    });
    assert.deepEqual(alone.positions.map((entry) => pick(entry, ["asset", ...PRICE_KEYS, "gaps"])), [
      { asset: "USDC", ...FRESH, gaps: [] },
      { asset: "WETH", ...FRESH, gaps: [] },
    ]);
    assert.deepEqual(pick(alone, ["pendingKSKDRewards", "kskdPriceUSD", "netPositionAPYWithEmissions"]), {
      pendingKSKDRewards: 0, kskdPriceUSD: 0.05, netPositionAPYWithEmissions: alone.netPositionAPY,
    });
    assert.deepEqual(pick(health, ["status", "accountPriceSource", "gaps", "healthFactor", "alertLevel"]), {
      status: "available", accountPriceSource: "fresh-signed", gaps: [], healthFactor: 2, alertLevel: "safe",
    });
  });

  it("reports age 0, never negative, for a price signed 100 s ahead of the wall clock", async (t) => {
    const igra = await stub.startIgra(t, { payload: (chain) => stub.signedPayload(chain, stub.NOW + 100n) });
    const [markets, result] = await answers(igra, [["getMarkets"], ["getPosition", stub.USER]]);
    const ahead = { priceSource: "fresh-signed", priceTimestamp: new Date(Number(stub.NOW + 100n) * 1000).toISOString(), priceAgeSeconds: 0 };
    for (const entry of [...markets.markets, ...result.positions]) assert.deepEqual(pick(entry, PRICE_KEYS), ahead);
  });

  it("falls back to the stored price for one asset with the same priceSource gap in get_markets and get_position", async (t) => {
    const igra = await stub.startIgra(t, {
      arrange: (chain) => chain.updateReverts.set(chain.assets[2].assetId, stub.STALE_OBSERVATION),
    });
    const [markets, result, health] = await answers(igra, ALL_TOOLS);
    const gap = { field: "priceSource", reason: STALE_REASON };

    assert.equal(markets.status, "partial");
    assert.deepEqual(pick(market(markets, WETH), [...PRICE_KEYS, "priceUSD", "signedPriceError", "status", "gaps"]), {
      ...STORED, priceUSD: 3, signedPriceError: STALE_REASON, status: "partial", gaps: [gap],
    });
    for (const address of [USDC, USDT, CBBTC, IKAS]) assert.deepEqual(pick(market(markets, address), PRICE_KEYS), FRESH);

    assert.equal(result.status, "partial");
    assert.deepEqual(pick(holding(result, WETH), [...PRICE_KEYS, "borrowedUSD", "gaps"]), { ...STORED, borrowedUSD: 1.5, gaps: [gap] });
    assert.deepEqual(pick(holding(result, USDC), [...PRICE_KEYS, "gaps"]), { ...FRESH, gaps: [] });
    assert.equal(result.accountPriceSource, "stored");
    assert.deepEqual(result.gaps, [{ field: "signedAccountData", reason: `WETH: ${STALE_REASON}` }]);
    assert.equal(result.totalCollateralUSD, 90);

    assert.deepEqual(pick(health, ["status", "accountPriceSource", "healthFactor", "gaps"]), {
      status: "partial",
      accountPriceSource: "stored",
      healthFactor: 1.5,
      gaps: [
        { field: "signedAccountData", reason: `WETH: ${STALE_REASON}` },
        { field: "priceSource", reason: `WETH (${WETH}): ${STALE_REASON}` },
      ],
    });
  });

  it("gives get_markets and get_position the same partial status while the price service is down and stored prices answer", async (t) => {
    const igra = await stub.startIgra(t, { priceReply: stub.statusReply(503, "down") });
    const [markets, result] = await answers(igra, [["getMarkets"], ["getPosition", stub.USER]]);
    const gap = { field: "priceSource", reason: "price service HTTP 503" };

    assert.equal(markets.status, "partial");
    assert.equal(result.status, markets.status);
    assert.deepEqual(markets.oracle, { status: "available", reason: null });
    for (const entry of markets.markets) assert.deepEqual(pick(entry, [...PRICE_KEYS, "gaps"]), { ...STORED, gaps: [gap] });
    assert.deepEqual(markets.markets.map((entry) => entry.priceUSD), [1, 2, 3, 4, 5]);
    for (const entry of result.positions) assert.deepEqual(pick(entry, [...PRICE_KEYS, "gaps"]), { ...STORED, gaps: [gap] });
    assert.equal(result.accountPriceSource, "stored");
    assert.deepEqual(result.gaps, [
      { field: "signedAccountData", reason: "USDC: price service HTTP 503; WETH: price service HTTP 503" },
    ]);
  });

  it("reads stored prices on testnet without a gap and without a price service request", async (t) => {
    const igra = await stub.startIgra(t);
    const testnet = { KASKAD_NETWORK: undefined };
    const config = await stub.runChild(
      `const { CHAIN_ID, RPC_URL, CONTRACTS, TOKENS } = require(require("node:path").join(DIST, "contracts.js"));
       report({ CHAIN_ID, RPC_URL, CONTRACTS, TOKENS });`,
      igra.env(testnet)
    );
    const { CHAIN_ID, RPC_URL, CONTRACTS, TOKENS } = config.report;
    const { chain } = igra;
    chain.chainId = BigInt(CHAIN_ID);
    chain.contracts = {
      wrapper: CONTRACTS.uiDataProviderWrapper,
      priceOracle: CONTRACTS.priceOracle,
      poolAddressesProvider: CONTRACTS.poolAddressesProvider,
      pool: CONTRACTS.poolProxy,
      rewardsController: CONTRACTS.rewardsController,
      kaskadStrategy: CONTRACTS.kaskadStrategy,
      stKSKDVault: CONTRACTS.stKSKDVault,
    };
    ["USDC", "WBTC", "WETH", "IKAS", "IGRA"].forEach((symbol, index) => (chain.assets[index].address = TOKENS[symbol]));
    chain.kskd = TOKENS.KSKD;
    // The testnet RPC URL is fixed in config; the child sends rpc.ts reads for it to the stand-in.
    const redirect = `{
      const send = globalThis.fetch;
      globalThis.fetch = (input, init) => send(input === ${JSON.stringify(RPC_URL)} ? ${JSON.stringify(igra.rpc.url)} : input, init);
    }\n`;

    const [markets, result, health] = await answers(igra, ALL_TOOLS, {
      env: testnet, endpoints: igra.options.endpoints, prelude: redirect,
    });
    assert.equal(igra.service.hits.count, 0);
    assert.equal(chain.wrapperCalls.length, 0);
    assert.deepEqual(pick(markets, ["chainId", "isTestnet", "status"]), { chainId: CHAIN_ID, isTestnet: true, status: "available" });
    assert.equal(markets.markets.length, 5);
    for (const entry of markets.markets) {
      assert.deepEqual(pick(entry, [...PRICE_KEYS, "signedPriceError", "gaps"]), { ...STORED, signedPriceError: null, gaps: [] });
    }
    assert.deepEqual(pick(result, ["status", "gaps", "accountPriceSource", "totalCollateralUSD"]), {
      status: "available", gaps: [], accountPriceSource: "stored", totalCollateralUSD: 90,
    });
    for (const entry of result.positions) assert.deepEqual(pick(entry, [...PRICE_KEYS, "gaps"]), { ...STORED, gaps: [] });
    assert.deepEqual(pick(health, ["status", "accountPriceSource", "gaps"]), { status: "available", accountPriceSource: "stored", gaps: [] });
  });
});

describe("igra tools: unavailable values", () => {
  it("marks only CBBTC partial with priceSource and priceUSD gaps when it has neither price, naming its address in the oracle reason", async (t) => {
    const igra = await stub.startIgra(t, {
      payload: payloadWithout(3),
      arrange: (chain) => chain.storedPriceReverts.set(CBBTC.toLowerCase(), "0x"),
    });
    const [markets] = await answers(igra, [["getMarkets"]]);

    assert.ok(!("error" in markets));
    assert.equal(markets.status, "partial");
    const cbbtc = market(markets, CBBTC);
    assert.deepEqual(pick(cbbtc, ["status", "priceUSD", "priceSource", "totalSupplyUSD", "signedPriceError"]), {
      status: "partial", priceUSD: null, priceSource: "unavailable", totalSupplyUSD: null, signedPriceError: "no signed price for asset",
    });
    assert.deepEqual(cbbtc.gaps.map((gap) => gap.field), ["priceSource", "priceUSD"]);
    assert.equal(cbbtc.gaps[0].reason, "no signed price for asset");
    assert.equal(markets.oracle.status, "partial");
    assert.ok(markets.oracle.reason.startsWith(`CBBTC (${CBBTC}): `), markets.oracle.reason);
    const others = markets.markets.filter((entry) => entry !== cbbtc);
    assert.deepEqual(others.map((entry) => pick(entry, ["asset", "status", "totalSupplyUSD", "totalBorrowUSD"])), [
      { asset: "USDC", status: "available", totalSupplyUSD: 1000000.01, totalBorrowUSD: 250000 },
      { asset: "USDT", status: "available", totalSupplyUSD: 2000000.01, totalBorrowUSD: 500000 },
      { asset: "WETH", status: "available", totalSupplyUSD: 3000000.01, totalBorrowUSD: 750000 },
      { asset: "IKAS", status: "available", totalSupplyUSD: 5000000.01, totalBorrowUSD: 1250000 },
    ]);
  });

  it("keeps token amounts with null USD and makes check_health_factor an error when a held price and the account read fail", async (t) => {
    const igra = await stub.startIgra(t, {
      payload: payloadWithout(0),
      arrange: (chain) => {
        chain.storedPriceReverts.set(USDC.toLowerCase(), "0x");
        chain.storedAccountRevert = "0x";
      },
    });
    const [result, health] = await answers(igra, [["getPosition", stub.USER], ["checkHealthFactor", stub.USER, 1.5]]);

    assert.deepEqual(pick(holding(result, USDC), ["supplied", "suppliedUSD", "priceSource"]), {
      supplied: 1000, suppliedUSD: null, priceSource: "unavailable",
    });
    assert.deepEqual(pick(result, ["status", "accountPriceSource", "totalCollateralUSD", "healthFactor"]), {
      status: "partial", accountPriceSource: "unavailable", totalCollateralUSD: null, healthFactor: null,
    });
    assert.deepEqual(result.gaps.map((gap) => gap.field), ["signedAccountData", "accountData", "positionAPY"]);
    assert.equal(result.gaps[0].reason, "USDC: no signed price for asset");

    assert.deepEqual(Object.keys(health), ["error", "details"]);
    assert.equal(health.error, "Health factor unavailable: incomplete account valuation");
    assert.ok(health.details.length > 0);
    assert.deepEqual(health.details, result.gaps);
  });

  const STORED_READS = [GET_ASSET_PRICE, GET_USER_ACCOUNT_DATA];
  /** Makes the stored USDC price and account reads revert with `data`. */
  const reverting = (data) => (chain) => {
    chain.storedPriceReverts.set(USDC.toLowerCase(), data);
    chain.storedAccountRevert = data;
  };
  /** Adds the stored price and account selectors to the chain knob `knob`. */
  const failing = (knob) => (chain) => {
    for (const selector of STORED_READS) chain[knob].add(selector);
  };
  /** Answers the stored price and account reads with a JSON-RPC error of `message` and no data. */
  const answering = (message) => (chain) => {
    chain.rpcErrorMessage = (request) =>
      request.method === "eth_call" && STORED_READS.includes(String(request.params[0].data).slice(0, 10)) ? message : null;
  };
  const builtinRevert = (signature, type, value) => id(signature).slice(0, 10) + AbiCoder.defaultAbiCoder().encode([type], [value]).slice(2);
  const ERROR_STRING = builtinRevert("Error(string)", "string", "market paused");
  const PANIC_OVERFLOW = builtinRevert("Panic(uint256)", "uint256", 0x11n);
  const storedFailures = [
    ["a revert with known error data", reverting(stub.STALE_OBSERVATION), "contract call reverted: StaleObservation", stub.STALE_OBSERVATION],
    ["a revert with unknown error data", reverting(stub.UNKNOWN_ERROR), `contract call reverted: custom error ${stub.UNKNOWN_ERROR}`, stub.UNKNOWN_ERROR],
    ["a revert without data", reverting("0x"), "contract call reverted: revert without data", "0x"],
    ["an Error(string) revert", reverting(ERROR_STRING), 'contract call reverted: Error("market paused")', ERROR_STRING],
    ["a Panic(uint256) revert", reverting(PANIC_OVERFLOW), "contract call reverted: Panic(0x11)", PANIC_OVERFLOW],
    ["a revert named only in the node's message", answering("execution reverted: market paused"), "contract call reverted: execution reverted: market paused", null],
    ["a dropped connection", failing("droppedSelectors"), "RPC unreachable", null],
    ["an HTTP error status", failing("httpErrorSelectors"), "RPC request failed: HTTP 503", null],
    ["a reply body that is not JSON", failing("nonJsonSelectors"), "RPC request failed", null],
  ];
  for (const [name, arrange, reason, data] of storedFailures) {
    it(`reports ${name} of the stored price and account reads as "${reason}" in market, oracle and accountData reasons`, async (t) => {
      const igra = await stub.startIgra(t, { payload: payloadWithout(0), arrange });
      const [markets, result, health] = await answers(igra, ALL_TOOLS);
      const gap = (field) => ({ field, reason, ...(data === null ? {} : { data }) });

      assert.deepEqual(market(markets, USDC).gaps, [{ field: "priceSource", reason: "no signed price for asset" }, gap("priceUSD")]);
      assert.deepEqual(markets.oracle, { status: "partial", reason: `USDC (${USDC}): ${reason}` });
      assert.deepEqual(result.gaps.filter((entry) => entry.field === "accountData"), [gap("accountData")]);
      assert.deepEqual(health.details, result.gaps);
    });
  }

  const signedFailures = [
    ["an HTTP 503 reply", "httpErrorSelectors", "RPC request failed: HTTP 503"],
    ["a reply body that is not JSON", "nonJsonSelectors", "RPC request failed"],
  ];
  for (const [name, knob, failed] of signedFailures) {
    it(`reports ${name} to the signed account and eligibility calls as "${failed}" without the body`, async (t) => {
      const igra = await stub.startIgra(t, {
        arrange: (chain) => {
          chain[knob].add(stub.WRAPPER_ABI.getFunction("getUserAccountData").selector);
          chain[knob].add(stub.STRATEGY_ABI.getFunction("userEpochState").selector);
        },
      });
      const [result] = await answers(igra, [["getPosition", stub.USER]]);

      assert.equal(result.accountPriceSource, "stored");
      assert.deepEqual(result.gaps, [
        { field: "signedAccountData", reason: `USDC: ${failed}; WETH: ${failed}` },
        { field: "eligibility", reason: failed },
      ]);
    });
  }

  it("keeps get_position fresh-signed without gaps when only a reserve the user does not hold lacks a signed price", async (t) => {
    const igra = await stub.startIgra(t, { payload: payloadWithout(4) });
    const [markets, result] = await answers(igra, [["getMarkets"], ["getPosition", stub.USER]]);

    assert.deepEqual(pick(result, ["status", "gaps", "accountPriceSource"]), { status: "available", gaps: [], accountPriceSource: "fresh-signed" });
    const partial = markets.markets.filter((entry) => entry.status === "partial");
    assert.deepEqual(partial.map((entry) => pick(entry, ["address", "priceSource", "gaps"])), [
      { address: IKAS, priceSource: "stored", gaps: [{ field: "priceSource", reason: "no signed price for asset" }] },
    ]);
  });

  it("computes net APY over the listed markets, names a held reserve outside them and reports 5 pending KSKD", async (t) => {
    const extra = stub.reserveAsset(7, "XTKN", 18);
    extra.supplied = 10n * 10n ** 18n;
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        chain.assets.push(extra);
        chain.accruedKSKD = 5n * 10n ** 18n;
      },
    });
    const [result] = await answers(igra, [["getPosition", stub.USER]]);

    const net = Math.round(((1000 * 0.03 - 1.5 * 0.05) / 100) * 10000) / 100;
    const withEmissions = Math.round((net + ((5 * 0.05 * (365 / 30)) / 100) * 100) * 100) / 100;
    assert.deepEqual(pick(result, ["status", "accountPriceSource", "avgSupplyAPY", "netPositionAPY", "netPositionAPYWithEmissions", "pendingKSKDRewards", "kskdPriceUSD"]), {
      status: "partial", accountPriceSource: "fresh-signed", avgSupplyAPY: 3, netPositionAPY: net,
      netPositionAPYWithEmissions: withEmissions, pendingKSKDRewards: 5, kskdPriceUSD: 0.05,
    });
    assert.deepEqual(result.gaps, [{ field: "positionAPY", reason: `XTKN (${extra.address}): no market data` }]);
    assert.deepEqual(pick(holding(result, extra.address), ["asset", "supplied", "suppliedUSD", "priceSource"]), {
      asset: "XTKN", supplied: 10, suppliedUSD: 70, priceSource: "fresh-signed",
    });
  });

  it("reports the position APYs null with a positionAPY gap per held reserve when none of them has a USD value", async (t) => {
    const igra = await stub.startIgra(t, {
      priceReply: stub.statusReply(503, "down"),
      arrange: (chain) => {
        chain.storedPriceReverts.set(USDC.toLowerCase(), "0x");
        chain.storedPriceReverts.set(WETH.toLowerCase(), "0x");
      },
    });
    const [result] = await answers(igra, [["getPosition", stub.USER]]);

    assert.deepEqual(pick(result, ["accountPriceSource", "totalCollateralUSD", "avgSupplyAPY", "netPositionAPY", "netPositionAPYWithEmissions"]), {
      accountPriceSource: "stored", totalCollateralUSD: 90, avgSupplyAPY: null, netPositionAPY: null, netPositionAPYWithEmissions: null,
    });
    assert.deepEqual(result.gaps.filter((gap) => gap.field === "positionAPY"), [
      { field: "positionAPY", reason: `USDC (${USDC}): USD value unavailable` },
      { field: "positionAPY", reason: `WETH (${WETH}): USD value unavailable` },
    ]);
  });

  it("reports the position APYs 0 without a positionAPY gap for a wallet without positions", async (t) => {
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        chain.assets[0].supplied = 0n;
        chain.assets[2].borrowed = 0n;
      },
    });
    const [result] = await answers(igra, [["getPosition", stub.USER]]);

    assert.deepEqual(pick(result, ["status", "gaps", "positions", "avgSupplyAPY", "netPositionAPY", "netPositionAPYWithEmissions"]), {
      status: "available", gaps: [], positions: [], avgSupplyAPY: 0, netPositionAPY: 0, netPositionAPYWithEmissions: 0,
    });
  });

  it("values $571,983,785.40 of cbBTC from raw 1150880965923 at signed price 4969964769000", async (t) => {
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        chain.assets[3].supplied = 1_150_880_965_923n;
        chain.assets[3].signedPrice = 4_969_964_769_000n;
      },
    });
    const [result] = await answers(igra, [["getPosition", stub.USER]]);
    assert.deepEqual(pick(holding(result, CBBTC), ["supplied", "suppliedUSD", "priceSource"]), {
      supplied: 11508.80965923, suppliedUSD: 571983785.4, priceSource: "fresh-signed",
    });
  });
});

describe("igra tools: KSKD price", () => {
  it("reports kskdPriceUSD null without a gap when the KSKD price fails and no rewards accrued", async (t) => {
    const igra = await stub.startIgra(t, { arrange: (chain) => chain.storedPriceReverts.set(stub.KSKD.toLowerCase(), "0x") });
    const [result] = await answers(igra, [["getPosition", stub.USER]]);
    assert.deepEqual(pick(result, ["status", "gaps", "pendingKSKDRewards", "kskdPriceUSD", "netPositionAPYWithEmissions"]), {
      status: "available", gaps: [], pendingKSKDRewards: 0, kskdPriceUSD: null, netPositionAPYWithEmissions: result.netPositionAPY,
    });
  });

  it("adds an emissionAPY gap when the KSKD price fails and rewards accrued", async (t) => {
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        chain.storedPriceReverts.set(stub.KSKD.toLowerCase(), "0x");
        chain.accruedKSKD = 5n * 10n ** 18n;
      },
    });
    const [result] = await answers(igra, [["getPosition", stub.USER]]);
    assert.deepEqual(pick(result, ["status", "pendingKSKDRewards", "kskdPriceUSD", "netPositionAPYWithEmissions"]), {
      status: "partial", pendingKSKDRewards: 5, kskdPriceUSD: null, netPositionAPYWithEmissions: null,
    });
    assert.deepEqual(result.gaps.map((gap) => gap.field), ["emissionAPY"]);
    assert.ok(result.gaps[0].reason.startsWith("KSKD price: "), result.gaps[0].reason);
  });
});

describe("igra tools: checkHealthFactor threshold", () => {
  it("refuses the threshold \"abc\" and NaN, positional or in the request object, with the threshold error", async () => {
    const child = await stub.runChild(`
      const { checkHealthFactor } = require(require("node:path").join(DIST, "tools", "checkHealthFactor.js"));
      const user = ${JSON.stringify(stub.USER)};
      Promise.all([checkHealthFactor(user, "abc"), checkHealthFactor(user, NaN), checkHealthFactor({ address: user, threshold: NaN })]).then(report);
    `, stub.igraEnv());
    assert.equal(child.code, 0, child.stderr);
    assert.deepEqual(child.refused, []);
    assert.deepEqual(child.report, ["abc", "NaN", "NaN"].map((got) => ({ error: "Threshold must be between 1.0 and 10.0", details: `Got: ${got}` })));
  });
});

describe("igra tools: configuration", () => {
  it("reports an unconfigured wrapper on chain 38833 in a signedAccountData gap bounded to 300 characters", async (t) => {
    const extras = [7, 8, 9].map((index) => stub.reserveAsset(index, `${"X".repeat(31)}${index}`, 18));
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        chain.assets.push(...extras);
        for (const asset of chain.assets) asset.supplied = 10n ** BigInt(asset.decimals);
      },
    });
    const env = { KASKAD_CHAIN_ID: "38833", KASKAD_CONTRACT_UI_DATA_PROVIDER_WRAPPER: "" };
    const [markets, result] = await answers(igra, [["getMarkets"], ["getPosition", stub.USER]], { env });

    assert.equal(igra.service.hits.count, 0);
    const [signed] = result.gaps;
    assert.equal(signed.field, "signedAccountData");
    assert.equal(signed.reason.length, 300);
    assert.ok(signed.reason.startsWith(`USDC: ${WRAPPER_MISSING}; USDT: ${WRAPPER_MISSING}; `), signed.reason);
    assert.ok(signed.reason.endsWith("…"));
    assert.equal(result.accountPriceSource, "stored");
    const gap = { field: "priceSource", reason: WRAPPER_MISSING };
    for (const entry of [...markets.markets, ...result.positions]) {
      assert.deepEqual(pick(entry, ["priceSource", "gaps"]), { priceSource: "stored", gaps: [gap] });
    }
  });
});

describe("igra tools: composed reasons", () => {
  const LONG_MESSAGE = "y".repeat(400);
  const GET_RESERVES_LIST = id("getReservesList()").slice(0, 10);
  /** Chain knob answering each eth_call whose calldata `matches` with a JSON-RPC error of LONG_MESSAGE. */
  const longErrorFor = (matches) => (request) =>
    request.method === "eth_call" && matches(String(request.params[0].data).toLowerCase()) ? LONG_MESSAGE : null;
  const assertBounded = (reason, prefix) => {
    assert.equal(reason.length, MAX_REASON_LENGTH, reason);
    assert.ok(reason.startsWith(prefix), reason);
    assert.ok(reason.endsWith("…"), reason);
  };

  it("bounds the positionAPY reason of a markets read failing with a 400-character RPC error to 300 characters", async (t) => {
    let lists = 0;
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        // The first reserve list read is get_position's own; the second is the markets read.
        chain.rpcErrorMessage = longErrorFor((data) => data.startsWith(GET_RESERVES_LIST) && ++lists === 2);
      },
    });
    const [result] = await answers(igra, [["getPosition", stub.USER]]);

    assert.deepEqual(result.gaps.map((gap) => gap.field), ["positionAPY"]);
    assertBounded(result.gaps[0].reason, "Markets unavailable: Market enumeration failed before pricing (RPC error: yyy");
    assert.deepEqual(pick(result, ["avgSupplyAPY", "netPositionAPY"]), { avgSupplyAPY: null, netPositionAPY: null });
  });

  it("bounds the emissionAPY reason of a KSKD price read failing with a 400-character RPC error to 300 characters", async (t) => {
    const kskd = stub.KSKD.slice(2).toLowerCase();
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        chain.accruedKSKD = 5n * 10n ** 18n;
        chain.rpcErrorMessage = longErrorFor((data) => data.startsWith(GET_ASSET_PRICE) && data.endsWith(kskd));
      },
    });
    const [result] = await answers(igra, [["getPosition", stub.USER]]);

    assert.deepEqual(result.gaps.map((gap) => gap.field), ["emissionAPY"]);
    assertBounded(result.gaps[0].reason, "KSKD price: RPC error: yyy");
  });

  it("bounds oracle.reason and the prefixed check_health_factor reasons when every stored price fails with a 400-character RPC error", async (t) => {
    const igra = await stub.startIgra(t, {
      priceReply: stub.statusReply(503, "down"),
      arrange: (chain) => {
        chain.rpcErrorMessage = longErrorFor((data) => data.startsWith(GET_ASSET_PRICE));
      },
    });
    const [markets, result, health] = await answers(igra, ALL_TOOLS);

    assert.equal(markets.oracle.status, "unavailable");
    assertBounded(markets.oracle.reason, `USDC (${USDC}): RPC error: yyy`);
    const prefixed = health.gaps.filter((gap) => gap.field === "priceUSD");
    assert.deepEqual(prefixed.map((gap) => gap.reason.slice(0, 4)), ["USDC", "WETH"]);
    for (const gap of prefixed) assertBounded(gap.reason, `${gap.reason.slice(0, 4)} (`);
    for (const reason of reasonsOf(markets, result, health)) assert.ok(reason.length <= MAX_REASON_LENGTH, reason);
  });
});

describe("igra tools: output contract", () => {
  it("keeps the key order of get_markets, get_position and check_health_factor", async (t) => {
    const igra = await stub.startIgra(t, {
      arrange: (chain) => chain.updateReverts.set(chain.assets[2].assetId, stub.STALE_OBSERVATION),
    });
    const [markets, result, health] = await answers(igra, ALL_TOOLS);
    assert.deepEqual(keyPaths(markets), MARKETS_KEYS);
    assert.deepEqual(keyPaths(result), POSITION_KEYS);
    assert.deepEqual(keyPaths(health), HEALTH_KEYS);
  });

  it("reads every pinned price-path call of one get_position at one block and sends only read methods", async (t) => {
    const igra = await stub.startIgra(t, { arrange: (chain) => (chain.blockStep = 1) });
    await answers(igra, [["getPosition", stub.USER]]);
    const { requests } = igra.chain;
    const lower = (address) => address.toLowerCase();
    const pinnedTargets = new Set([
      stub.WRAPPER, stub.SIGNED_ORACLE, stub.POOL_ADDRESSES_PROVIDER, stub.KASKAD_STRATEGY, ...igra.chain.assets.map((asset) => asset.feed),
    ].map(lower));
    const calls = requests.filter((request) => request.method === "eth_call");
    const pricePath = calls.filter(
      (request) => pinnedTargets.has(request.to) || (request.to === lower(stub.PRICE_ORACLE) && request.selector !== GET_ASSET_PRICE)
    );

    assert.ok(pricePath.length > 10, `${pricePath.length} price-path calls`);
    for (const target of [stub.WRAPPER, stub.SIGNED_ORACLE, stub.KASKAD_STRATEGY, stub.PRICE_ORACLE].map(lower)) {
      assert.ok(pricePath.some((request) => request.to === target), target);
    }
    const tags = new Set(calls.map((request) => request.blockTag).filter((tag) => tag !== "latest"));
    assert.equal(tags.size, 1, [...tags].join(", "));
    for (const request of pricePath) assert.notEqual(request.blockTag, "latest", `${request.to} ${request.selector}`);

    await answers(igra, ALL_TOOLS);
    assert.deepEqual([...new Set(requests.map((request) => request.method))].sort(), ["eth_blockNumber", "eth_call", "eth_chainId"]);
  });

  it("names reverts by error name or selector, never by calldata, revert payload or signature", async (t) => {
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        chain.updateReverts.set(chain.assets[0].assetId, stub.UNKNOWN_ERROR + "00".repeat(64));
        chain.rejectAssetIds.set(chain.assets[1].assetId, stub.UNKNOWN_ERROR + "cd".repeat(100));
      },
    });
    const [markets, result, health] = await answers(igra, ALL_TOOLS);

    assert.equal(market(markets, USDC).signedPriceError, `updatePrice reverted: custom error ${stub.UNKNOWN_ERROR}`);
    assert.equal(market(markets, USDT).signedPriceError, `wrapper rejected signed price: custom error ${stub.UNKNOWN_ERROR}`);
    const addresses = new Set(markets.markets.map((entry) => entry.address.toLowerCase()));
    const reasons = reasonsOf(markets, result, health);
    assert.ok(reasons.length >= 6);
    for (const reason of reasons) {
      assert.ok(!reason.includes("ab".repeat(65)), reason);
      for (const [hex] of reason.matchAll(/0x[0-9a-fA-F]*/g)) {
        assert.ok(hex.length <= 10 || (hex.length === 42 && addresses.has(hex.toLowerCase())), reason);
      }
    }
  });
});

describe("igra tools: silent RPC", () => {
  it("settles get_position within the RPC limit when the signed account and eligibility calls never answer", async (t) => {
    const limits = { rpcMs: 800, priceServiceMs: 2_000, callMs: 5_000 };
    const igra = await stub.startIgra(t, {
      arrange: (chain) => {
        chain.silentSelectors.add(stub.WRAPPER_ABI.getFunction("getUserAccountData").selector);
        chain.silentSelectors.add(stub.STRATEGY_ABI.getFunction("userEpochState").selector);
      },
    });
    const child = await igra.runTools([["getPosition", stub.USER]], { timeouts: limits });
    assert.deepEqual(child.refused, []);
    assert.equal(child.code, 0, child.stderr);
    const [result] = child.report;

    assert.ok(child.elapsedMs < SETTLE_LIMIT_MS, `${child.elapsedMs} ms`);
    assert.equal(result.accountPriceSource, "stored");
    assert.deepEqual(result.gaps, [
      { field: "signedAccountData", reason: "USDC: RPC request timeout; WETH: RPC request timeout" },
      { field: "eligibility", reason: "RPC request timeout" },
    ]);
    assert.equal(result.eligibility.note, "Eligibility unavailable");
  });

  it("reports a stored account read the RPC never answers as \"RPC request timeout\" once IGRA_TIMEOUTS.rpcMs has passed", async (t) => {
    const igra = await stub.startIgra(t, { payload: payloadWithout(0), arrange: (chain) => chain.silentSelectors.add(GET_USER_ACCOUNT_DATA) });
    const child = await igra.runTools([["getPosition", stub.USER]], { limitMs: IGRA_TIMEOUTS.rpcMs + 20_000 });
    assert.deepEqual(child.refused, []);
    assert.equal(child.code, 0, child.stderr);
    const [result] = child.report;

    assert.deepEqual(result.gaps.filter((gap) => gap.field === "accountData"), [{ field: "accountData", reason: "RPC request timeout" }]);
    const startAndOtherReadsMs = 6_000;
    assert.ok(child.elapsedMs >= IGRA_TIMEOUTS.rpcMs, `${child.elapsedMs} ms`);
    assert.ok(child.elapsedMs < IGRA_TIMEOUTS.rpcMs + startAndOtherReadsMs, `${child.elapsedMs} ms`);
  });
});
