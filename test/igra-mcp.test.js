const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const stub = require("./helpers/igra-stub.js");

const SERVER_ENTRY = path.join(stub.DIST, "index.js");
const TEST_DIR = __dirname;
const RESPONSE_LIMIT_MS = 30_000;
// Long enough that the three calls after the first price service request all meet the outage.
const OUTAGE_MS = 1_500;

const pick = (object, keys) => Object.fromEntries(keys.map((key) => [key, object[key]]));

/** The Igra MCP server on stdio behind the loopback guard; `request` sends a JSON-RPC call and awaits its answer. */
function startServer(t, env) {
  const child = spawn(process.execPath, ["-e", `${stub.LOOPBACK_GUARD}require(${JSON.stringify(SERVER_ENTRY)});`], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out = { stdout: "", stderr: "" };
  const waiting = new Map();
  child.stderr.on("data", (chunk) => (out.stderr += chunk));
  child.stdout.setEncoding("utf8");
  let partial = "";
  // Only JSON lines are answers; the test asserts on any other line from out.stdout.
  child.stdout.on("data", (chunk) => {
    out.stdout += chunk;
    const lines = (partial + chunk).split("\n");
    partial = lines.pop();
    for (const line of lines.filter((entry) => entry.startsWith("{"))) {
      const message = JSON.parse(line);
      if (waiting.has(message.id)) waiting.get(message.id)(message);
    }
  });
  const exited = new Promise((resolve) => child.on("close", resolve));
  t.after(() => {
    child.kill();
    return exited;
  });
  let nextId = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method, params) => {
    nextId += 1;
    const id = nextId;
    const answered = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method} #${id}\n${out.stderr}`)), RESPONSE_LIMIT_MS);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
    send({ id, method, params });
    return answered;
  };
  return { out, send, request };
}

describe("igra mcp: network boundary", () => {
  it("refuses fetch and https connections to hosts other than loopback and names them on stderr", async () => {
    const code = `
      (async () => {
        const viaFetch = await fetch("http://192.0.2.1:8545/").then(() => "answered", (error) => (error.cause ?? error).message);
        const viaHttps = await new Promise((resolve) => {
          require("node:https").get("https://prices.invalid/", () => resolve("answered")).on("error", (error) => resolve(error.message));
        });
        report([viaFetch, viaHttps]);
      })();
    `;
    const child = await stub.runChild(code, stub.igraEnv(), 5_000);

    assert.equal(child.code, 0, child.stderr);
    assert.deepEqual(child.refused, ["192.0.2.1:8545", "prices.invalid:443"]);
    assert.deepEqual(child.report, ["loopback guard refused 192.0.2.1:8545", "loopback guard refused prices.invalid:443"]);
  });
});

