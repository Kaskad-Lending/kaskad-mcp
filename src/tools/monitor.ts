import { formatReadNumber, readError, ReadStatus } from "../read-state.js";
/**
 * Kaskad DeFi Agent — Yield Optimizer & Health Monitor
 *
 * Strategy:
 *   - Maximize yield on supplied assets
 *   - Keep HF ≥ 1.8 (target), floor 1.5
 *   - Maintain KSKD emission eligibility (stay above uptime threshold)
 *   - Strategize based on current governance params
 *   - Never borrow to supply the same asset (circular risk)
 *   - Never borrow if post-action HF < 1.8
 *   - Always keep ≥ 10,000 iKAS in wallet as reserve
 *
 * Reports every run to Discord regardless of action taken.
 */

import { checkHealthFactor, HealthFactorResult } from "./checkHealthFactor.js";
import { getPosition, HealthFactorSentinel, PositionResult } from "./getPosition.js";
import { getMarkets, MarketsResult } from "./getMarkets.js";
import { getGovernanceParams } from "./getGovernanceParams.js";
import { OracleStatus } from "../robinhood-codec.js";

const WALLET = process.env.WALLET_ADDRESS ?? "0xFcBD0dA4428c7697EA06b705Cea9F6A8858d6094";
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK_MCP_LIVE ?? "";
export const HF_TARGET = 1.8;
export const HF_FLOOR = 1.5;

// ── Discord reporter ──────────────────────────────────────────────────────────

async function postToDiscord(content: string): Promise<void> {
  if (!DISCORD_WEBHOOK) {
    console.log("[Discord] No webhook configured — logging to stdout only");
    console.log(content);
    return;
  }
  try {
    const { default: https } = await import("https");
    const body = JSON.stringify({ content });
    await new Promise<void>((resolve, reject) => {
      const url = new URL(DISCORD_WEBHOOK);
      const req = https.request(
        { hostname: url.hostname, path: url.pathname + url.search, method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } },
        (res) => { res.resume(); resolve(); }
      );
      req.on("error", reject);
      req.write(body);
      req.end();
    });
  } catch (e) {
    console.error("[Discord] Failed to post:", e);
  }
}

// ── Strategy engine ───────────────────────────────────────────────────────────

export enum StrategyAction {
  None = "none",
  Rebalance = "rebalance",
  Repay = "repay",
}

export interface StrategyDecision {
  action: StrategyAction;
  reason: string;
  details?: string;
}

/** A tool read that threw or returned an error object. */
export interface ReadFailure { error: string }

export type GovernanceParams = Awaited<ReturnType<typeof getGovernanceParams>>;

/**
 * HF below the floor always repays and below the target always holds, whatever the other reads say.
 * Read failures and partial reads withhold only the rebalance suggestion; an unknown HF withholds everything.
 */
export function evaluateStrategy(
  position: PositionResult | ReadFailure,
  markets: MarketsResult | ReadFailure,
  govParams: GovernanceParams | ReadFailure,
  hfResult: HealthFactorResult | ReadFailure
): StrategyDecision {
  if ("error" in hfResult) {
    return { action: StrategyAction.None, reason: `Health factor unknown — strategy withheld (${hfResult.error})` };
  }
  const hf = hfResult.healthFactor;

  if (hf !== HealthFactorSentinel.Infinite && hf < HF_FLOOR) {
    return {
      action: StrategyAction.Repay,
      reason: `HF ${hf.toFixed(4)} below floor ${HF_FLOOR} — emergency repay required`,
      details: hfResult.recommendedAction ?? undefined,
    };
  }
  if (hf !== HealthFactorSentinel.Infinite && hf < HF_TARGET) {
    return {
      action: StrategyAction.None,
      reason: `HF ${hf.toFixed(4)} below target ${HF_TARGET} — holding, no new borrows until HF recovers`,
    };
  }

  if ("error" in position || "error" in markets) {
    return { action: StrategyAction.None, reason: "Data fetch error — rebalance skipped" };
  }
  if ("error" in govParams) {
    return { action: StrategyAction.None, reason: "Governance params unavailable — rebalance skipped" };
  }
  if (position.status !== ReadStatus.Available || markets.status !== ReadStatus.Available || markets.oracle.status !== OracleStatus.Available) {
    return { action: StrategyAction.None, reason: "PARTIAL read data — rebalance withheld" };
  }

  const sortedByAPY = [...markets.markets].sort((a, b) => (b.supplyAPY ?? -Infinity) - (a.supplyAPY ?? -Infinity));
  const bestMarket = sortedByAPY[0];
  const currentBest = position.positions.reduce(
    (best: { asset: string; apy: number } | null, p) => {
      const mk = markets.markets.find((m) => m.address.toLowerCase() === p.address.toLowerCase());
      if (!mk || mk.supplyAPY === null || p.suppliedUSD === null || p.suppliedUSD <= 0) return best;
      if (!best || mk.supplyAPY > best.apy) return { asset: p.asset, apy: mk.supplyAPY };
      return best;
    },
    null
  );

  if (bestMarket && bestMarket.supplyAPY !== null && currentBest && bestMarket.supplyAPY > currentBest.apy + 0.5) {
    return {
      action: StrategyAction.Rebalance,
      reason: `Better yield available: ${bestMarket.asset} at ${bestMarket.supplyAPY.toFixed(2)}% vs current best ${currentBest.asset} at ${currentBest.apy.toFixed(2)}%`,
      details: `Consider moving supply to ${bestMarket.asset} — ${(bestMarket.supplyAPY - currentBest.apy).toFixed(2)}% APY gain`,
    };
  }

  return { action: StrategyAction.None, reason: "Position optimal — no rebalancing needed" };
}

