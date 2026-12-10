const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { aggregatePositionYield } = require("../dist/tools/getPosition.js");

const WETH = "0x22222222222222222222222222222222222222aa";
const USDC = "0x3333333333333333333333333333333333333333";
const UNLISTED = "0x5555555555555555555555555555555555555555";

const entry = (asset, address, suppliedUSD, borrowedUSD) => ({ asset, address, supplied: 1, borrowed: 0, suppliedUSD, borrowedUSD, gaps: [] });
const rates = (address, supplyAPY, borrowAPY) => ({ address, supplyAPY, borrowAPY });

describe("aggregatePositionYield", () => {
  it("skips a reserve without market data, names it in a positionAPY gap and keeps the other positions", () => {
    const result = aggregatePositionYield(
      [entry("WETH", WETH, 3000, 0), entry("UNLISTED", UNLISTED, 1000, 0)],
      [rates(WETH, 3, 5)],
      3000,
    );
    assert.deepEqual(result, {
      avgSupplyAPY: 3,
      netPositionAPY: 3,
      gaps: [{ field: "positionAPY", reason: `UNLISTED (${UNLISTED}): no market data` }],
    });
  });

  it("nets borrow cost against supply yield over total collateral", () => {
    const result = aggregatePositionYield([entry("WETH", WETH, 3000, 0), entry("USDC", USDC, 0, 1000)], [rates(WETH, 3, 5), rates(USDC, 4, 6)], 3000);
    assert.deepEqual(result, { avgSupplyAPY: 3, netPositionAPY: 1, gaps: [] });
  });

  it("matches markets by address ignoring case, not by asset name", () => {
    const result = aggregatePositionYield([entry(WETH, WETH.toUpperCase().replace("0X", "0x"), 3000, 0)], [rates(WETH, 3, 5)], 3000);
    assert.deepEqual(result, { avgSupplyAPY: 3, netPositionAPY: 3, gaps: [] });
  });

  it("skips a position whose market APY is unknown and names it", () => {
    const result = aggregatePositionYield([entry("WETH", WETH, 3000, 0), entry("USDC", USDC, 1000, 0)], [rates(WETH, 3, 5), rates(USDC, null, null)], 4000);
    assert.deepEqual(result.gaps, [{ field: "positionAPY", reason: `USDC (${USDC}): market APY unavailable` }]);
    assert.equal(result.avgSupplyAPY, 3);
  });

  it("returns null APYs and names the position when the only position has no USD value", () => {
    const result = aggregatePositionYield([entry("WETH", WETH, null, 0)], [rates(WETH, 3, 5)], 3000);
    assert.deepEqual(result, { avgSupplyAPY: null, netPositionAPY: null, gaps: [{ field: "positionAPY", reason: `WETH (${WETH}): USD value unavailable` }] });
  });

  it("returns null APYs and names every position when none of them is valued", () => {
    const result = aggregatePositionYield(
      [entry("UNLISTED", UNLISTED, 1000, 0), entry("USDC", USDC, 1000, 0), entry("WETH", WETH, null, 0)],
      [rates(WETH, 3, 5), rates(USDC, null, null)],
      3000,
    );
    assert.deepEqual(result, {
      avgSupplyAPY: null,
      netPositionAPY: null,
      gaps: [
        { field: "positionAPY", reason: `UNLISTED (${UNLISTED}): no market data` },
        { field: "positionAPY", reason: `USDC (${USDC}): market APY unavailable` },
        { field: "positionAPY", reason: `WETH (${WETH}): USD value unavailable` },
      ],
    });
  });

  it("returns zero APYs for no positions and no collateral", () => {
    assert.deepEqual(aggregatePositionYield([], [], 0), { avgSupplyAPY: 0, netPositionAPY: 0, gaps: [] });
  });
});
