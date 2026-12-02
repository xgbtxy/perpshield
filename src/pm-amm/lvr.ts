import {
  capitalPhi,
  estimateSwapOutput,
  expectedDailyLvr,
  expectedTerminalWealth,
  phi,
  phiInv,
  poolValue,
} from '@pm-amm/sdk';
import { BPS_DENOMINATOR } from '../config/constants';

export interface CurvePointComparison {
  price: number;
  pmAmmPoolValueUsdc: number;
  cpmmPoolValueUsdc: number;
  lmsrPoolValueUsdc: number;
  /** Daily LVR as a percentage of current pool value (%/day). Uniform for pm-AMM! */
  pmAmmLvrPctPerDay: number;
  cpmmLvrPctPerDay: number;
  lmsrLvrPctPerDay: number;
  /** Price impact in bps for a standardized reference hedge trade. */
  pmAmmImpactBps: number;
  cpmmImpactBps: number;
  lmsrImpactBps: number;
}

export interface ExpiryDecayPoint {
  remainingHours: number;
  remainingFraction: number;
  lEffUsdc: number;
  pmAmmPoolValueUsdc: number;
  pmAmmDailyLvrUsdc: number;
  cpmmDailyLvrUsdc: number;
  lmsrDailyLvrUsdc: number;
  pmAmmImpactBps: number;
  expiryCliffRisk: 'LOW' | 'ELEVATED' | 'CRITICAL';
}

export interface CurveComparisonSummary {
  initialDepositUsdc: number;
  durationDays: number;
  remainingDays: number;
  referenceTradeUsdc: number;
  lZeroUsdcPerSqrtSec: number;
  lEffUsdc: number;
  pmAmmLvrSpreadPctPts: number;
  cpmmLvrSpreadPctPts: number;
  lmsrLvrSpreadPctPts: number;
  pmAmmExpectedTerminalWealthUsdc: number;
  byPrice: CurvePointComparison[];
  expiryDecay: ExpiryDecayPoint[];
}

export interface PerpPositionInput {
  asset: string;
  side: 'long' | 'short';
  notionalUsdc: number;
  leverage: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number;
  /** Probability [0,1] implied by perp funding/distance-to-liq for the hedge event. */
  impliedEventProb: number;
  /** Desired protection coverage of potential liquidation/jump loss in [0.1, 1.0]. */
  coverageRatio?: number;
}

export interface HedgeSizingRecommendation {
  recommendedSide: 'yes' | 'no';
  distanceToLiqPct: number;
  marginAtRiskUsdc: number;
  targetPayoutUsdc: number;
  recommendedStakeUsdc: number;
  estimatedSharesOut: number;
  estimatedImpactBps: number;
  expiryCliffMultiplier: number;
  rationale: string;
}

/**
 * Calibrates pm-AMM L_0 from an initial pool deposit V_0 at P = 0.50 over durationSecs:
 * V_0 = L_eff(0) * phi(0) = L_0 * sqrt(T) * phi(0).
 */
export function calibrateLZeroFromDeposit(initialDepositUsdc: number, durationSecs: number): number {
  if (initialDepositUsdc <= 0 || durationSecs <= 0) {
    throw new RangeError('initialDepositUsdc and durationSecs must be positive');
  }
  const lEffInitial = initialDepositUsdc / phi(0);
  return lEffInitial / Math.sqrt(durationSecs);
}

/**
 * Constructs equilibrium pm-AMM reserves (x, y) in human USDC units for a given (price, lEff).
 * Satisfies (y - x)*Phi((y-x)/L) + L*phi((y-x)/L) - y = 0 identically.
 */
export function reservesAtPrice(price: number, lEff: number): { reserveYes: number; reserveNo: number } {
  const clamped = Math.min(0.995, Math.max(0.005, price));
  const u = phiInv(clamped);
  const reserveNo = lEff * (u * capitalPhi(u) + phi(u));
  const reserveYes = reserveNo - lEff * u;
  return { reserveYes: Math.max(0, reserveYes), reserveNo: Math.max(0, reserveNo) };
}

