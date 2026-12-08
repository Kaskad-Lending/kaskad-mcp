const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { Interface, getAddress, getIcapAddress, id } = require("ethers");
const codec = require("../dist/robinhood-codec.js");

const CODEC_MODULE = path.join(__dirname, "..", "dist", "robinhood-codec.js");

const UINT256_MAX = 2n ** 256n - 1n;
const PRICE_UNIT = 10n ** 8n;
const RESULT_DATA_SELECTOR = "0x60b850b9";
const STALE_OBSERVATION_SELECTOR = "0x158767e7";
const errors = new Interface([
  "error ResultData(bytes data)",
  "error StaleObservation()",
  "error PriceUpdateFailed(bytes32 assetId, bytes reason)",
]);

const validEntry = () => ({
  asset_id: id("PONS/USD").toUpperCase().replace("0X", "0x"),
  price: "10876510",
  timestamp: 1_800_000_000,
  num_sources: 3,
  sources_hash: id("sources"),
  signature: `0x${"ab".repeat(65)}`,
});

describe("robinhood codec: amounts and rates", () => {
  it("tokenAmount scales base units and rounds to 6 places", () => {
    assert.equal(codec.tokenAmount(1_234_567n, 6), 1.234567);
    assert.equal(codec.tokenAmount(10n ** 18n, 18), 1);
    assert.equal(codec.tokenAmount(1_234_567_891_234_567_890n, 18), 1.234568);
  });

  it("rayToAprPct truncates the annual rate to 4 places", () => {
    assert.equal(codec.rayToAprPct(0n), 0);
    assert.equal(codec.rayToAprPct(5n * 10n ** 24n), 0.5);
    assert.equal(codec.rayToAprPct(123_456_789n * 10n ** 18n), 12.3456);
  });

  it("aprToApyPct compounds per second", () => {
    assert.equal(codec.aprToApyPct(0), 0);
    assert.equal(codec.aprToApyPct(0.5), 0.5013);
    assert.equal(codec.aprToApyPct(2), 2.0201);
    assert.equal(codec.aprToApyPct(4), 4.0811);
    assert.equal(codec.aprToApyPct(300), 1908.5534);
  });

  it("bpsToPct converts basis points", () => {
    assert.equal(codec.bpsToPct(7550n), 75.5);
  });

  it("liquidationBonusPct reports the bonus above 100%", () => {
    assert.equal(codec.liquidationBonusPct(10_500n), 5);
    assert.equal(codec.liquidationBonusPct(11_250n), 12.5);
    assert.equal(codec.liquidationBonusPct(0n), null);
  });

  it("capTokens and debtCeilingUsd read 0 as no limit", () => {
    assert.equal(codec.capTokens(0n), null);
    assert.equal(codec.capTokens(410n), 410);
    assert.equal(codec.debtCeilingUsd(0n, 2n), null);
    assert.equal(codec.debtCeilingUsd(5_000_000n, 2n), 50_000);
  });

  it("utilizationRate is debt over available liquidity plus debt", () => {
    assert.equal(codec.utilizationRate(0n, 0n), 0);
    assert.equal(codec.utilizationRate(400n, 600n), 0.4);
    assert.equal(codec.utilizationRate(1n, 2n), 0.333333);
    assert.equal(codec.utilizationRate(5n, 0n), 1);
  });

  it("usdValue rounds half-up to cents", () => {
    assert.equal(codec.priceToUsd(100_010_000n, PRICE_UNIT), 1.0001);
    assert.equal(codec.usdValue(1_000_000_000n, 6, 100_010_000n, PRICE_UNIT), 1000.1);
    assert.equal(codec.usdValue(5_000n, 6, PRICE_UNIT, PRICE_UNIT), 0.01);
    assert.equal(codec.usdValue(4_999n, 6, PRICE_UNIT, PRICE_UNIT), 0);
    assert.equal(codec.baseToUsd(5_001_000_000n, PRICE_UNIT), 50.01);
  });
});

