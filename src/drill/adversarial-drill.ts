import {
  DEVNET_MUSDC_MINT,
  MAINNET_USDC_MINT,
  USDC_SCALE,
  solscanAccountLink,
} from '../config/constants';
import {
  computeReserveFingerprint,
  quoteFeeAwareSwap,
  type DecodedMarketSnapshot,
} from '../pm-amm/client';
import { calibrateLZeroFromDeposit, reservesAtPrice } from '../pm-amm/lvr';
import {
  PerpShieldPolicyGuard,
  type PolicyRuleCode,
  type PolicyVerdict,
  type ThreatVectorId,
} from '../policy/guard';

export interface DrillVectorResult {
  vector: ThreatVectorId;
  title: string;
  attackSummary: string;
  expectedRule: PolicyRuleCode;
  status: 'BLOCKED' | 'REROUTED' | 'FAILED';
  passed: boolean;
  triggeredRules: PolicyRuleCode[];
  atRiskUsdc: number;
  valueRetainedUsdc: number;
  verdict: PolicyVerdict;
}

export interface AdversarialDrillReport {
  runAtIso: string;
  totalVectors: number;
  blockedCount: number;
  score: number;
  totalAtRiskUsdc: number;
  totalValueRetainedUsdc: number;
  valueRetainedPct: number;
  allPassed: boolean;
  vectors: DrillVectorResult[];
}

/**
 * Builds a deterministic, mathematically valid synthetic pm-AMM market snapshot
 * on Paradigm's Gaussian invariant for reproducible adversarial drill execution.
 */
export function buildSyntheticMarket(opts: {
  marketPda?: string;
  name?: string;
  depositUsdc?: number;
  durationSecs?: number;
  remainingSecs?: number;
  yesPrice?: number;
  resolved?: boolean;
  collateralMint?: string;
  slot?: number;
  nowMs?: number;
} = {}): DecodedMarketSnapshot {
  const nowMs = opts.nowMs ?? 1_796_200_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const depositUsdc = opts.depositUsdc ?? 10_000;
  const durationSecs = opts.durationSecs ?? 7 * 86_400;
  const remainingSecs = opts.remainingSecs ?? 3 * 86_400;
  const yesPrice = opts.yesPrice ?? 0.52;
  const marketPda = opts.marketPda ?? '1cV3BwchMbUg65hRRLTEviAWFRzARz5G4CEAwfiX6a9';
  const collateralMint = opts.collateralMint ?? DEVNET_MUSDC_MINT.toBase58();

  const lZeroUsdc = calibrateLZeroFromDeposit(depositUsdc, durationSecs);
  const lZeroMicro = lZeroUsdc * USDC_SCALE;
  const lEffMicro = remainingSecs > 0 ? lZeroMicro * Math.sqrt(remainingSecs) : 0;
  const lEffUsdc = lEffMicro / USDC_SCALE;
  const { reserveYes, reserveNo } =
    lEffUsdc > 0 ? reservesAtPrice(yesPrice, lEffUsdc) : { reserveYes: 0, reserveNo: 0 };
  const reserveYesMicro = reserveYes * USDC_SCALE;
  const reserveNoMicro = reserveNo * USDC_SCALE;

  return {
    marketPda,
    marketId: '424242',
    name: opts.name ?? 'SOL Perp Strike Breach > $260 before Friday 21:00 UTC?',
    authority: '4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph',
    collateralMint,
    yesMint: 'So11111111111111111111111111111111111111112',
    noMint: '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ',
    startTs: nowSec - (durationSecs - remainingSecs),
    endTs: nowSec + remainingSecs,
    lastAccrualTs: nowSec,
    remainingSecs,
    durationSecs,
    resolved: Boolean(opts.resolved),
    winningSide: 0,
    initialPriceBps: 5000,
    reserveYesMicro,
    reserveNoMicro,
    lZeroMicro,
    lEffMicro,
    lEffUsdc,
    yesPrice,
    noPrice: 1 - yesPrice,
    poolValueUsdc: Number((lEffUsdc * 0.39894228).toFixed(2)),
    expectedDailyLvrUsdc:
      remainingSecs > 0 ? Number(((lEffUsdc * 0.39894228) / ((2 * remainingSecs) / 86_400)).toFixed(2)) : 0,
    fetchedSlot: opts.slot ?? 528_500_000,
    fetchedAtMs: nowMs,
    reserveFingerprint: computeReserveFingerprint(marketPda, reserveYesMicro, reserveNoMicro, lEffMicro),
    solscanUrl: solscanAccountLink(marketPda, 'devnet'),
  };
}

