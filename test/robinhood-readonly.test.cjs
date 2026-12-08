const test = require("node:test");
const assert = require("node:assert/strict");
const cfg = require("../dist/robinhood-config.js");
const read = require("../dist/robinhood-read.js");
test("Robinhood read-only configuration is pinned to chain 4663 and the documented market set", () => { assert.equal(cfg.ROBINHOOD_CHAIN_ID, 4663n); assert.deepEqual(Object.keys(cfg.ROBINHOOD_TOKENS).sort(), ["NVDA", "PONS", "TIBBIR", "TSLA", "USDG", "WETH", "wtHOOD", "wtWMT"]); assert.deepEqual([...cfg.ROBINHOOD_READ_ONLY_TOOLS].sort(), ["getMarkets", "getPosition", "getProtocolInfo", "getProtocolModes"]); });
test("Robinhood metadata reports the verified borrow and collateral modes", () => { const assets = Object.fromEntries(read.getRobinhoodProtocolInfo().supportedAssets.map((asset) => [asset.symbol, asset])); assert.equal(assets.wtHOOD.borrowing, true); assert.equal(assets.wtWMT.borrowing, true); assert.equal(assets.TIBBIR.collateralOnly, true); });
test("Robinhood read-only server has no signer or transaction imports", () => { const source = require("fs").readFileSync(require("path").join(__dirname, "../dist/robinhood-readonly.js"), "utf8"); assert.doesNotMatch(source, /executeTransaction|MCP_WALLET_KEY|claimRewards|stakeKSKD|supplyAsset/); });
