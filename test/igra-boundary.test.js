const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const stub = require("./helpers/igra-stub.js");
const { ReadRpcMethod } = require("../dist/robinhood-config.js");
const { RobinhoodErrorCode } = require("../dist/robinhood-codec.js");
const { IgraPriceError, createIgraProvider, igraErrorText } = require("../dist/igra-provider.js");

const DIST = path.join(__dirname, "..", "dist");
const IGRA_MODULES = ["igra-consumer.js", "igra-prices.js", "igra-provider.js"];

// Constructs that would let the price path hold a key, submit a transaction or reach the retired price host.
const FORBIDDEN = [
  /\bWallet\b/,
  /\bSigningKey\b/,
  /\bgetSigner\b/,
  /privateKey/i,
  /MCP_WALLET_KEY/,
  /executeTransaction/,
  /sendTransaction/,
  /broadcastTransaction/,
  /eth_send/,
  /eth_sign/,
  /oracle\.kaskad\.live/,
];

describe("igra boundary: compiled modules", () => {
  it("contain no signing, submission or retired-host construct", () => {
    for (const name of IGRA_MODULES) {
      const source = fs.readFileSync(path.join(DIST, name), "utf8");
      for (const pattern of FORBIDDEN) assert.doesNotMatch(source, pattern, `${name} matches ${pattern}`);
    }
  });
});

describe("igra boundary: provider", () => {
  async function provide(t) {
    const chain = stub.createChain();
    const rpc = await stub.startRpc(chain);
    const provider = createIgraProvider(rpc.url, 1_000);
    t.after(async () => {
      provider.destroy();
      await rpc.close();
    });
    return { chain, provider };
  }

  for (const method of ["eth_sendRawTransaction", "eth_sendTransaction", "eth_sign", "eth_getLogs"]) {
    it(`refuses ${method} without contacting the RPC`, async (t) => {
      const { chain, provider } = await provide(t);
      await assert.rejects(provider.send(method, []), { code: RobinhoodErrorCode.MethodNotAllowed });
      assert.equal(chain.requests.length, 0);
    });
  }

  it("reports the configured chain id without probing the network", async (t) => {
    const { chain, provider } = await provide(t);
    assert.equal((await provider.getNetwork()).chainId, 38833n);
    assert.equal(chain.requests.length, 0);
  });

  it("times out a request the RPC never answers", async (t) => {
    const { chain, provider } = await provide(t);
    chain.silent = true;
    const error = await provider.send(ReadRpcMethod.ChainId, []).then(() => null, (reason) => reason);
    assert.equal(igraErrorText(error), "RPC request timeout");
  });
});

describe("igra boundary: error text", () => {
  it("caps a message at 160 characters", () => {
    assert.equal(new IgraPriceError("x".repeat(5_000)).message.length, 160);
  });

  it("names a revert without its calldata or the node's message", () => {
    const calldata = `0x1828041c${"ab".repeat(400)}`;
    const error = Object.assign(new Error(`execution reverted (data=${stub.UNKNOWN_ERROR}) transaction=${calldata}`), {
      code: "CALL_EXCEPTION",
      data: stub.UNKNOWN_ERROR,
    });
    assert.equal(igraErrorText(error), `contract call reverted: custom error ${stub.UNKNOWN_ERROR}`);
  });

  it("reports a socket failure as unreachable and anything unknown by category", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNREFUSED" });
    assert.equal(igraErrorText(refused), "RPC unreachable");
    assert.equal(igraErrorText(new Error("x".repeat(4_000))), "signed price read failed");
  });
});
