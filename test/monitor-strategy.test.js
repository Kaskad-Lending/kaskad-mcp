const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { evaluateStrategy, buildReport, StrategyAction } = require("../dist/tools/monitor.js");
const { HealthFactorSentinel } = require("../dist/tools/getPosition.js");
const { AlertLevel } = require("../dist/tools/checkHealthFactor.js");
const { ReadStatus } = require("../dist/read-state.js");
const { OracleStatus, PriceSource } = require("../dist/robinhood-codec.js");

const USER = "0x1111111111111111111111111111111111111111";
const WETH = "0x22222222222222222222222222222222222222aa";
const USDC = "0x3333333333333333333333333333333333333333";
const CBBTC = "0x4444444444444444444444444444444444444444";

function market(asset, address, supplyAPY, overrides = {}) {
  return { asset, address, status: ReadStatus.Available, gaps: [], supplyAPY, borrowAPY: 5, priceUSD: 1, liquidityAvailableUSD: 1000, ...overrides };
}

function markets(overrides = {}) {
  return {
    protocol: "Kaskad Protocol", network: "test", chainId: 1, blockNumber: 1,
    status: ReadStatus.Available,
    oracle: { status: OracleStatus.Available, reason: null },
    markets: [market("WETH", WETH, 2), market("USDC", USDC, 3)],
    ...overrides,
  };
}

/** Markets with a failed oracle read for CBBTC, a reserve the user does not hold. */
const cbbtcPricePartial = () => markets({
  status: ReadStatus.Partial,
  oracle: { status: OracleStatus.Partial, reason: `CBBTC (${CBBTC}): execution reverted` },
  markets: [market("WETH", WETH, 2), market("USDC", USDC, 3), market("CBBTC", CBBTC, 1, { status: ReadStatus.Partial, priceUSD: null, liquidityAvailableUSD: null })],
});

function position(overrides = {}) {
  return {
    status: ReadStatus.Available, gaps: [], accountPriceSource: PriceSource.FreshSigned, address: USER,
    totalCollateralUSD: 3000, totalDebtUSD: 2700, availableBorrowsUSD: 0, healthFactor: 0.9166, ltv: 80, liquidationThreshold: 82.5,
    avgSupplyAPY: 2, netPositionAPY: -2.5, netPositionAPYWithEmissions: -2.5, pendingKSKDRewards: 0, kskdPriceUSD: null,
    eligibility: {
      isSupplierEligible: true, isBorrowerEligible: false, supplierEligibleSince: null, borrowerEligibleSince: null,
      supplierUptimeThresholdPct: "80.0%", borrowerUptimeThresholdPct: "80.0%", currentEpoch: 7, note: "",
    },
    positions: [
      { asset: "WETH", address: WETH, supplied: 1, borrowed: 0, suppliedUSD: 3000, borrowedUSD: 0, gaps: [] },
      { asset: "USDC", address: USDC, supplied: 0, borrowed: 2700, suppliedUSD: 0, borrowedUSD: 2700, gaps: [] },
    ],
    staking: { stKSKDVault: USER, stakedKSKD: 0, note: "" },
    ...overrides,
  };
}

/** Partial position whose only gap is the eligibility read. */
const eligibilityGap = () => position({ status: ReadStatus.Partial, gaps: [{ field: "eligibility", reason: "execution reverted" }] });

function healthFactor(value, overrides = {}) {
  return {
    address: USER, healthFactor: value, totalCollateralUSD: 3000, totalDebtUSD: 2700, availableBorrowsUSD: 0, liquidationThreshold: 82.5,
    alert: true, alertLevel: AlertLevel.Critical, message: "", threshold: 1.8,
    recommendedAction: "Repay borrowed assets immediately to avoid liquidation. Use repay(asset, -1) to clear full debt.",
    status: ReadStatus.Available, accountPriceSource: PriceSource.FreshSigned, gaps: [],
    ...overrides,
  };
}

const GOV = {};
const FAILED = { error: "fetch failed: execution reverted" };

