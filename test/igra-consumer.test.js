const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const stub = require("./helpers/igra-stub.js");
const {
  decodeConsumerPrices,
  freshIgraAccountData,
  verifyStoredUsdBase,
} = require("../dist/igra-consumer.js");
const { IgraPriceError } = require("../dist/igra-provider.js");

const PINNED = "0x1e8480";
const ACCOUNT_FIELDS = [
  "totalCollateralBase",
  "totalDebtBase",
  "availableBorrowsBase",
  "currentLiquidationThreshold",
  "ltv",
  "healthFactor",
];

const keyOf = (asset) => asset.address.toLowerCase();
const methodsAfter = (chain, start) => chain.requests.slice(start).map((request) => request.method);

/** A fresh read of all five assets, then account data of `user` under `timeouts`; `arrange` edits the chain in between. */
async function readAccount(t, { arrange, user = stub.USER, timeouts = stub.TIMEOUTS } = {}) {
  const igra = await stub.startIgra(t);
  const fresh = await igra.read();
  const start = igra.chain.requests.length;
  if (arrange) arrange(igra.chain);
  const outcome = freshIgraAccountData(fresh, user, { ...igra.options, timeouts });
  return { ...igra, fresh, start, outcome };
}

function reservesData(rows, base = [stub.USD_UNIT, stub.USD_UNIT, 0n, 8]) {
  return stub.UI_ABI.encodeFunctionResult("getReservesData", [rows, base]);
}

describe("freshIgraAccountData", () => {
  it("decodes the six account values the wrapper returns with every offered update", async (t) => {
    const { chain, fresh, outcome } = await readAccount(t);
    const account = await outcome;
    assert.deepEqual(
      ACCOUNT_FIELDS.map((field) => account.accountData[field]),
      chain.account
    );
    assert.equal(account.errors.size, 0);
    assert.equal(account.offered.length, 5);
    assert.equal(account.blockNumber, fresh.blockNumber);
    const last = chain.wrapperCalls.at(-1);
    assert.equal(last.name, "getUserAccountData");
    assert.equal(last.user, stub.USER);
    assert.deepEqual(last.assetIds, chain.assets.map((asset) => asset.assetId));
  });

  it("reads at the block of the fresh read with one eth_chainId and no eth_blockNumber", async (t) => {
    const { chain, start, outcome } = await readAccount(t, { arrange: (state) => (state.blockNumber += 7) });
    await outcome;
    assert.deepEqual(methodsAfter(chain, start), ["eth_chainId", "eth_call"]);
    assert.equal(chain.requests.at(-1).blockTag, PINNED);
  });

  it("drops an update the wrapper rejects, names its reason and applies the rest", async (t) => {
    const { chain, outcome } = await readAccount(t, {
      arrange: (state) => state.rejectAssetIds.set(state.assets[2].assetId, stub.STALE_OBSERVATION),
    });
    const account = await outcome;
    assert.deepEqual([...account.errors], [[keyOf(chain.assets[2]), "wrapper rejected signed price: StaleObservation"]]);
    assert.equal(account.offered.length, 4);
    assert.equal(account.offered.some((update) => update.assetId === chain.assets[2].assetId), false);
    const ids = chain.assets.map((asset) => asset.assetId);
    assert.deepEqual(
      chain.wrapperCalls.slice(-2).map((call) => call.assetIds),
      [ids, ids.filter((_, index) => index !== 2)]
    );
  });

  it("throws when the wrapper rejects every update", async (t) => {
    const { outcome } = await readAccount(t, {
      arrange: (state) => state.assets.forEach((asset) => state.rejectAssetIds.set(asset.assetId, "0x")),
    });
    await assert.rejects(outcome, { name: "IgraPriceError", message: "wrapper rejected every signed price" });
  });

  it("throws a short error on a truncated ResultData payload", async (t) => {
    const { outcome } = await readAccount(t, { arrange: (state) => (state.truncateResult = true) });
    await assert.rejects(outcome, { name: "IgraPriceError", message: "contract returned undecodable data" });
  });

  it("names a wrapper revert only by its selector", async (t) => {
    const { outcome } = await readAccount(t, { arrange: (state) => (state.wrapperRevertData = stub.UNKNOWN_ERROR) });
    const error = await outcome.then(() => null, (reason) => reason);
    assert.ok(error instanceof IgraPriceError);
    assert.equal(error.message, `wrapper reverted: custom error ${stub.UNKNOWN_ERROR}`);
  });

  it("throws when the RPC has moved to another chain", async (t) => {
    const { chain, start, outcome } = await readAccount(t, { arrange: (state) => (state.rawChainId = "0x1") });
    await assert.rejects(outcome, { message: "RPC chain id mismatch: expected 38833, received 1" });
    assert.deepEqual(methodsAfter(chain, start), ["eth_chainId"]);
  });

  it("throws a timeout at the call deadline and closes its connections", async (t) => {
    const timeouts = { rpcMs: 10_000, priceServiceMs: 2_000, callMs: 300 };
    const { rpc, outcome } = await readAccount(t, { arrange: (state) => (state.silent = true), timeouts });
    const started = Date.now();
    await assert.rejects(outcome, { name: "IgraPriceError", message: "signed price read timeout" });
    assert.ok(Date.now() - started < timeouts.callMs + 1_000);
    assert.equal(await rpc.lingeringConnections(), 0);
  });

  it("refuses an invalid user address without a request", async (t) => {
    const { chain, start, outcome } = await readAccount(t, { user: "0x1234" });
    await assert.rejects(outcome, { message: "invalid user address" });
    assert.equal(chain.requests.length, start);
  });

  it("refuses a fresh read that offered no update without a request", async (t) => {
    const igra = await stub.startIgra(t, { priceReply: stub.statusReply(500, "down") });
    const fresh = await igra.read();
    const start = igra.chain.requests.length;
    await assert.rejects(freshIgraAccountData(fresh, stub.USER, igra.options), {
      message: "no fresh signed prices to apply",
    });
    assert.equal(igra.chain.requests.length, start);
  });
});