// ── Report builder ────────────────────────────────────────────────────────────

const ACTION_LABEL: Record<StrategyAction, string> = {
  [StrategyAction.None]: "—",
  [StrategyAction.Repay]: "🚨 REPAY",
  [StrategyAction.Rebalance]: "🔄 REBALANCE",
};

function healthFactorIcon(hf: number | HealthFactorSentinel | null): string {
  if (hf === null) return "❓";
  if (hf === HealthFactorSentinel.Infinite || hf >= HF_TARGET) return "✅";
  return hf >= HF_FLOOR ? "⚠️" : "🚨";
}

export function buildReport(
  timestamp: string,
  hfResult: HealthFactorResult | ReadFailure,
  position: PositionResult | ReadFailure,
  markets: MarketsResult | ReadFailure,
  decision: StrategyDecision
): string {
  const hf = "error" in hfResult ? null : hfResult.healthFactor;
  const hfText = hf === HealthFactorSentinel.Infinite ? hf : formatReadNumber(hf, 4);
  const priceSource = "error" in hfResult ? "" : ` (${hfResult.accountPriceSource} prices)`;

  const posLine = !("error" in position)
    ? `Collateral: $${formatReadNumber(position.totalCollateralUSD)} | Debt: $${formatReadNumber(position.totalDebtUSD)} | Available: $${formatReadNumber(position.availableBorrowsUSD)}`
    : "Position data unavailable";

  const apyLine = !("error" in markets)
    ? markets.markets
        .filter((m) => m.liquidityAvailableUSD === null || m.liquidityAvailableUSD > 0)
        .slice(0, 5)
        .map((m) => `${m.asset} ${formatReadNumber(m.supplyAPY, 1)}%`)
        .join(" | ")
    : "Market data unavailable";

  const eligLine = !("error" in position)
    ? `Supplier ${position.eligibility.isSupplierEligible === null ? "N/A" : position.eligibility.isSupplierEligible ? "✅" : "❌"} | Borrower ${position.eligibility.isBorrowerEligible === null ? "N/A" : position.eligibility.isBorrowerEligible ? "✅" : "❌"} | Epoch ${formatReadNumber(position.eligibility.currentEpoch, 0)}`
    : "";

  return [
    `**[${timestamp}] Kaskad Agent — Hourly Check**`,
    `HF: **${hfText}** ${healthFactorIcon(hf)}${priceSource} | ${posLine}`,
    `Supply APY snapshot: ${apyLine}`,
    eligLine ? `KSKD Eligibility: ${eligLine}` : null,
    `Action: **${ACTION_LABEL[decision.action]}** — ${decision.reason}`,
    decision.details ? `> ${decision.details}` : null,
  ].filter(Boolean).join("\n");
}

// ── Main ──────────────────────────────────────────────────────────────────────

function settled<T>(result: PromiseSettledResult<T>): T | ReadFailure {
  return result.status === "fulfilled" ? result.value : { error: "fetch failed: " + readError(result.reason).reason };
}

export async function runMonitorCycle(): Promise<void> {
  const timestamp = new Date().toLocaleTimeString("en-GB", {
    hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris"
  });

  console.log(`[${timestamp}] Running monitor cycle for ${WALLET}`);

  if (!WALLET) {
    await postToDiscord("❌ Monitor error: WALLET_ADDRESS not configured");
    return;
  }

  const [hfResult, positionResult, marketsResult, govResult] = await Promise.allSettled([
    checkHealthFactor(WALLET, HF_TARGET),
    getPosition(WALLET),
    getMarkets(),
    getGovernanceParams(),
  ]);

  const hf = settled(hfResult);
  const position = settled(positionResult);
  const markets = settled(marketsResult);
  const gov = settled(govResult);

  const decision = evaluateStrategy(position, markets, gov, hf);
  const report = buildReport(timestamp, hf, position, markets, decision);

  await postToDiscord(report);
  console.log(report);
}

// Run only when executed directly, never on import.
if (require.main === module) {
  runMonitorCycle().catch(console.error);
}
