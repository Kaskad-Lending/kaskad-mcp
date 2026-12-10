const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { summarizeAccount, HealthFactorSentinel } = require("../dist/tools/getPosition.js");
const { classifyHealthFactor, AlertLevel } = require("../dist/tools/checkHealthFactor.js");
const { ReadStatus, MAX_REASON_LENGTH } = require("../dist/read-state.js");
const { PriceSource } = require("../dist/robinhood-codec.js");

const USER = "0x1111111111111111111111111111111111111111";
const WETH = "0x2222222222222222222222222222222222222222";
const WAD = 10n ** 18n;
const UINT256_MAX = 2n ** 256n - 1n;

function accountData([totalCollateralBase, totalDebtBase, availableBorrowsBase, currentLiquidationThreshold, ltv, healthFactor]) {
  return { totalCollateralBase, totalDebtBase, availableBorrowsBase, currentLiquidationThreshold, ltv, healthFactor };
}

function position(values, overrides = {}) {
  return {
    status: ReadStatus.Available,
    gaps: [],
    accountPriceSource: PriceSource.FreshSigned,
    address: USER,
    ...summarizeAccount(values === null ? null : accountData(values)),
    avgSupplyAPY: 0,
    netPositionAPY: 0,
    netPositionAPYWithEmissions: 0,
    pendingKSKDRewards: 0,
    kskdPriceUSD: null,
    eligibility: {
      isSupplierEligible: null, isBorrowerEligible: null, supplierEligibleSince: null, borrowerEligibleSince: null,
      supplierUptimeThresholdPct: "n/a", borrowerUptimeThresholdPct: "n/a", currentEpoch: null, note: "Eligibility unavailable",
    },
    positions: [],
    staking: { stKSKDVault: WETH, stakedKSKD: 0, note: "" },
    ...overrides,
  };
}

/** Indebted account with the given health factor in WAD. */
const withHF = (hfWad) => position([3000n * 10n ** 8n, 2000n * 10n ** 8n, 0n, 8250n, 8000n, hfWad]);

describe("summarizeAccount", () => {
  it("keeps health factor 0 of a bad-debt account as a number", () => {
    assert.equal(summarizeAccount(accountData([0n, 5n * 10n ** 8n, 0n, 0n, 0n, 0n])).healthFactor, 0);
  });

  it("maps uint256 max to the infinite sentinel", () => {
    assert.equal(summarizeAccount(accountData([10n ** 8n, 0n, 0n, 8250n, 8000n, UINT256_MAX])).healthFactor, HealthFactorSentinel.Infinite);
  });

  it("returns null for every field of an unread account", () => {
    assert.deepEqual(Object.values(summarizeAccount(null)), [null, null, null, null, null, null]);
  });
});

describe("classifyHealthFactor", () => {
  it("bad-debt account [0, 5e8, 0, 0, 0, 0] is critical with health factor 0", () => {
    const result = classifyHealthFactor(position([0n, 5n * 10n ** 8n, 0n, 0n, 0n, 0n]), 1.5);
    assert.equal(result.alertLevel, AlertLevel.Critical);
    assert.equal(result.healthFactor, 0);
    assert.equal(result.alert, true);
  });

  it("dust-debt account [300000, 400000, 0, 8250, 8000, 5e17] is critical, not no_position", () => {
    const result = classifyHealthFactor(position([300000n, 400000n, 0n, 8250n, 8000n, 5n * 10n ** 17n]), 1.5);
    assert.equal(result.totalDebtUSD, 0);
    assert.equal(result.healthFactor, 0.5);
    assert.equal(result.alertLevel, AlertLevel.Critical);
  });

  it("infinite health factor is no_position without alert", () => {
    const result = classifyHealthFactor(position([10n ** 8n, 0n, 0n, 8250n, 8000n, UINT256_MAX]), 1.5);
    assert.equal(result.alertLevel, AlertLevel.NoPosition);
    assert.equal(result.healthFactor, HealthFactorSentinel.Infinite);
    assert.equal(result.alert, false);
  });

  it("unread account valuation is an error carrying the position gaps", () => {
    const gaps = [{ field: "accountData", reason: "execution reverted" }];
    const result = classifyHealthFactor(position(null, { gaps, status: ReadStatus.Partial, accountPriceSource: PriceSource.Unavailable }), 1.5);
    assert.deepEqual(result, { error: "Health factor unavailable: incomplete account valuation", details: gaps });
  });

  const boundaries = [
    [10499n * 10n ** 14n, AlertLevel.Critical, true],
    [105n * 10n ** 16n, AlertLevel.Danger, true],
    [11999n * 10n ** 14n, AlertLevel.Danger, true],
    [12n * 10n ** 17n, AlertLevel.Warning, true],
    [14999n * 10n ** 14n, AlertLevel.Warning, true],
    [15n * 10n ** 17n, AlertLevel.Safe, false],
    [3n * WAD, AlertLevel.Safe, false],
  ];
  for (const [hfWad, level, alert] of boundaries) {
    it(`HF ${Number(hfWad) / 1e18} at threshold 1.5 is ${level} with alert ${alert}`, () => {
      const result = classifyHealthFactor(withHF(hfWad), 1.5);
      assert.equal(result.alertLevel, level);
      assert.equal(result.alert, alert);
    });
  }

  it("carries status, account price source and all gaps with asset identity", () => {
    const entry = { asset: "WETH", address: WETH, supplied: 1, borrowed: 0, suppliedUSD: null, borrowedUSD: 0, gaps: [{ field: "priceUSD", reason: "execution reverted" }] };
    const result = classifyHealthFactor(position([3000n * 10n ** 8n, 2000n * 10n ** 8n, 0n, 8250n, 8000n, 2n * WAD], {
      status: ReadStatus.Partial,
      accountPriceSource: PriceSource.Stored,
      gaps: [{ field: "signedAccountData", reason: "Fresh signed Igra prices unavailable for one or more reserves" }],
      positions: [entry],
    }), 1.5);
    assert.equal(result.status, ReadStatus.Partial);
    assert.equal(result.accountPriceSource, PriceSource.Stored);
    assert.deepEqual(result.gaps, [
      { field: "signedAccountData", reason: "Fresh signed Igra prices unavailable for one or more reserves" },
      { field: "priceUSD", reason: `WETH (${WETH}): execution reverted` },
    ]);
  });

  it("bounds a position reason of MAX_REASON_LENGTH characters to MAX_REASON_LENGTH after the asset prefix", () => {
    const entry = { asset: "WETH", address: WETH, supplied: 1, borrowed: 0, suppliedUSD: null, borrowedUSD: 0, gaps: [{ field: "priceUSD", reason: "x".repeat(MAX_REASON_LENGTH) }] };
    const [gap] = classifyHealthFactor(position([3000n * 10n ** 8n, 2000n * 10n ** 8n, 0n, 8250n, 8000n, 2n * WAD], { positions: [entry] }), 1.5).gaps;
    assert.equal(gap.reason.length, MAX_REASON_LENGTH);
    assert.ok(gap.reason.startsWith(`WETH (${WETH}): xxx`), gap.reason);
    assert.ok(gap.reason.endsWith("…"));
  });

  it("keeps the previous output keys first, in order", () => {
    assert.deepEqual(Object.keys(classifyHealthFactor(withHF(2n * WAD), 1.5)), [
      "address", "healthFactor", "totalCollateralUSD", "totalDebtUSD", "availableBorrowsUSD", "liquidationThreshold",
      "alert", "alertLevel", "message", "threshold", "recommendedAction", "status", "accountPriceSource", "gaps",
    ]);
  });
});
