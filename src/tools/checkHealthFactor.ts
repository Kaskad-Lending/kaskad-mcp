import { getPosition, HealthFactorSentinel, PositionResult } from "./getPosition.js";
import type { FreshIgraOptions } from "../igra-prices.js";
import { isAddress } from "ethers";
import { CallFailure } from "../rpc.js";
import { PriceSource } from "../robinhood-codec.js";
import { ReadGap, ReadStatus, boundReason } from "../read-state.js";

export enum AlertLevel {
  Safe = "safe",
  Warning = "warning",
  Danger = "danger",
  Critical = "critical",
  NoPosition = "no_position",
}

const CRITICAL_HF = 1.05;
const DANGER_HF = 1.2;

export interface HealthFactorResult {
  address: string;
  healthFactor: number | HealthFactorSentinel;
  totalCollateralUSD: number;
  totalDebtUSD: number;
  availableBorrowsUSD: number;
  liquidationThreshold: number;
  alert: boolean;
  alertLevel: AlertLevel;
  message: string;
  threshold: number;
  recommendedAction: string | null;
  status: ReadStatus;
  accountPriceSource: PriceSource;
  /** Account gaps, then each position's gaps with the reason prefixed by `<asset> (<address>): `. */
  gaps: ReadGap[];
}

interface HealthFactorRequest { walletAddress?: string; address?: string; threshold?: number }

interface HealthFactorError { error: string; details: string | ReadGap[] | HealthFactorRequest }

/**
 * Alert level of a read position against `threshold`.
 * critical < 1.05 ≤ danger < 1.2 ≤ warning < threshold ≤ safe; no_position only for an infinite health factor.
 */
export function classifyHealthFactor(position: PositionResult, threshold: number): HealthFactorResult | HealthFactorError {
  const { totalCollateralUSD, totalDebtUSD, availableBorrowsUSD, liquidationThreshold, healthFactor: hf } = position;
  if (totalDebtUSD === null || totalCollateralUSD === null || availableBorrowsUSD === null || liquidationThreshold === null || hf === null) {
    return { error: "Health factor unavailable: incomplete account valuation", details: position.gaps };
  }
  const account = { address: position.address, healthFactor: hf, totalCollateralUSD, totalDebtUSD, availableBorrowsUSD, liquidationThreshold };
  const provenance = {
    status: position.status,
    accountPriceSource: position.accountPriceSource,
    gaps: [...position.gaps, ...position.positions.flatMap(p => p.gaps.map(gap => ({ ...gap, reason: boundReason(`${p.asset} (${p.address}): ${gap.reason}`) })))],
  };

  if (hf === HealthFactorSentinel.Infinite) {
    return {
      ...account, alert: false, alertLevel: AlertLevel.NoPosition,
      message: "No outstanding debt. Health factor is infinite.", threshold, recommendedAction: null, ...provenance,
    };
  }

  let alertLevel = AlertLevel.Safe;
  let message = `Health factor ${hf.toFixed(4)} is above threshold ${threshold}. Position is safe.`;
  let recommendedAction: string | null = null;
  if (hf < CRITICAL_HF) {
    alertLevel = AlertLevel.Critical;
    message = `CRITICAL: Health factor ${hf.toFixed(4)} — liquidation imminent (threshold ${CRITICAL_HF}). Repay debt immediately.`;
    recommendedAction = `Repay borrowed assets immediately to avoid liquidation. Use repay(asset, -1) to clear full debt.`;
  } else if (hf < DANGER_HF) {
    alertLevel = AlertLevel.Danger;
    message = `DANGER: Health factor ${hf.toFixed(4)} — high liquidation risk. Repay debt or add collateral urgently.`;
    recommendedAction = `Repay a portion of borrowed assets or supply additional collateral to bring HF above 1.5.`;
  } else if (hf < threshold) {
    alertLevel = AlertLevel.Warning;
    message = `WARNING: Health factor ${hf.toFixed(4)} is below your threshold of ${threshold}.`;
    recommendedAction = `Monitor closely. Consider repaying some debt or adding collateral to restore a safe margin.`;
  }
  return { ...account, alert: hf < threshold, alertLevel, message, threshold, recommendedAction, ...provenance };
}

const addressError = (given: string | HealthFactorRequest): HealthFactorError => ({ error: "Invalid Ethereum address", details: given });
const thresholdError = (given: unknown): HealthFactorError => ({ error: "Threshold must be between 1.0 and 10.0", details: `Got: ${given}` });

/** What `checkHealthFactor` returns for `address` with a threshold argument `given` that is not a number. */
export function refuseThreshold(address: string, given: unknown): HealthFactorError {
  return isAddress(address) ? thresholdError(given) : addressError(address);
}

/** Check whether a wallet's health factor is below `threshold`; refuses a threshold that is not a finite number in (1, 10]. */
export async function checkHealthFactor(
  input: string | HealthFactorRequest,
  thresholdArg: number = 1.5,
  options: FreshIgraOptions = {}
): Promise<HealthFactorResult | HealthFactorError | CallFailure> {
  const userAddress = typeof input === "string" ? input : (input.walletAddress ?? input.address ?? "");
  const threshold = typeof input === "string" ? thresholdArg : (input.threshold ?? thresholdArg);

  if (!isAddress(userAddress)) {
    return addressError(typeof input === "string" ? userAddress : input);
  }
  if (!Number.isFinite(threshold) || threshold <= 1.0 || threshold > 10) {
    return thresholdError(threshold);
  }

  const position = await getPosition(userAddress, options);
  if ("error" in position) return position;
  return classifyHealthFactor(position, threshold);
}