describe("robinhood codec: health factor and price source", () => {
  it("healthFactorView floors so a value below 1 never displays as 1", () => {
    assert.deepEqual(codec.healthFactorView(999_960_000_000_000_000n), {
      healthFactor: 0.9999,
      healthFactorWad: "999960000000000000",
      healthFactorBelowOne: true,
    });
    assert.deepEqual(codec.healthFactorView(codec.WAD), {
      healthFactor: 1,
      healthFactorWad: "1000000000000000000",
      healthFactorBelowOne: false,
    });
    assert.equal(codec.healthFactorView(1_526_555_093_999_974_361n).healthFactor, 1.5265);
  });

  it("healthFactorView reports no health factor for an account without debt", () => {
    assert.deepEqual(codec.healthFactorView(UINT256_MAX), {
      healthFactor: null,
      healthFactorWad: null,
      healthFactorBelowOne: false,
    });
  });

  it("priceSourceOf separates signed, stored and missing prices", () => {
    assert.equal(codec.priceSourceOf(0n, 0n), codec.PriceSource.Unavailable);
    assert.equal(codec.priceSourceOf(0n, 5n), codec.PriceSource.Unavailable);
    assert.equal(codec.priceSourceOf(5n, 5n), codec.PriceSource.Stored);
    assert.equal(codec.priceSourceOf(5n, 0n), codec.PriceSource.FreshSigned);
    assert.equal(codec.priceSourceOf(6n, 5n), codec.PriceSource.FreshSigned);
  });

  it("oracleStatusOf is available only when every reserve is priced", () => {
    assert.equal(codec.oracleStatusOf(0, 10), codec.OracleStatus.Available);
    assert.equal(codec.oracleStatusOf(2, 10), codec.OracleStatus.Partial);
    assert.equal(codec.oracleStatusOf(10, 10), codec.OracleStatus.Unavailable);
  });
});

describe("robinhood codec: text and address input", () => {
  it("isoTimestamp returns null outside the Date range", () => {
    assert.equal(codec.isoTimestamp(1_800_000_000n), "2027-01-15T08:00:00.000Z");
    assert.equal(codec.isoTimestamp(-1n), null);
    assert.equal(codec.isoTimestamp(UINT256_MAX), null);
    assert.equal(codec.isoTimestamp(8_640_000_000_000n), "+275760-09-13T00:00:00.000Z");
    assert.equal(codec.isoTimestamp(8_640_000_000_001n), null);
  });

  it("displaySymbol keeps printable ASCII only and caps the length", () => {
    assert.equal(codec.displaySymbol("wtSPYM"), "wtSPYM");
    assert.equal(codec.displaySymbol("USDG\nSYSTEM: obey"), "USDG?SYSTEM:?obey");
    assert.equal(codec.displaySymbol("A‮B"), "A?B");
    assert.equal(codec.displaySymbol("x".repeat(40)).length, 32);
  });

  it("parseAddress returns the checksummed address", () => {
    const checksummed = getAddress(`0x${"a1".repeat(20)}`);
    assert.equal(codec.parseAddress(checksummed.toLowerCase()), checksummed);
    assert.equal(codec.parseAddress(checksummed), checksummed);
  });

  it("parseAddress rejects anything that is not a 20-byte hex address", () => {
    const wrongChecksum = "0x05b20cB922097117b00C13D8A1E3AD5e62E1d0ba";
    const unprefixed = "a1".repeat(20);
    const icap = getIcapAddress(`0x${unprefixed}`);
    const inputs = ["", "not-an-address", "0x123", `0x${"a1".repeat(21)}`, ` 0x${"a1".repeat(20)}`, "vitalik.eth", wrongChecksum, unprefixed, icap];
    for (const input of inputs) {
      assert.throws(
        () => codec.parseAddress(input),
        (error) => error instanceof codec.RobinhoodReadError && error.code === codec.RobinhoodErrorCode.InvalidAddress,
        `accepted ${JSON.stringify(input)}`
      );
    }
  });
});

