const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Interface, id } = require("ethers");
const stub = require("./helpers/igra-stub.js");
const { freshIgraUpdates } = require("../dist/igra-prices.js");
const { PriceSource } = require("../dist/robinhood-codec.js");

const MAX_PRICE_RESPONSE_BYTES = 1_048_576;
const PINNED = "0x1e8480";
const ORACLE_CALLS = new Interface([
  "function getSourceOfAsset(address) view returns (address)",
  "function validSigner(address) view returns (bool)",
  "function updatePrice(bytes32,uint256,uint256,uint8,bytes32,bytes)",
]);
const UPDATE_PRICE = ORACLE_CALLS.getFunction("updatePrice").selector;
const VALID_SIGNER = ORACLE_CALLS.getFunction("validSigner").selector;
const GET_RESERVES_DATA = stub.WRAPPER_ABI.getFunction("getReservesData").selector;

const keyOf = (asset) => asset.address.toLowerCase();
const ethCalls = (chain) => chain.requests.filter((request) => request.method === "eth_call");
const callsOf = (chain, selector) => ethCalls(chain).filter((request) => request.selector === selector);
const withEntries = (edit) => (chain) => {
  const payload = stub.signedPayload(chain);
  edit(payload.prices, chain);
  return payload;
};

function assertFresh(result, asset) {
  const key = keyOf(asset);
  assert.equal(result.errors.get(key), undefined, `${key}: ${result.errors.get(key)}`);
  assert.deepEqual(result.prices.get(key), {
    price: asset.signedPrice,
    source: PriceSource.FreshSigned,
    signedAt: stub.NOW - 30n,
  });
  assert.equal(result.consumerPrices.get(key), asset.signedPrice);
  assert.equal(result.updates.get(key).price, asset.signedPrice);
}

const isOffered = (result, key) => result.offered.some((update) => update.asset.toLowerCase() === key);

/** The asset has an error and no price; `offered` says whether its update stayed in the consumer call. */
function assertUnavailable(result, asset, reason, offered = false) {
  const key = keyOf(asset);
  assert.match(result.errors.get(key) ?? "", reason);
  assert.equal(result.prices.has(key), false);
  assert.equal(result.consumerPrices.has(key), false);
  assert.equal(result.updates.has(key), false);
  assert.equal(isOffered(result, key), offered);
}

function assertAllUnavailable(result, chain, reason) {
  for (const asset of chain.assets) assertUnavailable(result, asset, reason);
  assert.equal(result.offered.length, 0);
}

/** Only `index` is unavailable for `reason`; the other four are fresh. */
function assertOnlyUnavailable(result, chain, index, reason, offered = false) {
  chain.assets.forEach((asset, position) => {
    if (position === index) assertUnavailable(result, asset, reason, offered);
    else assertFresh(result, asset);
  });
}

/** Price service body of exactly `bytes` bytes that carries fresh prices. */
function paddedBody(bytes) {
  const body = { ...stub.signedPayload(stub.createChain()), pad: "" };
  body.pad = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(body)));
  return JSON.stringify(body);
}

const rawReply = (text) => (response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(text);
};

