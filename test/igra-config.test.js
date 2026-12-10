const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const stub = require("./helpers/igra-stub.js");

const ASSETS = [stub.fakeAddress("d1"), stub.fakeAddress("d2")];

/** Child code that reports `freshIgraUpdates(ASSETS, options)` as { errors, prices, blockNumber }. */
function readInChild(options = {}) {
  return `
    const { freshIgraUpdates } = require(require("node:path").join(DIST, "igra-prices.js"));
    freshIgraUpdates(${JSON.stringify(ASSETS)}, ${JSON.stringify(options)}).then((result) =>
      report({ errors: Object.fromEntries(result.errors), prices: result.prices.size, blockNumber: result.blockNumber })
    );
  `;
}

const LOAD_CONFIG = `
  try {
    const config = require(require("node:path").join(DIST, "config.js"));
    report({ loaded: true, chainId: config.CHAIN_ID, signedPricesUrl: config.IGRA_ENDPOINTS.signedPricesUrl });
  } catch (error) {
    report({ loaded: false, message: error.message });
  }
`;

/** Parent-side RPC and price service stand-ins that record whether the child contacted them. */
async function startEndpoints(t) {
  const chain = stub.createChain();
  const rpc = await stub.startRpc(chain);
  const service = await stub.startCountingPriceService(stub.jsonReply(stub.signedPayload(chain)));
  t.after(() => Promise.all([rpc.close(), service.close()]));
  return { chain, rpc, service, env: { KASKAD_RPC_URL: rpc.url, KASKAD_SIGNED_PRICES_URL: service.url } };
}

const everyAsset = (message) => Object.fromEntries(ASSETS.map((asset) => [asset.toLowerCase(), message]));

describe("igra config: KASKAD_CHAIN_ID", () => {
  for (const raw of ["abc", "0", "-1", "1.5", "0x9", "", "9007199254740993"]) {
    it(`refuses to load with KASKAD_CHAIN_ID=${JSON.stringify(raw)}, naming the variable and value`, async () => {
      const child = await stub.runChild(LOAD_CONFIG, stub.igraEnv({ KASKAD_CHAIN_ID: raw }));
      assert.deepEqual(child.report, {
        loaded: false,
        message: `KASKAD_CHAIN_ID must be a positive integer chain id, got ${JSON.stringify(raw)}`,
      });
    });
  }

  it("loads a positive integer chain id as a number", async () => {
    const child = await stub.runChild(LOAD_CONFIG, stub.igraEnv({ KASKAD_CHAIN_ID: "38833" }));
    assert.deepEqual(child.report, { loaded: true, chainId: 38833, signedPricesUrl: stub.UNREACHABLE_URL });
  });

  it("disables signed prices for every asset on mainnet with another chain id, without a request", async (t) => {
    const { chain, service, env } = await startEndpoints(t);
    const child = await stub.runChild(readInChild(), stub.igraEnv({ ...env, KASKAD_CHAIN_ID: "1" }));
    assert.deepEqual(child.report, { errors: everyAsset("signed prices disabled: chain id 1"), prices: 0, blockNumber: null });
    assert.equal(chain.requests.length, 0);
    assert.equal(service.hits.count, 0);
  });

  it("reads nothing and reports nothing on testnet", async (t) => {
    const { chain, service, env } = await startEndpoints(t);
    const child = await stub.runChild(readInChild(), stub.igraEnv({ ...env, KASKAD_NETWORK: undefined }));
    assert.deepEqual(child.report, { errors: {}, prices: 0, blockNumber: null });
    assert.equal(chain.requests.length, 0);
    assert.equal(service.hits.count, 0);
  });
});