/**
 * Computes CPMM (x*y=k) buy-YES price impact in bps for a complete-set-minting swap.
 * Calibrated to hold equal initial TVL V_0 at P = 0.50: sqrt(k) = V_0.
 */
export function cpmmBuyImpactBps(price: number, v0AtHalf: number, tradeUsdc: number): number {
  const p = Math.min(0.99, Math.max(0.01, price));
  const sqrtK = v0AtHalf;
  const k = sqrtK * sqrtK;
  const x = sqrtK * Math.sqrt((1 - p) / p);
  const y = sqrtK * Math.sqrt(p / (1 - p));
  const yNew = y + tradeUsdc;
  const xNew = k / yNew;
  const pAfter = yNew / (xNew + yNew);
  return Math.round((Math.abs(pAfter - p) / p) * BPS_DENOMINATOR);
}

/**
 * Computes LMSR buy-YES price impact in bps calibrated to V_0 at P = 0.50: b = V_0 / ln(2).
 */
export function lmsrBuyImpactBps(price: number, v0AtHalf: number, tradeUsdc: number): number {
  const p = Math.min(0.99, Math.max(0.01, price));
  const b = v0AtHalf / Math.LN2;
  const pAfter = 1 - (1 - p) * Math.exp(-tradeUsdc / b);
  return Math.round((Math.abs(pAfter - p) / p) * BPS_DENOMINATOR);
}

/**
 * Quantitative LVR & Price Impact comparison:
 * Paradigm dynamic pm-AMM (L_eff(t) = L_0 * sqrt(T - t)) vs static CPMM vs static LMSR.
 *
 * Under Paradigm's Gaussian belief diffusion (dP = phi(Phi^-1(P))/sqrt(T-t) dW):
 *  - pm-AMM fractional LVR = 1 / (2 * remainingDays) — UNIFORM across all P in (0, 1)!
 *  - CPMM fractional LVR = phi(u)^2 / (8 * P^2 * (1-P)^2 * remainingDays) — spikes violently in tails & near expiry.
 *  - LMSR fractional LVR = phi(u)^2 / (2 * P*(1-P) * H(P) * remainingDays) — non-uniform & diverges as t -> T.
 */