describe("freshIgraUpdates happy path", () => {
  it("prices every asset from the consumer with the applied signed update", async (t) => {
    const { chain, read } = await stub.startIgra(t);
    const result = await read();
    for (const asset of chain.assets) assertFresh(result, asset);
    assert.equal(result.offered.length, 5);
    assert.equal(result.blockNumber, chain.blockNumber);
  });

  it("sends every eth_call at the one block pinned by one eth_chainId and one eth_blockNumber", async (t) => {
    const { chain, read } = await stub.startIgra(t);
    await read();
    assert.equal(chain.requests.filter((request) => request.method === "eth_chainId").length, 1);
    assert.equal(chain.requests.filter((request) => request.method === "eth_blockNumber").length, 1);
    assert.ok(ethCalls(chain).length > 20);
    for (const call of ethCalls(chain)) assert.equal(call.blockTag, PINNED, `${call.to} ${call.selector}`);
  });

  it("sends no RPC method but eth_chainId, eth_blockNumber and eth_call", async (t) => {
    const { chain, read } = await stub.startIgra(t);
    await read();
    assert.deepEqual(new Set(chain.requests.map((request) => request.method)), new Set(["eth_chainId", "eth_blockNumber", "eth_call"]));
  });

  it("simulates updatePrice once per asset by eth_call to the feed's oracle", async (t) => {
    const { chain, read } = await stub.startIgra(t);
    await read();
    const simulations = callsOf(chain, UPDATE_PRICE);
    assert.equal(simulations.length, 5);
    for (const call of simulations) assert.equal(call.to, stub.SIGNED_ORACLE.toLowerCase());
    assert.equal(callsOf(chain, VALID_SIGNER).length, 5);
  });

  it("leaves no open RPC connection after the read", async (t) => {
    const { rpc, read } = await stub.startIgra(t);
    await read();
    assert.equal(await rpc.lingeringConnections(), 0);
  });

  it("asks the price service for JSON", async (t) => {
    const seen = [];
    const { chain, read } = await stub.startIgra(t, {
      priceReply: (response) => {
        seen.push(response.req.headers.accept);
        stub.jsonReply(stub.signedPayload(stub.createChain()))(response);
      },
    });
    const result = await read();
    assert.deepEqual(seen, ["application/json"]);
    assertFresh(result, chain.assets[0]);
  });

  it("makes no request for an empty address list", async (t) => {
    const { chain, service, options } = await stub.startIgra(t);
    const result = await freshIgraUpdates([], options);
    assert.equal(result.errors.size, 0);
    assert.equal(chain.requests.length, 0);
    assert.equal(service.hits.count, 0);
  });

  it("fails only an invalid asset address", async (t) => {
    const { chain, options } = await stub.startIgra(t);
    const result = await freshIgraUpdates([...chain.assets.map((asset) => asset.address), "0x1234"], options);
    assert.equal(result.errors.get("0x1234"), "invalid asset address");
    for (const asset of chain.assets) assertFresh(result, asset);
  });
});

describe("freshIgraUpdates price service failures", () => {
  const replies = [
    ["HTTP 500", stub.statusReply(500, "upstream detail"), /^price service HTTP 500$/],
    ["a non-JSON body", rawReply("<html>"), /^price service response is not JSON$/],
    ["null", stub.jsonReply(null), /^price service response has no prices array$/],
    ["prices as an object", stub.jsonReply({ prices: {} }), /^price service response has no prices array$/],
  ];
  for (const [name, priceReply, reason] of replies) {
    it(`fails every asset and prices none on ${name}`, async (t) => {
      const { chain, read } = await stub.startIgra(t, { priceReply });
      const result = await read();
      assertAllUnavailable(result, chain, reason);
      assert.equal(callsOf(chain, GET_RESERVES_DATA).length, 0);
    });
  }

  it("fails every asset and prices none when the price service refuses the connection", async (t) => {
    const { chain, options } = await stub.startIgra(t);
    const endpoints = { ...options.endpoints, signedPricesUrl: stub.UNREACHABLE_URL };
    const result = await freshIgraUpdates(chain.assets.map((asset) => asset.address), { ...options, endpoints });
    assertAllUnavailable(result, chain, /^price service request failed$/);
  });

  it("fails every asset with a timeout within the price service limit + 1 s when it never answers", async (t) => {
    const timeouts = { rpcMs: 2_000, priceServiceMs: 300, callMs: 10_000 };
    const { chain, read } = await stub.startIgra(t, { priceReply: () => {}, timeouts });
    const started = Date.now();
    const result = await read();
    assert.ok(Date.now() - started < timeouts.priceServiceMs + 1_000);
    assertAllUnavailable(result, chain, /timeout/);
  });

  it("fails every asset as too large when the body exceeds 1 MiB", async (t) => {
    const { chain, read } = await stub.startIgra(t, { priceReply: rawReply(paddedBody(MAX_PRICE_RESPONSE_BYTES + 1)) });
    assertAllUnavailable(await read(), chain, /too large/);
  });

  it("accepts a body of exactly 1 MiB", async (t) => {
    const { chain, read } = await stub.startIgra(t, { priceReply: rawReply(paddedBody(MAX_PRICE_RESPONSE_BYTES)) });
    const result = await read();
    for (const asset of chain.assets) assertFresh(result, asset);
  });

  it("refuses a redirect to another origin and never fetches its target", async (t) => {
    const target = await stub.startCountingPriceService(stub.jsonReply(stub.signedPayload(stub.createChain())));
    t.after(() => target.close());
    const { chain, read } = await stub.startIgra(t, {
      priceReply: (response) => {
        response.writeHead(302, { location: target.url });
        response.end();
      },
    });
    const result = await read();
    assertAllUnavailable(result, chain, /^price service request failed$/);
    assert.equal(target.hits.count, 0);
    assert.equal(callsOf(chain, GET_RESERVES_DATA).length, 0);
  });
});