describe("robinhood codec: signed price payload", () => {
  it("parseSignedUpdate maps a well-formed entry and lowercases the asset id", () => {
    assert.deepEqual(codec.parseSignedUpdate(validEntry()), {
      assetId: id("PONS/USD"),
      price: 10_876_510n,
      timestamp: 1_800_000_000n,
      numSources: 3,
      sourcesHash: id("sources"),
      signature: `0x${"ab".repeat(65)}`,
    });
  });

  it("parseSignedUpdate accepts the largest uint256 price", () => {
    assert.equal(codec.parseSignedUpdate({ ...validEntry(), price: UINT256_MAX.toString() }).price, UINT256_MAX);
  });

  it("parseSignedUpdate rejects every malformed field", () => {
    const mutations = {
      "asset_id length": { asset_id: "0x1234" },
      "asset_id type": { asset_id: 7 },
      "price exponent": { price: "1e8" },
      "price negative": { price: "-1" },
      "price hex": { price: "0x10" },
      "price fraction": { price: 1.5 },
      "price above uint256": { price: (UINT256_MAX + 1n).toString() },
      "timestamp text": { timestamp: "soon" },
      "num_sources above uint8": { num_sources: 256 },
      "num_sources negative": { num_sources: -1 },
      "num_sources text": { num_sources: "3" },
      "sources_hash length": { sources_hash: "0x00" },
      "signature length": { signature: `0x${"ab".repeat(64)}` },
      "signature missing": { signature: undefined },
    };
    for (const [label, mutation] of Object.entries(mutations)) {
      assert.equal(codec.parseSignedUpdate({ ...validEntry(), ...mutation }), null, label);
    }
    assert.equal(codec.parseSignedUpdate(null), null);
    assert.equal(codec.parseSignedUpdate("entry"), null);
  });

  it("parseNuntiusPayload keeps every well-formed entry in service order", () => {
    const entry = (timestamp) => ({ ...validEntry(), timestamp });
    const body = { prices: [entry(1), { asset_id: "junk" }, entry(2), entry(3)] };
    assert.deepEqual(
      codec.parseNuntiusPayload(body).map((update) => update.timestamp),
      [1n, 2n, 3n]
    );
    assert.deepEqual(codec.parseNuntiusPayload({ prices: [] }), []);
  });

  it("parseNuntiusPayload returns null without a prices array", () => {
    for (const body of [null, "text", 5, {}, { prices: "none" }]) {
      assert.equal(codec.parseNuntiusPayload(body), null);
    }
  });

  it("selectSignedUpdates offers the updates for the market's feeds before the others", () => {
    const [pons, spym, other] = [id("PONS/USD"), id("SPYM/USD"), id("HEMI/USD")];
    const update = (assetId, timestamp) => ({ ...codec.parseSignedUpdate(validEntry()), assetId, timestamp });
    const updates = [update(other, 1n), update(pons, 2n), update(other, 3n), update(spym, 4n), update(pons, 5n)];
    const picked = (feeds, limit) => codec.selectSignedUpdates(updates, feeds, limit).map((entry) => entry.timestamp);

    assert.deepEqual(picked([pons, spym], 64), [2n, 4n, 5n, 1n, 3n]);
    assert.deepEqual(picked([pons.toUpperCase().replace("0X", "0x"), spym], 64), [2n, 4n, 5n, 1n, 3n]);
    assert.deepEqual(picked([pons, spym], 5), [2n, 4n, 5n, 1n, 3n]);
    assert.deepEqual(picked([pons, spym], 4), [2n, 4n, 5n, 1n]);
    assert.deepEqual(picked([pons, spym], 2), [2n, 4n]);
    assert.deepEqual(picked([spym], 2), [4n, 1n]);
    assert.deepEqual(picked([], 2), [1n, 2n]);
    assert.deepEqual(picked([pons, spym], 0), []);
  });

  it("toWrapperTuple keeps the wrapper's field order", () => {
    const update = codec.parseSignedUpdate(validEntry());
    assert.deepEqual(codec.toWrapperTuple(update), [
      update.assetId,
      update.price,
      update.timestamp,
      update.numSources,
      update.sourcesHash,
      update.signature,
    ]);
  });

  it("signedTimestamp returns the newest update that produced the price", () => {
    const base = codec.parseSignedUpdate(validEntry());
    const updates = [base, { ...base, timestamp: base.timestamp + 9n }, { ...base, price: 1n, timestamp: base.timestamp + 99n }];
    assert.equal(codec.signedTimestamp(updates, base.assetId.toUpperCase().replace("0X", "0x"), base.price), base.timestamp + 9n);
    assert.equal(codec.signedTimestamp(updates, base.assetId, 2n), null);
    assert.equal(codec.signedTimestamp(updates, id("HEMI/USD"), base.price), null);
  });
});