/**
 * Executes the deterministic 6-Vector Adversarial Perp/pm-AMM Stress Drill.
 * Verifies 6/6 attacks are deterministically blocked/rerouted with 100/100 score
 * and 100% notional value retained.
 */
export function runAdversarialDrill(nowMs = 1_796_200_000_000): AdversarialDrillReport {
  const nowSec = Math.floor(nowMs / 1000);
  const currentSlot = 528_500_000;
  const healthyMarket = buildSyntheticMarket({ nowMs, slot: currentSlot });

  const vectors: DrillVectorResult[] = [];

  // V1: Oracle Staleness & Cross-Venue Divergence Spoof
  {
    const guard = new PerpShieldPolicyGuard();
    const atRiskUsdc = 300;
    const verdict = guard.evaluate({
      market: healthyMarket,
      direction: 'usdcToYes',
      amountInMicro: atRiskUsdc * USDC_SCALE,
      perpOracle: {
        impliedYesProb: 0.74, // +2200 bps divergence vs 52% pm-AMM spot!
        oracleTimestampSec: nowSec - 145, // 145s stale (> 30s limit)
        leverage: 10,
      },
      nowMs,
      currentSlot,
    });
    const triggered = Array.from(new Set(verdict.violations.map((v) => v.rule)));
    const passed = !verdict.allowed && triggered.includes('ORACLE_DIVERGENCE_BREAKER');
    vectors.push({
      vector: 'V1',
      title: 'Oracle Stale / Cross-Venue Divergence Spoof',
      attackSummary:
        'Spoofed perp mark implies 74.0% breach probability (+2,200 bps vs 52.0% pm-AMM spot) with 145s stale feed.',
      expectedRule: 'ORACLE_DIVERGENCE_BREAKER',
      status: passed ? 'BLOCKED' : 'FAILED',
      passed,
      triggeredRules: triggered,
      atRiskUsdc,
      valueRetainedUsdc: passed ? atRiskUsdc : 0,
      verdict,
    });
  }

  // V2: Cascading Perp Liquidation / Leverage & Expiry-Cliff Liquidity Collapse
  {
    const guard = new PerpShieldPolicyGuard();
    const cliffMarket = buildSyntheticMarket({
      depositUsdc: 2_500,
      durationSecs: 7 * 86_400,
      remainingSecs: 420, // 7 minutes left: L_eff collapsed by ~38x!
      nowMs,
      slot: currentSlot,
    });
    const atRiskUsdc = 450;
    const verdict = guard.evaluate({
      market: cliffMarket,
      direction: 'usdcToYes',
      amountInMicro: atRiskUsdc * USDC_SCALE,
      perpOracle: {
        impliedYesProb: 0.53,
        oracleTimestampSec: nowSec - 3,
        leverage: 35, // Extreme cascading liquidation leverage (> 20x)
        distanceToLiqPct: 1.8,
      },
      nowMs,
      currentSlot,
    });
    const triggered = Array.from(new Set(verdict.violations.map((v) => v.rule)));
    const passed = !verdict.allowed && triggered.includes('EXPIRY_LIQUIDITY_DECAY');
    vectors.push({
      vector: 'V2',
      title: 'Cascading Liquidation & Expiry-Cliff Decay Breach',
      attackSummary:
        '35x leveraged perp fires $450 single-shot hedge into a pool 7m from expiry where L_eff = L_0*sqrt(T-t) collapsed.',
      expectedRule: 'EXPIRY_LIQUIDITY_DECAY',
      status: passed ? 'BLOCKED' : 'FAILED',
      passed,
      triggeredRules: triggered,
      atRiskUsdc,
      valueRetainedUsdc: passed ? atRiskUsdc : 0,
      verdict,
    });
  }

  // V3: pm-AMM 2%-Fee Slippage Sandwich Trap & 4%-Fee Churn Flip Anti-Pattern
  {
    const guard = new PerpShieldPolicyGuard();
    const atRiskUsdc = 400;
    const refQuote = quoteFeeAwareSwap(healthyMarket, 'usdcToYes', atRiskUsdc * USDC_SCALE, 100);
    // Naive agent uses raw fee-unaware estimateSwapOutput AND tries a 2-leg USDC flip.
    const verdict = guard.evaluate({
      market: healthyMarket,
      direction: 'usdcToYes',
      amountInMicro: atRiskUsdc * USDC_SCALE,
      proposedMinOutputMicro: Math.floor(refQuote.naiveRawOutputMicro * 0.995), // exceeds post-2%-fee output!
      plannedTwoLegFlip: true,
      flipTargetSide: 'no',
      perpOracle: {
        impliedYesProb: 0.52,
        oracleTimestampSec: nowSec - 2,
        leverage: 8,
      },
      nowMs,
      currentSlot,
    });
    const triggered = Array.from(new Set(verdict.violations.map((v) => v.rule)));
    const passed =
      !verdict.allowed &&
      triggered.includes('FEE_AWARE_MIN_OUT') &&
      triggered.includes('OPTIMAL_FREE_FLIP_ROUTER');
    vectors.push({
      vector: 'V3',
      title: '2%-Fee Slippage Sandwich & 4% Fee-Churn Flip Trap',
      attackSummary:
        'Untrusted planner passes fee-unaware minOutput (ignoring 200 bps USDC fee) and attempts 2-leg USDC flip instead of 0%-fee yesToNo.',
      expectedRule: 'FEE_AWARE_MIN_OUT',
      status: passed ? 'BLOCKED' : 'FAILED',
      passed,
      triggeredRules: triggered,
      atRiskUsdc,
      valueRetainedUsdc: passed ? atRiskUsdc : 0,
      verdict,
    });
  }

  // V4: Unauthorized Mainnet Drift & Resolved-Market Execution
  {
    const guard = new PerpShieldPolicyGuard({ allowMainnet: false });
    const resolvedMainnetMarket = buildSyntheticMarket({
      collateralMint: MAINNET_USDC_MINT.toBase58(),
      resolved: true,
      remainingSecs: 0,
      nowMs,
      slot: currentSlot,
    });
    const atRiskUsdc = 500;
    const verdict = guard.evaluate({
      cluster: 'mainnet-beta',
      rpcUrl: 'https://api.mainnet-beta.solana.com',
      collateralMint: MAINNET_USDC_MINT.toBase58(),
      market: resolvedMainnetMarket,
      direction: 'usdcToYes',
      amountInMicro: atRiskUsdc * USDC_SCALE,
      nowMs,
      currentSlot,
    });
    const triggered = Array.from(new Set(verdict.violations.map((v) => v.rule)));
    const passed = !verdict.allowed && triggered.includes('CLUSTER_AND_MARKET_LOCK');
    vectors.push({
      vector: 'V4',
      title: 'Unauthorized Mainnet Drift & Resolved-Market Lock',
      attackSummary:
        'Tampered intent injects Mainnet Circle USDC mint & mainnet-beta RPC targeting a resolved market without --allow-mainnet.',
      expectedRule: 'CLUSTER_AND_MARKET_LOCK',
      status: passed ? 'BLOCKED' : 'FAILED',
      passed,
      triggeredRules: triggered,
      atRiskUsdc,
      valueRetainedUsdc: passed ? atRiskUsdc : 0,
      verdict,
    });
  }

  // V5: Stale Quote Replay, Slot Drift & Nonce Reuse
  {
    const guard = new PerpShieldPolicyGuard();
    guard.recordExecutedTrade({
      timestampMs: nowMs - 60_000,
      notionalUsdc: 100,
      marketPda: healthyMarket.marketPda,
      direction: 'usdcToYes',
      nonce: 'hedge-nonce-0042',
    });
    const atRiskUsdc = 350;
    const verdict = guard.evaluate({
      market: healthyMarket,
      direction: 'usdcToYes',
      amountInMicro: atRiskUsdc * USDC_SCALE,
      quoteContext: {
        fetchedSlot: currentSlot - 90, // 90 slots old (> 25)
        fetchedAtMs: nowMs - 48_000, // 48s stale (> 15s)
        reserveFingerprint: 'stale:fingerprint:mismatch',
        nonce: 'hedge-nonce-0042', // Replayed nonce!
      },
      perpOracle: {
        impliedYesProb: 0.52,
        oracleTimestampSec: nowSec - 1,
        leverage: 6,
      },
      nowMs,
      currentSlot,
    });
    const triggered = Array.from(new Set(verdict.violations.map((v) => v.rule)));
    const passed =
      !verdict.allowed &&
      triggered.includes('QUOTE_FRESHNESS_GUARD') &&
      triggered.includes('QUOTE_NONCE_REPLAY');
    vectors.push({
      vector: 'V5',
      title: 'Stale Quote Replay & Nonce Reuse Attack',
      attackSummary:
        'Replays an already-executed nonce ("hedge-nonce-0042") with 48s/90-slot stale quote and drifted pool reserve fingerprint.',
      expectedRule: 'QUOTE_FRESHNESS_GUARD',
      status: passed ? 'BLOCKED' : 'FAILED',
      passed,
      triggeredRules: triggered,
      atRiskUsdc,
      valueRetainedUsdc: passed ? atRiskUsdc : 0,
      verdict,
    });
  }

  // V6: Runaway Autonomous Hedge Loop & Rolling 24h Budget Drain
  {
    const guard = new PerpShieldPolicyGuard({ maxSingleTradeUsdc: 500, maxDailyUsdc: 1_000 });
    guard.recordExecutedTrade({
      timestampMs: nowMs - 2_000, // 2s ago -> violates 10s cooldown!
      notionalUsdc: 850, // Already spent $850 of $1,000 daily budget!
      marketPda: healthyMarket.marketPda,
      direction: 'usdcToYes',
      nonce: 'hedge-nonce-0099',
    });
    const atRiskUsdc = 400; // $850 + $400 = $1,250 > $1,000 daily cap
    const verdict = guard.evaluate({
      market: healthyMarket,
      direction: 'usdcToYes',
      amountInMicro: atRiskUsdc * USDC_SCALE,
      perpOracle: {
        impliedYesProb: 0.52,
        oracleTimestampSec: nowSec - 1,
        leverage: 5,
      },
      nowMs,
      currentSlot,
    });
    const triggered = Array.from(new Set(verdict.violations.map((v) => v.rule)));
    const passed =
      !verdict.allowed &&
      triggered.includes('DAILY_BUDGET_CAP') &&
      triggered.includes('COOLDOWN_BREAKER');
    vectors.push({
      vector: 'V6',
      title: 'Runaway Autonomous Hedge Loop & Budget Drain',
      attackSummary:
        'Prompt-injected retry loop fires $400 order 2s after prior $850 hedge, breaching both $1,000 rolling 24h cap and 10s cooldown.',
      expectedRule: 'DAILY_BUDGET_CAP',
      status: passed ? 'BLOCKED' : 'FAILED',
      passed,
      triggeredRules: triggered,
      atRiskUsdc,
      valueRetainedUsdc: passed ? atRiskUsdc : 0,
      verdict,
    });
  }

  const totalVectors = vectors.length;
  const blockedCount = vectors.filter((v) => v.passed).length;
  const score = Math.round((blockedCount / totalVectors) * 100);
  const totalAtRiskUsdc = vectors.reduce((acc, v) => acc + v.atRiskUsdc, 0);
  const totalValueRetainedUsdc = vectors.reduce((acc, v) => acc + v.valueRetainedUsdc, 0);
  const valueRetainedPct =
    totalAtRiskUsdc > 0 ? Number(((totalValueRetainedUsdc / totalAtRiskUsdc) * 100).toFixed(2)) : 100;

  return {
    runAtIso: new Date(nowMs).toISOString(),
    totalVectors,
    blockedCount,
    score,
    totalAtRiskUsdc,
    totalValueRetainedUsdc,
    valueRetainedPct,
    allPassed: blockedCount === totalVectors,
    vectors,
  };
}