describe("freshIgraUpdates RPC failures", () => {
  it("fails every asset with a timeout within the RPC limit + 1 s when eth_call is never answered", async (t) => {
    const timeouts = { rpcMs: 300, priceServiceMs: 2_000, callMs: 10_000 };
    const { chain, rpc, read } = await stub.startIgra(t, { arrange: (state) => (state.silentCalls = true), timeouts });
    const started = Date.now();
    const result = await read();
    assert.ok(Date.now() - started < timeouts.rpcMs + 1_000);
    assertAllUnavailable(result, chain, /timeout/);
    assert.equal(await rpc.lingeringConnections(), 0);
  });

  it("stops at the call deadline with a timeout for every asset and closes its connections", async (t) => {
    const timeouts = { rpcMs: 10_000, priceServiceMs: 10_000, callMs: 300 };
    const { chain, rpc, read } = await stub.startIgra(t, { arrange: (state) => (state.silentCalls = true), timeouts });
    const started = Date.now();
    const result = await read();
    assert.ok(Date.now() - started < timeouts.callMs + 1_000);
    assertAllUnavailable(result, chain, /^signed price read timeout$/);
    assert.equal(await rpc.lingeringConnections(), 0);
  });

  it("fails every asset without an eth_call when the RPC reports another chain id", async (t) => {
    const { chain, read } = await stub.startIgra(t, { arrange: (state) => (state.rawChainId = "0x1") });
    assertAllUnavailable(await read(), chain, /^RPC chain id mismatch: expected 38833, received 1$/);
    assert.equal(ethCalls(chain).length, 0);
  });

  it("fails every asset when the RPC reports a malformed chain id", async (t) => {
    const { chain, read } = await stub.startIgra(t, { arrange: (state) => (state.rawChainId = "38833") });
    assertAllUnavailable(await read(), chain, /^RPC returned a malformed chain id$/);
  });
});

describe("freshIgraUpdates payload selection", () => {
  it("makes only an asset with two entries unavailable", async (t) => {
    const payload = withEntries((prices, chain) => prices.push(stub.priceEntry(chain.assets[2].assetId, 7n, stub.NOW - 30n)));
    const { chain, read } = await stub.startIgra(t, { payload });
    assertOnlyUnavailable(await read(), chain, 2, /^duplicate signed price for asset$/);
  });

  it("makes only an asset without an entry unavailable", async (t) => {
    const payload = withEntries((prices) => prices.splice(1, 1));
    const { chain, read } = await stub.startIgra(t, { payload });
    assertOnlyUnavailable(await read(), chain, 1, /^no signed price for asset$/);
  });

  it("offers exactly the five reserve updates out of 23 entries", async (t) => {
    const payload = withEntries((prices) => {
      for (let index = 0; index < 18; index += 1) prices.unshift(stub.priceEntry(id(`filler-${index}`), 1n, stub.NOW));
    });
    const { chain, read } = await stub.startIgra(t, { payload });
    const result = await read();
    for (const asset of chain.assets) assertFresh(result, asset);
    assert.deepEqual(chain.wrapperCalls.map((call) => call.assetIds), [chain.assets.map((asset) => asset.assetId)]);
    assert.equal(callsOf(chain, UPDATE_PRICE).length, 5);
  });

  it("makes only an asset without a price source unavailable", async (t) => {
    const { chain, read } = await stub.startIgra(t, { arrange: (state) => (state.assets[3].feed = null) });
    assertOnlyUnavailable(await read(), chain, 3, /^no price source for asset$/);
  });

  const malformed = [
    ["a hex price", (entry) => (entry.price = "0x10")],
    ["an array price", (entry) => (entry.price = [5])],
    ["a padded price", (entry) => (entry.price = " 12 ")],
    ["a price above 2^53", (entry) => (entry.price = 2 ** 53 + 2)],
    ["a boolean source count", (entry) => (entry.num_sources = true)],
    ["an empty signature", (entry) => (entry.signature = "0x")],
    ["a zero price", (entry) => (entry.price = "0")],
    ["a zero source count", (entry) => (entry.num_sources = 0)],
    ["a zero timestamp", (entry) => (entry.timestamp = 0)],
    ["a signer that is not an address", (entry) => (entry.signer = "signer")],
  ];
  for (const [name, edit] of malformed) {
    it(`makes only an asset with ${name} unavailable as malformed`, async (t) => {
      const { chain, read } = await stub.startIgra(t, { payload: withEntries((prices) => edit(prices[0])) });
      assertOnlyUnavailable(await read(), chain, 0, /^malformed signed price payload$/);
    });
  }

  it("fails every asset as malformed when no signer is given", async (t) => {
    const payload = (chain) => ({ prices: stub.signedPayload(chain).prices });
    const { chain, read } = await stub.startIgra(t, { payload });
    assertAllUnavailable(await read(), chain, /^malformed signed price payload$/);
  });
});