export function compareAmmModels(params: {
  initialDepositUsdc?: number;
  durationDays?: number;
  remainingDays?: number;
  referenceTradeUsdc?: number;
  prices?: number[];
} = {}): CurveComparisonSummary {
  const initialDepositUsdc = params.initialDepositUsdc ?? 10_000;
  const durationDays = params.durationDays ?? 7;
  const remainingDays = Math.min(durationDays, Math.max(0.05, params.remainingDays ?? 3.5));
  const referenceTradeUsdc = params.referenceTradeUsdc ?? 250;
  const prices = params.prices ?? [0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9];

  const durationSecs = durationDays * 86_400;
  const remainingSecs = remainingDays * 86_400;
  const lZero = calibrateLZeroFromDeposit(initialDepositUsdc, durationSecs);
  const lEff = lZero * Math.sqrt(remainingSecs);

  // Static CPMM & LMSR hold initial TVL constant at P = 0.50 (no sqrt(T-t) dynamic withdrawal).
  const v0Static = initialDepositUsdc;
  const bLmsr = v0Static / Math.LN2;

  const byPrice: CurvePointComparison[] = prices.map((price) => {
    const p = Math.min(0.98, Math.max(0.02, price));
    const u = phiInv(p);
    const phiU = phi(u);

    const pmVal = poolValue(p, lEff);
    const pmDailyLvr = expectedDailyLvr(p, lEff, remainingSecs);
    const pmLvrPct = pmVal > 0 ? (pmDailyLvr / pmVal) * 100 : 0;

    const cpmmVal = 2 * v0Static * Math.sqrt(p * (1 - p));
    const cpmmDailyLvr = (v0Static * phiU * phiU) / (4 * Math.pow(p * (1 - p), 1.5) * remainingDays);
    const cpmmLvrPct = cpmmVal > 0 ? (cpmmDailyLvr / cpmmVal) * 100 : 0;

    const entropy = -(p * Math.log(p) + (1 - p) * Math.log(1 - p));
    const lmsrVal = bLmsr * entropy;
    const lmsrDailyLvr = (bLmsr * phiU * phiU) / (2 * p * (1 - p) * remainingDays);
    const lmsrLvrPct = lmsrVal > 0 ? (lmsrDailyLvr / lmsrVal) * 100 : 0;

    const { reserveYes, reserveNo } = reservesAtPrice(p, lEff);
    const pmSim = estimateSwapOutput(reserveYes, reserveNo, lEff, referenceTradeUsdc, 'yes');
    const pmImpactBps = Math.round(pmSim.priceImpact * BPS_DENOMINATOR);
    const cpmmImpactBps = cpmmBuyImpactBps(p, v0Static, referenceTradeUsdc);
    const lmsrImpactBps = lmsrBuyImpactBps(p, v0Static, referenceTradeUsdc);

    return {
      price: Number(p.toFixed(4)),
      pmAmmPoolValueUsdc: Number(pmVal.toFixed(2)),
      cpmmPoolValueUsdc: Number(cpmmVal.toFixed(2)),
      lmsrPoolValueUsdc: Number(lmsrVal.toFixed(2)),
      pmAmmLvrPctPerDay: Number(pmLvrPct.toFixed(3)),
      cpmmLvrPctPerDay: Number(cpmmLvrPct.toFixed(3)),
      lmsrLvrPctPerDay: Number(lmsrLvrPct.toFixed(3)),
      pmAmmImpactBps: pmImpactBps,
      cpmmImpactBps,
      lmsrImpactBps,
    };
  });

  const spread = (vals: number[]): number =>
    vals.length > 0 ? Number((Math.max(...vals) - Math.min(...vals)).toFixed(4)) : 0;

  const decayFractions = [1.0, 0.75, 0.5, 0.25, 0.1, 0.03, 0.005];
  const expiryDecay: ExpiryDecayPoint[] = decayFractions.map((frac) => {
    const remSecs = Math.max(60, durationSecs * frac);
    const remDays = remSecs / 86_400;
    const remHours = remSecs / 3600;
    const lEffT = lZero * Math.sqrt(remSecs);
    const pmValT = poolValue(0.5, lEffT);
    const pmLvrT = expectedDailyLvr(0.5, lEffT, remSecs);
    const phi0Sq = phi(0) * phi(0);
    const cpmmLvrT = (v0Static * phi0Sq) / (4 * Math.pow(0.25, 1.5) * remDays);
    const lmsrLvrT = (bLmsr * phi0Sq) / (2 * 0.25 * remDays);

    const { reserveYes, reserveNo } = reservesAtPrice(0.5, lEffT);
    const sim = estimateSwapOutput(reserveYes, reserveNo, lEffT, referenceTradeUsdc, 'yes');
    const impactBps = Math.round(sim.priceImpact * BPS_DENOMINATOR);

    const expiryCliffRisk: 'LOW' | 'ELEVATED' | 'CRITICAL' =
      impactBps >= 800 || remHours < 2 ? 'CRITICAL' : impactBps >= 300 || remHours < 12 ? 'ELEVATED' : 'LOW';

    return {
      remainingHours: Number(remHours.toFixed(2)),
      remainingFraction: frac,
      lEffUsdc: Number(lEffT.toFixed(2)),
      pmAmmPoolValueUsdc: Number(pmValT.toFixed(2)),
      pmAmmDailyLvrUsdc: Number(pmLvrT.toFixed(2)),
      cpmmDailyLvrUsdc: Number(cpmmLvrT.toFixed(2)),
      lmsrDailyLvrUsdc: Number(lmsrLvrT.toFixed(2)),
      pmAmmImpactBps: impactBps,
      expiryCliffRisk,
    };
  });

  return {
    initialDepositUsdc,
    durationDays,
    remainingDays,
    referenceTradeUsdc,
    lZeroUsdcPerSqrtSec: Number(lZero.toFixed(4)),
    lEffUsdc: Number(lEff.toFixed(2)),
    pmAmmLvrSpreadPctPts: spread(byPrice.map((pt) => pt.pmAmmLvrPctPerDay)),
    cpmmLvrSpreadPctPts: spread(byPrice.map((pt) => pt.cpmmLvrPctPerDay)),
    lmsrLvrSpreadPctPts: spread(byPrice.map((pt) => pt.lmsrLvrPctPerDay)),
    pmAmmExpectedTerminalWealthUsdc: Number(expectedTerminalWealth(initialDepositUsdc).toFixed(2)),
    byPrice,
    expiryDecay,
  };
}