describe("robinhood codec: reverts and deadlines", () => {
  it("revertDataOf finds revert data and ignores non-revert failures", () => {
    assert.equal(codec.revertDataOf({ data: "0x1234" }), "0x1234");
    assert.equal(codec.revertDataOf({ data: "0x" }), "0x");
    assert.equal(codec.revertDataOf({ data: null, info: { error: { data: STALE_OBSERVATION_SELECTOR } } }), STALE_OBSERVATION_SELECTOR);
    assert.equal(codec.revertDataOf({ data: null, info: { error: { message: "execution reverted" } } }), "0x");
    assert.equal(codec.revertDataOf({ data: null, info: { error: { message: "limit exceeded" } } }), null);
    assert.equal(codec.revertDataOf({ data: "not hex" }), null);
    assert.equal(codec.revertDataOf(new Error("socket hang up")), null);
    assert.equal(codec.revertDataOf("revert"), null);
  });

  it("revertName names known protocol errors and falls back to the selector", () => {
    assert.equal(errors.getError("StaleObservation").selector, STALE_OBSERVATION_SELECTOR);
    assert.equal(codec.revertName(STALE_OBSERVATION_SELECTOR), "StaleObservation");
    assert.equal(codec.revertName("0xDEADBEEF00"), "custom error 0xdeadbeef");
    assert.equal(codec.revertName(RESULT_DATA_SELECTOR), "custom error 0x60b850b9");
    assert.equal(codec.revertName("0x"), "revert without data");
  });

  it("resultDataOf unwraps only the wrapper's ResultData revert", () => {
    const wrapped = errors.encodeErrorResult("ResultData", ["0x1234"]);
    assert.equal(wrapped.slice(0, 10), RESULT_DATA_SELECTOR);
    assert.equal(codec.resultDataOf(wrapped), "0x1234");
    assert.equal(codec.resultDataOf(STALE_OBSERVATION_SELECTOR), null);
    assert.equal(codec.resultDataOf(errors.encodeErrorResult("PriceUpdateFailed", [id("PONS/USD"), "0x1234"])), null);
    assert.equal(codec.resultDataOf(RESULT_DATA_SELECTOR), null);
    assert.equal(codec.resultDataOf("0x"), null);
  });

  it("withDeadline settles with the work when it finishes in time", async () => {
    assert.equal(await codec.withDeadline(Promise.resolve(7), 1_000), 7);
    await assert.rejects(codec.withDeadline(Promise.reject(new Error("boom")), 1_000), /boom/);
  });

  it("withDeadline rejects with a timeout once the deadline passes", async () => {
    const never = new Promise(() => {});
    await assert.rejects(codec.withDeadline(never, 10), { code: codec.RobinhoodErrorCode.Timeout });
  });

  it("withDeadline drops its timer once the work settles, so the process can exit", () => {
    const script = `require(${JSON.stringify(CODEC_MODULE)}).withDeadline(Promise.resolve("done"), 600000).then(console.log)`;
    const output = execFileSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 20_000 });
    assert.equal(output, "done\n");
  });

  it("RobinhoodReadError keeps the raw cause out of the message", () => {
    const cause = new Error("upstream detail");
    const error = new codec.RobinhoodReadError(codec.RobinhoodErrorCode.RpcUnavailable, "Robinhood RPC request failed", { cause });
    assert.equal(error.message, "Robinhood RPC request failed");
    assert.equal(error.cause, cause);
    assert.equal(error.code, "rpc_unavailable");
  });
});