describe("verifyStoredUsdBase", () => {
  const optionsOf = (rpc) => ({ endpoints: { rpcUrl: rpc.url, signedPricesUrl: stub.UNREACHABLE_URL }, timeouts: stub.TIMEOUTS });

  async function startChain(t, arrange) {
    const chain = stub.createChain();
    if (arrange) arrange(chain);
    const rpc = await stub.startRpc(chain);
    t.after(() => rpc.close());
    return { chain, rpc };
  }

  it("accepts a USD / 1e8 base read at one pinned block", async (t) => {
    const { chain, rpc } = await startChain(t);
    await verifyStoredUsdBase(optionsOf(rpc));
    const calls = chain.requests.filter((request) => request.method === "eth_call");
    assert.equal(calls.length, 2);
    for (const call of calls) assert.equal(call.blockTag, PINNED);
    assert.equal(await rpc.lingeringConnections(), 0);
  });

  it("refuses an 18-decimal base unit", async (t) => {
    const { rpc } = await startChain(t, (state) => (state.baseUnit = 10n ** 18n));
    await assert.rejects(verifyStoredUsdBase(optionsOf(rpc)), {
      name: "IgraPriceError",
      message: "Unsupported oracle base denomination: expected USD / 1e8",
    });
  });

  it("refuses an RPC on another chain", async (t) => {
    const { rpc } = await startChain(t, (state) => (state.rawChainId = "0x1"));
    await assert.rejects(verifyStoredUsdBase(optionsOf(rpc)), { message: /^RPC chain id mismatch/ });
  });

  it("with no argument reads the configured RPC and reports it unreachable", async () => {
    await assert.rejects(verifyStoredUsdBase(), { name: "IgraPriceError", message: "RPC unreachable" });
  });
});

describe("decodeConsumerPrices", () => {
  const [first, second, third] = [stub.fakeAddress("d1"), stub.fakeAddress("d2"), stub.fakeAddress("d3")];

  it("matches rows by underlying asset regardless of order or case", () => {
    const result = reservesData([stub.reserveRow(second, 20n), stub.reserveRow(first, 10n)]);
    const decoded = decodeConsumerPrices(result, [first.toLowerCase(), second]);
    assert.deepEqual([...decoded.prices], [[first.toLowerCase(), 10n], [second.toLowerCase(), 20n]]);
    assert.equal(decoded.errors.size, 0);
  });

  it("fails only an asset that is missing, zero-priced or listed twice", () => {
    const fourth = stub.fakeAddress("d4");
    const rows = [
      stub.reserveRow(first, 10n),
      stub.reserveRow(second, 0n),
      stub.reserveRow(third, 30n),
      stub.reserveRow(third, 31n),
    ];
    const decoded = decodeConsumerPrices(reservesData(rows), [first, second, third, fourth]);
    assert.deepEqual([...decoded.prices], [[first.toLowerCase(), 10n]]);
    assert.deepEqual(
      [...decoded.errors.keys()],
      [second, third, fourth].map((address) => address.toLowerCase())
    );
    for (const message of decoded.errors.values()) assert.equal(message, "consumer reported no price for asset");
  });

  const scales = [
    ["an 18-decimal unit", [10n ** 18n, stub.USD_UNIT, 0n, 8]],
    ["a USD price other than 1e8", [stub.USD_UNIT, 99_990_000n, 0n, 8]],
  ];
  for (const [name, base] of scales) {
    it(`fails the whole batch on ${name}`, () => {
      assert.throws(() => decodeConsumerPrices(reservesData([stub.reserveRow(first, 10n)], base), [first]), {
        name: "IgraPriceError",
        message: "Consumer base scale mismatch: expected USD / 1e8",
      });
    });
  }
});