describe("igra mcp: stdio entry point", () => {
  it("writes only JSON-RPC messages to stdout while the RPC drops every connection after the price service request", async (t) => {
    const signedAt = BigInt(Math.floor(Date.now() / 1000)) - 30n;
    const igra = await stub.startIgra(t, { payload: (chain) => stub.signedPayload(chain, signedAt) });
    igra.chain.outageStarts = () => igra.service.hits.count > 0;
    igra.chain.outageMs = OUTAGE_MS;
    const server = startServer(t, igra.env({ MCP_HEALTH_PORT: "0" }));

    const initialized = await server.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "igra-test-client", version: "0.0.0" },
    });
    assert.equal(initialized.result.serverInfo.name.length > 0, true);
    server.send({ method: "notifications/initialized" });
    const calls = [
      ["getPosition", { address: stub.USER }],
      ["getMarkets", {}],
      ["checkHealthFactor", { address: stub.USER, threshold: 1.5 }],
    ];
    const call = async ([name, args]) => {
      const answer = await server.request("tools/call", { name, arguments: args });
      assert.equal(answer.error, undefined, name);
      return JSON.parse(answer.result.content[0].text);
    };
    const duringOutage = [];
    for (const entry of calls) duringOutage.push(await call(entry));
    assert.equal(igra.chain.outages, 1);
    await delay(OUTAGE_MS);
    const recovered = await call(calls[0]);

    const lines = server.out.stdout.split("\n").filter((line) => line !== "");
    assert.deepEqual(lines.filter((line) => !line.startsWith("{")), []);
    assert.equal(lines.length, 2 + calls.length);
    for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, "2.0", line);
    assert.deepEqual(duringOutage.map((result) => result.error ?? result.accountPriceSource), [
      "unavailable",
      "Market enumeration failed before pricing",
      "On-chain read failed",
    ]);
    assert.deepEqual(pick(recovered, ["status", "accountPriceSource", "healthFactor"]), {
      status: "available",
      accountPriceSource: "fresh-signed",
      healthFactor: 2,
    });
    assert.equal(igra.service.hits.count, 2);
    assert.deepEqual(stub.refusedConnections(server.out.stderr), []);
  });

  it("reads checkHealthFactor threshold \"2\", \"0x2\" and \"2e0\" as 2, absent and null as 1.5, and refuses \"abc\", \"\" and \" \" with the threshold error", async (t) => {
    const signedAt = BigInt(Math.floor(Date.now() / 1000)) - 30n;
    const igra = await stub.startIgra(t, { payload: (chain) => stub.signedPayload(chain, signedAt) });
    const server = startServer(t, igra.env({ MCP_HEALTH_PORT: "0" }));
    const check = async (threshold) => {
      const answer = await server.request("tools/call", { name: "checkHealthFactor", arguments: { address: stub.USER, threshold } });
      assert.equal(answer.error, undefined);
      return JSON.parse(answer.result.content[0].text);
    };
    const fromNumber = await check(2);
    const fromStrings = [await check("2"), await check("0x2"), await check("2e0")];
    const defaults = [await check(undefined), await check(null)];
    const refused = [await check("abc"), await check(""), await check(" ")];

    assert.deepEqual(pick(fromNumber, ["accountPriceSource", "healthFactor", "threshold", "alert"]), {
      accountPriceSource: "fresh-signed", healthFactor: 2, threshold: 2, alert: false,
    });
    assert.deepEqual(fromStrings, [fromNumber, fromNumber, fromNumber]);
    assert.deepEqual(defaults.map((result) => pick(result, ["healthFactor", "threshold"])), [
      { healthFactor: 2, threshold: 1.5 },
      { healthFactor: 2, threshold: 1.5 },
    ]);
    assert.deepEqual(refused, ["abc", "", " "].map((got) => ({ error: "Threshold must be between 1.0 and 10.0", details: `Got: ${got}` })));
  });

  it("refuses an invalid address before an invalid threshold", async (t) => {
    const server = startServer(t, stub.igraEnv({ MCP_HEALTH_PORT: "0" }));
    const answer = await server.request("tools/call", { name: "checkHealthFactor", arguments: { address: "0x1234", threshold: "abc" } });

    assert.equal(answer.error, undefined);
    assert.deepEqual(JSON.parse(answer.result.content[0].text), { error: "Invalid Ethereum address", details: "0x1234" });
  });

  it("names the configured network, and not the other one, in the getMarkets, getPosition and checkHealthFactor descriptions", async (t) => {
    const readTools = ["getMarkets", "getPosition", "checkHealthFactor"];
    const networks = [["mainnet", "Igra Mainnet", "Igra Galleon Testnet"], [undefined, "Igra Galleon Testnet", "Igra Mainnet"]];
    const named = [];
    for (const [network, label, other] of networks) {
      const server = startServer(t, stub.igraEnv({ KASKAD_NETWORK: network, MCP_HEALTH_PORT: "0" }));
      const { result } = await server.request("tools/list", {});
      for (const tool of result.tools.filter((entry) => readTools.includes(entry.name))) {
        named.push([tool.name, tool.description.includes(label), tool.description.includes(other)]);
      }
    }
    assert.deepEqual(named, networks.flatMap(() => readTools.map((name) => [name, true, false])));
  });
});

describe("igra mcp: test discovery", () => {
  it("runs every test file under npm test through the test/*.test.js glob with a per-test time limit", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(TEST_DIR, "..", "package.json"), "utf8"));
    assert.match(manifest.scripts.test, /node --test --test-timeout=[1-9][0-9]* test\/\*\.test\.js$/);

    const testFiles = fs
      .readdirSync(TEST_DIR, { recursive: true })
      .filter((name) => name.endsWith(".test.js"));
    assert.deepEqual(
      testFiles.filter((name) => name.includes(path.sep)),
      []
    );
    for (const name of ["igra-tools.test.js", "igra-mcp.test.js"]) assert.ok(testFiles.includes(name), name);
  });
});