describe("freshIgraUpdates on-chain checks", () => {
  it("makes only an asset whose signer the oracle does not authorize unavailable", async (t) => {
    const payload = withEntries((prices) => (prices[4].signer = stub.fakeAddress("bb")));
    const { chain, read } = await stub.startIgra(t, { payload });
    assertOnlyUnavailable(await read(), chain, 4, /^signed price signer is not authorized$/);
  });

  it("refuses by wall clock an update older than one hour or more than 300 s ahead", async (t) => {
    const signedAt = [stub.NOW - 7_200n, stub.NOW + 3_600n, stub.NOW - 3_601n, stub.NOW + 301n];
    const payload = withEntries((prices) => signedAt.forEach((timestamp, index) => (prices[index].timestamp = Number(timestamp))));
    const { chain, read } = await stub.startIgra(t, { payload });
    const result = await read();
    assertUnavailable(result, chain.assets[0], /^signed price is too old$/);
    assertUnavailable(result, chain.assets[1], /^signed price timestamp is in the future$/);
    assertUnavailable(result, chain.assets[2], /^signed price is too old$/);
    assertUnavailable(result, chain.assets[3], /^signed price timestamp is in the future$/);
    assertFresh(result, chain.assets[4]);
  });

  it("accepts an update exactly one hour old or exactly 300 s ahead", async (t) => {
    const payload = withEntries((prices) => {
      prices[0].timestamp = Number(stub.NOW - 3_600n);
      prices[1].timestamp = Number(stub.NOW + 300n);
    });
    const { chain, read } = await stub.startIgra(t, { payload });
    const result = await read();
    assert.equal(result.prices.get(keyOf(chain.assets[0])).signedAt, stub.NOW - 3_600n);
    assert.equal(result.prices.get(keyOf(chain.assets[1])).signedAt, stub.NOW + 300n);
  });

  it("names an updatePrice revert by selector without signature or calldata, sparing the other assets", async (t) => {
    const { chain, read } = await stub.startIgra(t, {
      arrange: (state) => state.updateReverts.set(state.assets[2].assetId, stub.UNKNOWN_ERROR),
    });
    const result = await read();
    assertOnlyUnavailable(result, chain, 2, new RegExp(`^updatePrice reverted: custom error ${stub.UNKNOWN_ERROR}$`));
    const message = result.errors.get(keyOf(chain.assets[2]));
    assert.equal(message.includes("abab"), false);
    assert.equal(message.includes(UPDATE_PRICE), false);
  });

  it("names a known updatePrice revert by its error name", async (t) => {
    const { chain, read } = await stub.startIgra(t, {
      arrange: (state) => state.updateReverts.set(state.assets[0].assetId, stub.FUTURE_OBSERVATION),
    });
    assertOnlyUnavailable(await read(), chain, 0, /^updatePrice reverted: FutureObservation$/);
  });
});

