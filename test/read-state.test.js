const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { readError, readField, formatReadNumber, MAX_REASON_LENGTH } = require("../dist/read-state.js");
const { safeCall } = require("../dist/rpc.js");

/** Shape of an ethers v6 CALL_EXCEPTION. */
function callException(data) {
  const error = new Error(`execution reverted (action="call", data="${data}", transaction={ "data": "0x${"ab".repeat(2000)}" }, code=CALL_EXCEPTION)`);
  error.shortMessage = "execution reverted";
  error.info = { error: { data } };
  return error;
}

describe("readError", () => {
  it("prefers the ethers short message over the call dump", () => {
    assert.deepEqual(readError(callException("0x08c379a0")), { reason: "execution reverted", data: "0x08c379a0" });
  });

  it("bounds a long message to MAX_REASON_LENGTH ending in an ellipsis", () => {
    const { reason } = readError(new Error("x".repeat(5000)));
    assert.equal(reason.length, MAX_REASON_LENGTH);
    assert.ok(reason.endsWith("…"));
  });

  it("keeps a message at the bound unchanged", () => {
    assert.equal(readError(new Error("y".repeat(MAX_REASON_LENGTH))).reason, "y".repeat(MAX_REASON_LENGTH));
  });

  it("reads revert data from error.data", () => {
    const error = Object.assign(new Error("contract call reverted: custom error 0xdeadbeef"), { data: "0xdeadbeef" });
    assert.deepEqual(readError(error), { reason: "contract call reverted: custom error 0xdeadbeef", data: "0xdeadbeef" });
  });

  it("stringifies a thrown non-error value", () => {
    assert.deepEqual(readError("boom"), { reason: "boom" });
  });
});

describe("readField", () => {
  it("records the failure as a gap without the Error prefix and returns null", async () => {
    const gaps = [];
    assert.equal(await readField("stakedKSKD", gaps, async () => { throw new Error("execution reverted"); }), null);
    assert.deepEqual(gaps, [{ field: "stakedKSKD", reason: "execution reverted" }]);
  });
});

describe("safeCall", () => {
  it("returns the short reason and revert data of a failed read", async () => {
    const result = await safeCall(async () => { throw callException("0x1234"); });
    assert.equal(result.error, "On-chain read failed");
    assert.equal(result.detail, "execution reverted");
    assert.equal(result.data, "0x1234");
    assert.equal(typeof result.rpc, "string");
  });
});

describe("formatReadNumber", () => {
  it("prints N/A for null and an integer with 0 digits", () => {
    assert.equal(formatReadNumber(null, 0), "N/A");
    assert.equal(formatReadNumber(7, 0), "7");
  });
});