describe("igra config: wrapper and price service", () => {
  for (const wrapper of ["", "0x1234", "not an address"]) {
    it(`fails every asset before any request when the wrapper is ${JSON.stringify(wrapper)}`, async (t) => {
      const { chain, service, env } = await startEndpoints(t);
      const child = await stub.runChild(
        readInChild(),
        stub.igraEnv({ ...env, KASKAD_CONTRACT_UI_DATA_PROVIDER_WRAPPER: wrapper })
      );
      assert.deepEqual(child.report, { errors: everyAsset("Igra wrapper address not configured"), prices: 0, blockNumber: null });
      assert.equal(chain.requests.length, 0);
      assert.equal(service.hits.count, 0);
    });
  }

  for (const url of ["ftp://prices.invalid/prices", "not a url"]) {
    it(`refuses to load with KASKAD_SIGNED_PRICES_URL=${JSON.stringify(url)}`, async () => {
      const child = await stub.runChild(LOAD_CONFIG, stub.igraEnv({ KASKAD_SIGNED_PRICES_URL: url }));
      assert.deepEqual(child.report, {
        loaded: false,
        message: `KASKAD_SIGNED_PRICES_URL must be an http(s) URL, got ${JSON.stringify(url)}`,
      });
    });
  }

  it("defaults to chain 38833, the live wrapper, the Nuntius price service and the documented limits", async () => {
    const code = `
      const config = require(require("node:path").join(DIST, "config.js"));
      report({
        mainnet: config.IGRA_MAINNET_CHAIN_ID,
        chainId: config.CHAIN_ID,
        wrapper: config.CONTRACTS.uiDataProviderWrapper,
        endpoints: config.IGRA_ENDPOINTS,
        timeouts: config.IGRA_TIMEOUTS,
        maxAge: config.SIGNED_PRICE_MAX_AGE_SECONDS,
        maxFuture: config.SIGNED_PRICE_MAX_FUTURE_SECONDS,
      });
    `;
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("KASKAD_")));
    const child = await stub.runChild(code, { ...env, KASKAD_NETWORK: "mainnet" });
    assert.deepEqual(child.report, {
      mainnet: 38833,
      chainId: 38833,
      wrapper: "0x072f25f17f8b31a77e7B0e0E4ec10a3E1d75cd1e",
      endpoints: { rpcUrl: "https://rpc.igralabs.com:8545", signedPricesUrl: "https://nuntius.kaskad.live/prices" },
      timeouts: { rpcMs: 10_000, priceServiceMs: 8_000, callMs: 20_000 },
      maxAge: "3600",
      maxFuture: "300",
    });
  });
});

describe("igra config: mainnet-only variables on testnet", () => {
  const malformed = [
    ["KASKAD_CHAIN_ID", "abc"],
    ["KASKAD_CHAIN_ID", ""],
    ["KASKAD_SIGNED_PRICES_URL", "not a url"],
    ["KASKAD_SIGNED_PRICES_URL", "ftp://prices.invalid/prices"],
  ];
  for (const [name, raw] of malformed) {
    it(`loads testnet with ${name}=${JSON.stringify(raw)} and uses the built-in value`, async () => {
      const child = await stub.runChild(LOAD_CONFIG, stub.igraEnv({ KASKAD_NETWORK: undefined, [name]: raw }));
      assert.deepEqual(child.report, { loaded: true, chainId: 38836, signedPricesUrl: "https://nuntius.kaskad.live/prices" });
    });
  }
});

describe("igra config: process lifetime", () => {
  it("prints nothing on stdout while the RPC drops every connection and refuses new ones for 1.5 s", async (t) => {
    const { chain, rpc, service } = await startEndpoints(t);
    chain.outageMs = 1_500;
    const options = {
      endpoints: { rpcUrl: rpc.url, signedPricesUrl: service.url },
      timeouts: { rpcMs: 3_000, priceServiceMs: 3_000, callMs: 6_000 },
    };
    const child = await stub.runChild(readInChild(options), stub.igraEnv());
    assert.equal(chain.outages, 1);
    assert.equal(child.stdout, "");
    assert.equal(child.code, 0);
    assert.deepEqual(child.report, { errors: everyAsset("RPC unreachable"), prices: 0, blockNumber: chain.blockNumber });
  });

  const silences = [
    ["the RPC never answers an eth_call", (chain) => (chain.silentCalls = true), stub.signedPayload],
    ["the price service never answers", () => {}, null],
  ];
  for (const [name, arrange, payload] of silences) {
    it(`exits on its own right after the call deadline when ${name}`, async (t) => {
      const chain = stub.createChain();
      arrange(chain);
      const rpc = await stub.startRpc(chain);
      const service = await stub.startCountingPriceService(payload ? stub.jsonReply(payload(chain)) : () => {});
      t.after(() => Promise.all([rpc.close(), service.close()]));
      const timeouts = { rpcMs: 8_000, priceServiceMs: 8_000, callMs: 500 };
      const options = { endpoints: { rpcUrl: rpc.url, signedPricesUrl: service.url }, timeouts };
      const child = await stub.runChild(readInChild(options), stub.igraEnv());
      assert.equal(child.code, 0);
      assert.deepEqual(child.report.errors, everyAsset("signed price read timeout"));
      assert.ok(child.elapsedMs < timeouts.rpcMs / 2, `child ran ${child.elapsedMs} ms`);
      assert.equal(await rpc.lingeringConnections(), 0);
    });
  }
});
