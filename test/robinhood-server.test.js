const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
const { createRobinhoodServer } = require("../dist/robinhood-readonly.js");
const { createRobinhoodReader } = require("../dist/robinhood-read.js");
const { RobinhoodTool } = require("../dist/robinhood-config.js");
const { RobinhoodErrorCode, RobinhoodReadError } = require("../dist/robinhood-codec.js");
const stub = require("./helpers/robinhood-stub.js");

const SERVER_ENTRY = path.join(__dirname, "..", "dist", "robinhood-readonly.js");
const CLIENT_INFO = { name: "robinhood-test-client", version: "0.0.0" };

const fakeReader = (overrides = {}) => ({
  getProtocolInfo: () => ({ protocol: "Kaskad Protocol", readOnly: true }),
  getMarkets: async () => ({ markets: [] }),
  getPosition: async (address) => ({ address }),
  getProtocolModes: async () => ({ assets: [] }),
  ...overrides,
});

/** MCP client linked in memory to a server built on `reader`. */
async function connect(t, reader) {
  const server = createRobinhoodServer(reader);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(() => Promise.all([client.close(), server.close()]));
  return client;
}

const textOf = (result) => result.content[0].text;
const failureOf = (result) => JSON.parse(textOf(result));

describe("robinhood server: tool surface", () => {
  it("lists exactly the read tools with object input schemas", async (t) => {
    const client = await connect(t, fakeReader());
    const { tools } = await client.listTools();

    assert.deepEqual(
      tools.map((tool) => tool.name),
      Object.values(RobinhoodTool)
    );
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", tool.name);
      assert.ok(tool.description.length > 0, tool.name);
    }
    const position = tools.find((tool) => tool.name === RobinhoodTool.GetPosition);
    assert.deepEqual(position.inputSchema.required, ["address"]);
  });

  it("returns a reader result as indented JSON text", async (t) => {
    const client = await connect(t, fakeReader());
    for (const name of [RobinhoodTool.GetProtocolInfo, RobinhoodTool.GetMarkets, RobinhoodTool.GetProtocolModes]) {
      const result = await client.callTool({ name, arguments: {} });
      assert.notEqual(result.isError, true, name);
      assert.equal(result.content.length, 1, name);
    }
    const markets = await client.callTool({ name: RobinhoodTool.GetMarkets, arguments: {} });
    assert.equal(textOf(markets), JSON.stringify({ markets: [] }, null, 2));
  });

  it("passes the address argument to the reader", async (t) => {
    const client = await connect(t, fakeReader());
    const result = await client.callTool({ name: RobinhoodTool.GetPosition, arguments: { address: stub.USER } });
    assert.deepEqual(JSON.parse(textOf(result)), { address: stub.USER });
  });
});