/**
 * Computes the binary event hedge size required to protect a Solana perp position
 * against jump/liquidation risk, accounting for live dynamic L_eff(t) and 2% USDC fee.
 */
export function planPerpHedge(
  position: PerpPositionInput,
  market: {
    yesPrice: number;
    lEffUsdc: number;
    remainingSecs: number;
    durationSecs: number;
  },
): HedgeSizingRecommendation {
  const coverage = Math.min(1, Math.max(0.1, position.coverageRatio ?? 0.6));
  const marginAtRiskUsdc = position.notionalUsdc / Math.max(1, position.leverage);
  const distanceToLiqPct =
    position.markPrice > 0
      ? (Math.abs(position.markPrice - position.liquidationPrice) / position.markPrice) * 100
      : 0;

  // Binary hedge: protect a LONG perp against downside breach (YES = breach/crash) or
  // SHORT perp against upside squeeze (YES = breakout above strike).
  const recommendedSide: 'yes' | 'no' = position.impliedEventProb <= 0.65 ? 'yes' : 'no';
  const sidePrice = recommendedSide === 'yes' ? market.yesPrice : 1 - market.yesPrice;

  // Binary outcome share pays $1 if hedge triggers; net payout per $1 spent is (1 - p) / p.
  const targetPayoutUsdc = marginAtRiskUsdc * coverage;
  const rawStakeUsdc = targetPayoutUsdc * sidePrice;
  // Gross up slightly for the 2% USDC buy fee so post-fee shares cover the target payout.
  const recommendedStakeUsdc = Number((rawStakeUsdc / 0.98).toFixed(2));

  const { reserveYes, reserveNo } = reservesAtPrice(market.yesPrice, Math.max(1, market.lEffUsdc));
  const sim = estimateSwapOutput(
    reserveYes,
    reserveNo,
    Math.max(1, market.lEffUsdc),
    recommendedStakeUsdc * 0.98,
    recommendedSide,
  );
  const estimatedImpactBps = Math.round(sim.priceImpact * BPS_DENOMINATOR);

  const timeFrac = Math.max(0.001, market.remainingSecs / Math.max(1, market.durationSecs));
  const expiryCliffMultiplier = Number((1 / Math.sqrt(timeFrac)).toFixed(2));

  return {
    recommendedSide,
    distanceToLiqPct: Number(distanceToLiqPct.toFixed(2)),
    marginAtRiskUsdc: Number(marginAtRiskUsdc.toFixed(2)),
    targetPayoutUsdc: Number(targetPayoutUsdc.toFixed(2)),
    recommendedStakeUsdc,
    estimatedSharesOut: Number(sim.output.toFixed(2)),
    estimatedImpactBps,
    expiryCliffMultiplier,
    rationale: `${position.leverage}x ${position.side.toUpperCase()} ${position.asset} ($${position.notionalUsdc.toLocaleString()} notional, ${distanceToLiqPct.toFixed(1)}% to liq) -> buy ${recommendedSide.toUpperCase()} at ${(sidePrice * 100).toFixed(1)}% for $${targetPayoutUsdc.toFixed(0)} binary payout (L_eff cliff ${expiryCliffMultiplier}x).`,
  };
}