describe("evaluateStrategy", () => {
  it("repays at HF 0.9166 when the position is partial on eligibility and markets are available", () => {
    assert.equal(evaluateStrategy(eligibilityGap(), markets(), GOV, healthFactor(0.9166)).action, StrategyAction.Repay);
  });

  it("repays at HF 1.4 when the oracle is partial for an asset outside the position", () => {
    assert.equal(evaluateStrategy(position(), cbbtcPricePartial(), GOV, healthFactor(1.4)).action, StrategyAction.Repay);
  });

  it("repays at HF 0.9166 when position, markets and governance reads failed", () => {
    const decision = evaluateStrategy(FAILED, FAILED, FAILED, healthFactor(0.9166));
    assert.equal(decision.action, StrategyAction.Repay);
    assert.equal(decision.details, healthFactor(0.9166).recommendedAction);
  });

  it("holds below target when reads are partial", () => {
    const decision = evaluateStrategy(eligibilityGap(), cbbtcPricePartial(), GOV, healthFactor(1.6));
    assert.equal(decision.action, StrategyAction.None);
    assert.match(decision.reason, /below target 1\.8/);
  });

  it("takes no action when the health factor is unknown", () => {
    const decision = evaluateStrategy(position(), markets(), GOV, { error: "Health factor unavailable: incomplete account valuation" });
    assert.equal(decision.action, StrategyAction.None);
    assert.match(decision.reason, /^Health factor unknown/);
  });

  it("suggests rebalance at HF ≥ target when every read is available", () => {
    assert.equal(evaluateStrategy(position(), markets(), GOV, healthFactor(2)).action, StrategyAction.Rebalance);
  });

  it("suggests rebalance for an infinite health factor when every read is available", () => {
    assert.equal(evaluateStrategy(position(), markets(), GOV, healthFactor(HealthFactorSentinel.Infinite)).action, StrategyAction.Rebalance);
  });

  const withheld = [
    ["position is partial", eligibilityGap(), markets(), GOV, "PARTIAL read data — rebalance withheld"],
    ["markets oracle is partial", position(), cbbtcPricePartial(), GOV, "PARTIAL read data — rebalance withheld"],
    ["position read failed", FAILED, markets(), GOV, "Data fetch error — rebalance skipped"],
    ["markets read failed", position(), FAILED, GOV, "Data fetch error — rebalance skipped"],
    ["governance read failed", position(), markets(), FAILED, "Governance params unavailable — rebalance skipped"],
  ];
  for (const [name, pos, mkts, gov, reason] of withheld) {
    it(`withholds rebalance at HF 2 when ${name}`, () => {
      assert.deepEqual(evaluateStrategy(pos, mkts, gov, healthFactor(2)), { action: StrategyAction.None, reason });
    });
  }

  it("matches positions to markets by address, ignoring case and symbol", () => {
    const renamed = position({ positions: [{ asset: "Wrapped Ether", address: "0x" + WETH.slice(2).toUpperCase(), supplied: 1, borrowed: 0, suppliedUSD: 3000, borrowedUSD: 0, gaps: [] }] });
    assert.match(evaluateStrategy(renamed, markets(), GOV, healthFactor(2)).reason, /vs current best Wrapped Ether at 2\.00%$/);
  });
});

describe("buildReport", () => {
  const decision = { action: StrategyAction.Repay, reason: "r" };

  it("prints Epoch N/A when eligibility is unavailable", () => {
    const pos = position({ eligibility: { ...position().eligibility, isSupplierEligible: null, isBorrowerEligible: null, currentEpoch: null } });
    assert.match(buildReport("t", healthFactor(0.9166), pos, markets(), decision), /Supplier N\/A \| Borrower N\/A \| Epoch N\/A/);
  });

  it("prints the epoch number when eligibility is read", () => {
    assert.match(buildReport("t", healthFactor(0.9166), position(), markets(), decision), /\| Epoch 7$/m);
  });

  it("shows the health factor with 4 decimals and its account price source", () => {
    const report = buildReport("t", healthFactor(0.9166, { accountPriceSource: PriceSource.Stored }), position(), markets(), decision);
    assert.match(report, /^HF: \*\*0\.9166\*\* 🚨 \(stored prices\) \| Collateral: \$3000\.00/m);
  });

  it("shows an infinite health factor as safe", () => {
    assert.match(buildReport("t", healthFactor(HealthFactorSentinel.Infinite), position(), markets(), decision), /^HF: \*\*∞\*\* ✅ \(fresh-signed prices\)/m);
  });

  it("shows N/A without a price source when the health factor is unknown", () => {
    assert.match(buildReport("t", FAILED, position(), markets(), decision), /^HF: \*\*N\/A\*\* ❓ \| /m);
  });

  it("labels each action", () => {
    const labels = Object.values(StrategyAction).map(action => buildReport("t", FAILED, FAILED, FAILED, { action, reason: "r" }).match(/^Action: \*\*(.+)\*\* — r$/m)[1]);
    assert.deepEqual(labels, ["—", "🔄 REBALANCE", "🚨 REPAY"]);
  });
});