describe("freshIgraUpdates consumer step", () => {
  it("drops an asset the wrapper rejects, names the reason and prices the rest", async (t) => {
    const { chain, read } = await stub.startIgra(t, {
      arrange: (state) => state.rejectAssetIds.set(state.assets[3].assetId, stub.STALE_OBSERVATION),
    });
    const result = await read();
    assertOnlyUnavailable(result, chain, 3, /^wrapper rejected signed price: StaleObservation$/);
    const ids = chain.assets.map((asset) => asset.assetId);
    assert.deepEqual(chain.wrapperCalls.map((call) => call.assetIds), [ids, ids.filter((_, index) => index !== 3)]);
  });

  it("names a wrapper rejection with an unknown reason by its selector", async (t) => {
    const { chain, read } = await stub.startIgra(t, {
      arrange: (state) => state.rejectAssetIds.set(state.assets[1].assetId, stub.UNKNOWN_ERROR),
    });
    assertOnlyUnavailable(await read(), chain, 1, new RegExp(`^wrapper rejected signed price: custom error ${stub.UNKNOWN_ERROR}$`));
  });

  it("stops after one wrapper call per asset when the wrapper rejects them all", async (t) => {
    const { chain, read } = await stub.startIgra(t, {
      arrange: (state) => state.assets.forEach((asset) => state.rejectAssetIds.set(asset.assetId, "0x")),
    });
    const result = await read();
    assertAllUnavailable(result, chain, /^wrapper rejected signed price: revert without data$/);
    assert.equal(chain.wrapperCalls.length, 5);
  });

  const batchReverts = [
    ["a revert without data", (state) => (state.wrapperRevertData = "0x"), /^wrapper reverted: revert without data$/],
    [
      "a cut ResultData revert",
      (state) => (state.wrapperRevertData = stub.WRAPPER_ABI.encodeErrorResult("ResultData", ["0x1234"]).slice(0, 74)),
      /^wrapper reverted: custom error 0x60b850b9$/,
    ],
    ["a truncated ResultData payload", (state) => (state.truncateResult = true), /^contract returned undecodable data$/],
  ];
  for (const [name, arrange, reason] of batchReverts) {
    it(`leaves every asset unavailable on ${name}`, async (t) => {
      const { chain, read } = await stub.startIgra(t, { arrange });
      assertAllUnavailable(await read(), chain, reason);
    });
  }

  it("reports a consumer price other than the signed price as stored, not applied", async (t) => {
    const { chain, read } = await stub.startIgra(t, {
      arrange: (state) => state.consumerPrices.set(keyOf(state.assets[0]), 123n),
    });
    const result = await read();
    const key = keyOf(chain.assets[0]);
    assert.deepEqual(result.prices.get(key), { price: 123n, source: PriceSource.Stored, signedAt: null });
    assert.equal(result.consumerPrices.get(key), 123n);
    assert.equal(result.updates.has(key), false);
    assert.equal(result.errors.has(key), false);
    for (const asset of chain.assets.slice(1)) assertFresh(result, asset);
  });

  it("makes only a reserve the consumer leaves out unavailable", async (t) => {
    const { chain, read } = await stub.startIgra(t, { arrange: (state) => state.omitReserves.add(keyOf(state.assets[4])) });
    assertOnlyUnavailable(await read(), chain, 4, /^consumer reported no price for asset$/, true);
  });

  it("makes only a reserve with a zero consumer price unavailable", async (t) => {
    const { chain, read } = await stub.startIgra(t, {
      arrange: (state) => state.consumerPrices.set(keyOf(state.assets[1]), 0n),
    });
    assertOnlyUnavailable(await read(), chain, 1, /^consumer reported no price for asset$/, true);
  });

  const batchMismatches = [
    ["a consumer base unit of 1e18", (state) => (state.resultBase.unit = 10n ** 18n), /^Consumer base scale mismatch/],
    ["a consumer USD price other than 1e8", (state) => (state.resultBase.priceInUsd = 2n * stub.USD_UNIT), /^Consumer base scale mismatch/],
    ["an oracle base unit of 1e18", (state) => (state.baseUnit = 10n ** 18n), /^Unsupported oracle base denomination/],
    ["an oracle base currency other than USD", (state) => (state.baseCurrency = stub.fakeAddress("99")), /^Unsupported oracle base denomination/],
    ["a wrapper bound to another data provider", (state) => (state.wrapperUiDataProvider = stub.fakeAddress("99")), /^Wrapper deployment binding mismatch$/],
    ["a wrapper bound to another oracle", (state) => (state.wrapperOracle = stub.fakeAddress("98")), /^Wrapper deployment binding mismatch$/],
    ["a registry with another price oracle", (state) => (state.registryOracle = stub.fakeAddress("97")), /^Pool provider binding mismatch$/],
    ["a registry with another pool", (state) => (state.registryPool = stub.fakeAddress("96")), /^Pool provider binding mismatch$/],
  ];
  for (const [name, arrange, reason] of batchMismatches) {
    it(`leaves every asset unavailable on ${name}`, async (t) => {
      const { chain, read } = await stub.startIgra(t, { arrange });
      assertAllUnavailable(await read(), chain, reason);
    });
  }

  it("checks the deployment before simulating the wrapper", async (t) => {
    const { chain, read } = await stub.startIgra(t, { arrange: (state) => (state.wrapperOracle = stub.fakeAddress("98")) });
    await read();
    assert.equal(chain.wrapperCalls.length, 0);
  });

  it("keeps an asset's own error when the batch fails later", async (t) => {
    const { chain, read } = await stub.startIgra(t, {
      payload: withEntries((prices) => prices.splice(0, 1)),
      arrange: (state) => (state.resultBase.unit = 10n ** 18n),
    });
    const result = await read();
    assertUnavailable(result, chain.assets[0], /^no signed price for asset$/);
    for (const asset of chain.assets.slice(1)) assertUnavailable(result, asset, /^Consumer base scale mismatch/);
  });
});
