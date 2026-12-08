const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const {
  ROBINHOOD_CONTRACTS,
  ROBINHOOD_ENDPOINTS,
  ROBINHOOD_EXPLORER_URL,
  ReadOnlyJsonRpcProvider,
  ReadRpcMethod,
  RobinhoodTool,
} = require("../dist/robinhood-config.js");
const { RobinhoodErrorCode } = require("../dist/robinhood-codec.js");
const stub = require("./helpers/robinhood-stub.js");

const ROOT = path.join(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const DOCUMENTS = ["README.md", "AGENTS.md"];
const ROBINHOOD_MODULES = ["robinhood-codec.js", "robinhood-config.js", "robinhood-read.js", "robinhood-readonly.js"];

// Constructs that would let the server hold a key, read the environment or submit a transaction.
const FORBIDDEN = [
  /\bWallet\b/,
  /\bSigningKey\b/,
  /\bgetSigner\b/,
  /\bfromPhrase\b/,
  /privateKey/i,
  /process\.env/,
  /sendTransaction/,
  /broadcastTransaction/,
  /eth_send/,
  /eth_sign/,
  /personal_/,
  /require\("(?:node:)?(?:fs|child_process|os)"\)/,
];

describe("robinhood boundary: module graph", () => {
  it("the entry point loads only the robinhood modules of this package", () => {
    const script = `
      require(${JSON.stringify(path.join(DIST, "robinhood-readonly.js"))});
      const own = Object.keys(require.cache).filter((file) => file.startsWith(${JSON.stringify(DIST + path.sep)}));
      process.stdout.write(JSON.stringify(own));
    `;
    const loaded = JSON.parse(execFileSync(process.execPath, ["-e", script], { encoding: "utf8" }));
    assert.deepEqual(
      loaded.map((file) => path.relative(DIST, file)).sort(),
      ROBINHOOD_MODULES
    );
  });

  it("the compiled modules contain no signing, environment or submission construct", () => {
    for (const name of ROBINHOOD_MODULES) {
      const source = fs.readFileSync(path.join(DIST, name), "utf8");
      for (const pattern of FORBIDDEN) assert.doesNotMatch(source, pattern, `${name} matches ${pattern}`);
    }
  });

  it("the tool and RPC method sets are the documented read-only ones", () => {
    assert.deepEqual(Object.values(RobinhoodTool), ["getProtocolInfo", "getMarkets", "getPosition", "getProtocolModes"]);
    assert.deepEqual(Object.values(ReadRpcMethod), ["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_call"]);
  });
});

describe("robinhood boundary: deployment constants", () => {
  it("the contract addresses are the Robinhood Chain deployment", () => {
    assert.deepEqual(ROBINHOOD_CONTRACTS, {
      poolProxy: "0x91D1D9294a5e735746FA3e68BF88286cA6c485d5",
      poolAddressesProvider: "0x3e9a28d988eE889B47bF257F0e103960721475d0",
      uiPoolDataProvider: "0x246d0527B89DA0126876De377666902647600EA9",
      uiDataProviderWrapper: "0xD0aeCb6d38a09C33d02396ed2D3b0F7eDcF8F669",
      priceOracle: "0x1fB1Bb18297467181a0698D2BA332B95cD13FB30",
      kaskadPriceOracle: "0xB4922b744cc395E05Cc962d55FA63FBab0599ec2",
    });
  });

  it("the default endpoints are the public RPC and the Kaskad price service", () => {
    assert.deepEqual(ROBINHOOD_ENDPOINTS, {
      rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
      nuntiusUrl: "https://nuntius.kaskad.live/prices",
    });
    assert.equal(ROBINHOOD_EXPLORER_URL, "https://robinhoodchain.blockscout.com");
  });

  it("the documents list every configured address and endpoint", () => {
    const published = [...Object.values(ROBINHOOD_CONTRACTS), ...Object.values(ROBINHOOD_ENDPOINTS), ROBINHOOD_EXPLORER_URL];
    for (const name of DOCUMENTS) {
      const text = fs.readFileSync(path.join(ROOT, name), "utf8");
      for (const value of published) assert.ok(text.includes(value), `${name} lacks ${value}`);
    }
  });
});

describe("robinhood boundary: read-only provider", () => {
  async function provide(t, timeoutMs) {
    const chain = stub.createChain();
    const rpc = await stub.startRpc(chain);
    const provider = new ReadOnlyJsonRpcProvider(rpc.url, timeoutMs);
    t.after(async () => {
      provider.destroy();
      await rpc.close();
    });
    return { chain, provider, rpc };
  }

  const blockedMethods = [
    "eth_sendRawTransaction",
    "eth_sendTransaction",
    "eth_sign",
    "eth_accounts",
    "eth_getLogs",
    "eth_getBalance",
    "personal_sign",
    "debug_traceCall",
  ];
  for (const method of blockedMethods) {
    it(`refuses ${method} without contacting the RPC`, async (t) => {
      const { chain, provider } = await provide(t);
      await assert.rejects(provider.send(method, []), {
        name: "RobinhoodReadError",
        code: RobinhoodErrorCode.MethodNotAllowed,
        message: `RPC method ${method} is not allowed by the read-only provider`,
      });
      assert.equal(chain.requests.length, 0);
    });
  }

  it("refuses a whole batch that contains a blocked method", async (t) => {
    const { chain, provider } = await provide(t);
    const settled = await Promise.allSettled([
      provider.send(ReadRpcMethod.ChainId, []),
      provider.send("eth_sendRawTransaction", ["0x00"]),
    ]);
    assert.deepEqual(
      settled.map((outcome) => outcome.status),
      ["rejected", "rejected"]
    );
    assert.equal(chain.requests.length, 0);
  });

  it("passes the read methods through", async (t) => {
    const { chain, provider } = await provide(t);
    assert.equal(await provider.send(ReadRpcMethod.ChainId, []), "0x1237");
    assert.equal(await provider.getBlockNumber(), chain.blockNumber);
    assert.deepEqual(
      chain.requests.map((request) => request.method).sort(),
      [ReadRpcMethod.BlockNumber, ReadRpcMethod.ChainId]
    );
  });

  it("does not probe the network on its own", async (t) => {
    const { chain, provider } = await provide(t);
    assert.equal((await provider.getNetwork()).chainId, 4663n);
    assert.equal(chain.requests.length, 0);
  });

  it("destroy closes the kept-alive connection of an answered request", async (t) => {
    const { provider, rpc } = await provide(t);
    await provider.send(ReadRpcMethod.ChainId, []);
    provider.destroy();
    assert.equal(await rpc.lingeringConnections(), 0);
  });

  it("destroy closes the connection of a request that never answered", async (t) => {
    const { chain, provider, rpc } = await provide(t, 100);
    chain.silent = true;
    await assert.rejects(provider.send(ReadRpcMethod.ChainId, []), { code: "TIMEOUT" });
    provider.destroy();
    assert.equal(await rpc.lingeringConnections(), 0);
  });

  it("a throttled request is not retried after destroy", async (t) => {
    const { chain, provider, rpc } = await provide(t);
    chain.httpStatus = 429;
    chain.httpHeaders = { "retry-after": "1000" };
    const pending = provider.send(ReadRpcMethod.ChainId, []);
    for (let waitedMs = 0; chain.httpRequests === 0 && waitedMs < 2_000; waitedMs += 5) await delay(5);
    // The stand-in counts a request before it answers: let the 429 arrive so that destroy lands in the retry pause.
    await delay(100);
    provider.destroy();
    await assert.rejects(pending, { code: "UNSUPPORTED_OPERATION" });
    assert.equal(chain.httpRequests, 1);
    assert.equal(await rpc.lingeringConnections(), 0);
  });
});