describe("robinhood server: errors", () => {
  it("answers an unknown tool with isError and a code", async (t) => {
    const client = await connect(t, fakeReader());
    for (const name of ["supplyAsset", "borrowAsset", "toString", "constructor"]) {
      const result = await client.callTool({ name, arguments: {} });
      assert.equal(result.isError, true, name);
      assert.deepEqual(failureOf(result), { error: `Unknown tool: ${name}`, code: RobinhoodErrorCode.UnknownTool });
    }
  });

  it("requires a string address without calling the reader", async (t) => {
    let calls = 0;
    const reader = fakeReader({
      getPosition: async () => {
        calls += 1;
        return {};
      },
    });
    const client = await connect(t, reader);
    for (const args of [{}, { address: 5 }, { address: null }, { address: [stub.USER] }]) {
      const result = await client.callTool({ name: RobinhoodTool.GetPosition, arguments: args });
      assert.equal(result.isError, true);
      assert.deepEqual(failureOf(result), {
        error: "Missing required parameter: address",
        code: RobinhoodErrorCode.InvalidAddress,
      });
    }
    assert.equal(calls, 0);
  });

  it("returns a reader failure as isError and logs its cause to stderr only", async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    const cause = new Error("upstream said: internal detail");
    const failure = new RobinhoodReadError(RobinhoodErrorCode.RpcUnavailable, "Robinhood RPC request failed", { cause });
    const client = await connect(
      t,
      fakeReader({
        getMarkets: async () => {
          throw failure;
        },
      })
    );
    const result = await client.callTool({ name: RobinhoodTool.GetMarkets, arguments: {} });

    assert.equal(result.isError, true);
    assert.deepEqual(failureOf(result), { error: "Robinhood RPC request failed", code: "rpc_unavailable" });
    assert.ok(!textOf(result).includes("internal detail"));
    assert.equal(logged.mock.callCount(), 1);
    assert.deepEqual(logged.mock.calls[0].arguments, ["[robinhood-readonly] rpc_unavailable:", cause]);
  });

  it("hides the text of an unexpected exception", async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    const client = await connect(
      t,
      fakeReader({
        getProtocolModes: async () => {
          throw new Error("unexpected internal detail");
        },
      })
    );
    const result = await client.callTool({ name: RobinhoodTool.GetProtocolModes, arguments: {} });

    assert.equal(result.isError, true);
    assert.deepEqual(failureOf(result), { error: "Robinhood read failed", code: "internal_error" });
    assert.equal(logged.mock.callCount(), 1);
  });

  it("does not log a failure that has no cause", async (t) => {
    const logged = t.mock.method(console, "error", () => {});
    const client = await connect(t, createRobinhoodReader({ rpcUrl: "http://127.0.0.1:9", nuntiusUrl: "http://127.0.0.1:9" }));
    const result = await client.callTool({ name: RobinhoodTool.GetPosition, arguments: { address: "not-an-address" } });

    assert.deepEqual(failureOf(result), { error: "Invalid EVM address", code: "invalid_address" });
    assert.equal(logged.mock.callCount(), 0);
  });
});

describe("robinhood server: reader on a simulated chain", () => {
  async function connectToChain(t, arrange) {
    const chain = stub.createChain();
    if (arrange) arrange(chain);
    const rpc = await stub.startRpc(chain);
    const service = await stub.startPriceService(stub.jsonReply({ prices: [] }));
    t.after(() => Promise.all([rpc.close(), service.close()]));
    return connect(t, createRobinhoodReader({ rpcUrl: rpc.url, nuntiusUrl: service.url }));
  }

  it("serves getMarkets end to end", async (t) => {
    const client = await connectToChain(t);
    const result = await client.callTool({ name: RobinhoodTool.GetMarkets, arguments: {} });
    const body = JSON.parse(textOf(result));

    assert.notEqual(result.isError, true);
    assert.equal(body.chainId, 4663);
    assert.deepEqual(
      body.markets.map((market) => market.asset),
      ["USDG", "PONS", "wtSPYM"]
    );
  });

  it("answers an RPC outage with isError and no upstream text", async (t) => {
    t.mock.method(console, "error", () => {});
    const client = await connectToChain(t, (chain) => {
      chain.httpStatus = 503;
    });
    for (const [name, args] of [
      [RobinhoodTool.GetMarkets, {}],
      [RobinhoodTool.GetPosition, { address: stub.USER }],
      [RobinhoodTool.GetProtocolModes, {}],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, name);
      assert.deepEqual(failureOf(result), { error: "Robinhood RPC request failed", code: "rpc_unavailable" }, name);
    }
  });
});

describe("robinhood server: stdio entry point", () => {
  it("starts without configuration and speaks MCP on stdout", async (t) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER_ENTRY], stderr: "pipe" });
    const client = new Client(CLIENT_INFO, { capabilities: {} });
    await client.connect(transport);
    t.after(() => client.close());

    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      Object.values(RobinhoodTool)
    );
    assert.deepEqual(client.getServerVersion(), { name: "kaskad-robinhood-readonly-mcp", version: "0.1.0" });

    const info = JSON.parse(textOf(await client.callTool({ name: RobinhoodTool.GetProtocolInfo, arguments: {} })));
    assert.deepEqual([info.readOnly, info.writeToolsExposed, info.chainId], [true, false, 4663]);

    const rejected = await client.callTool({ name: RobinhoodTool.GetPosition, arguments: { address: "0x123" } });
    assert.equal(rejected.isError, true);
    assert.deepEqual(failureOf(rejected), { error: "Invalid EVM address", code: "invalid_address" });
  });
});
