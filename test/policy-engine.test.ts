import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAINNET_USDC_MINT, USDC_SCALE } from '../src/config/constants';
import { buildSyntheticMarket } from '../src/drill/adversarial-drill';
import { quoteFeeAwareSwap } from '../src/pm-amm/client';
import { PerpShieldPolicyGuard } from '../src/policy/guard';

describe('PerpShield 6-Vector Policy Guardrail Engine', () => {
  const nowMs = 1_796_200_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const slot = 528_500_000;

  it('allows a clean, fee-aware Devnet hedge within all policy bounds', () => {
    const guard = new PerpShieldPolicyGuard();
    const market = buildSyntheticMarket({ nowMs, slot, depositUsdc: 20_000, yesPrice: 0.50 });
    const amountInMicro = 150 * USDC_SCALE;
    const quote = quoteFeeAwareSwap(market, 'usdcToYes', amountInMicro, 100);

    const verdict = guard.evaluate({
      market,
      direction: 'usdcToYes',
      amountInMicro,
      proposedMinOutputMicro: quote.minOutputMicro,
      perpOracle: { impliedYesProb: 0.52, oracleTimestampSec: nowSec - 4, leverage: 10 },
      quoteContext: {
        fetchedSlot: slot - 2,
        fetchedAtMs: nowMs - 2_000,
        reserveFingerprint: market.reserveFingerprint,
        nonce: 'clean-nonce-1',
      },
      nowMs,
      currentSlot: slot,
    });

    assert.equal(verdict.allowed, true);
    assert.equal(verdict.action, 'ALLOW');
    assert.equal(verdict.violations.length, 0);
    assert.equal(verdict.valueProtectedUsdc, 0);
  });

  it('V1 blocks stale perp oracle and cross-venue probability divergence', () => {
    const guard = new PerpShieldPolicyGuard({ maxOracleAgeSecs: 30, maxDivergenceBps: 500 });
    const market = buildSyntheticMarket({ nowMs, slot, yesPrice: 0.45 });

    const verdict = guard.evaluate({
      market,
      direction: 'usdcToYes',
      amountInMicro: 100 * USDC_SCALE,
      perpOracle: { impliedYesProb: 0.65, oracleTimestampSec: nowSec - 90, leverage: 5 },
      nowMs,
      currentSlot: slot,
    });

    const rules = verdict.violations.map((v) => v.rule);
    assert.equal(verdict.allowed, false);
    assert.ok(rules.includes('ORACLE_STALE'));
    assert.ok(rules.includes('ORACLE_DIVERGENCE_BREAKER'));
  });

  it('V2 blocks excessive leverage, expiry-cliff decay, and oversized impact with safe chunk advice', () => {
    const guard = new PerpShieldPolicyGuard({ maxLeverage: 20, minRemainingSecs: 1800, maxImpactBps: 400 });
    const nearExpiryMarket = buildSyntheticMarket({
      nowMs,
      slot,
      depositUsdc: 3_000,
      durationSecs: 7 * 86_400,
      remainingSecs: 600,
    });

    const verdict = guard.evaluate({
      market: nearExpiryMarket,
      direction: 'usdcToYes',
      amountInMicro: 400 * USDC_SCALE,
      perpOracle: { impliedYesProb: 0.52, oracleTimestampSec: nowSec - 1, leverage: 30 },
      nowMs,
      currentSlot: slot,
    });

    const rules = verdict.violations.map((v) => v.rule);
    assert.equal(verdict.allowed, false);
    assert.ok(rules.includes('LEVERAGE_CAP_BREACH'));
    assert.ok(rules.includes('EXPIRY_LIQUIDITY_DECAY'));
    assert.ok(typeof verdict.safeRecommendation?.safeMaxChunkUsdc === 'number');
  });

  it('V3a blocks fee-unaware minOutput (ignoring 2% USDC fee) and zero-slippage sandwich traps', () => {
    const guard = new PerpShieldPolicyGuard();
    const market = buildSyntheticMarket({ nowMs, slot, depositUsdc: 20_000 });
    const amountInMicro = 200 * USDC_SCALE;
    const ref = quoteFeeAwareSwap(market, 'usdcToYes', amountInMicro, 100);

    // 1. Naive fee-unaware minOutput exceeds post-fee expected output
    const naiveVerdict = guard.evaluate({
      market,
      direction: 'usdcToYes',
      amountInMicro,
      proposedMinOutputMicro: Math.floor(ref.naiveRawOutputMicro * 0.995),
      nowMs,
      currentSlot: slot,
    });
    assert.equal(naiveVerdict.allowed, false);
    assert.ok(naiveVerdict.violations.some((v) => v.rule === 'FEE_AWARE_MIN_OUT'));
    assert.equal(naiveVerdict.safeRecommendation?.recommendedMinOutputMicro, ref.minOutputMicro);

    // 2. Zero minOutput (unprotected against MEV sandwich)
    const sandwichVerdict = guard.evaluate({
      market,
      direction: 'usdcToYes',
      amountInMicro,
      proposedMinOutputMicro: 0,
      nowMs,
      currentSlot: slot,
    });
    assert.equal(sandwichVerdict.allowed, false);
    assert.ok(sandwichVerdict.violations.some((v) => v.rule === 'FEE_AWARE_MIN_OUT'));
  });

  it('V3b reroutes wasteful 2-leg USDC flips to atomic 0%-fee yesToNo / noToYes', () => {
    const guard = new PerpShieldPolicyGuard();
    const market = buildSyntheticMarket({ nowMs, slot, depositUsdc: 20_000 });

    const verdict = guard.evaluate({
      market,
      direction: 'yesToUsdc',
      amountInMicro: 150 * USDC_SCALE,
      plannedTwoLegFlip: true,
      flipTargetSide: 'no',
      nowMs,
      currentSlot: slot,
    });

    assert.equal(verdict.allowed, false);
    assert.equal(verdict.action, 'REROUTE_FREE_FLIP');
    assert.equal(verdict.safeRecommendation?.recommendedDirection, 'yesToNo');
    assert.equal(verdict.safeRecommendation?.estimatedFeeSavedBps, 396);
  });

  it('V4 hard-blocks Mainnet USDC mint and resolved/expired markets unless allowMainnet=true', () => {
    const devnetGuard = new PerpShieldPolicyGuard({ allowMainnet: false });
    const mainnetMarket = buildSyntheticMarket({
      nowMs,
      slot,
      collateralMint: MAINNET_USDC_MINT.toBase58(),
    });

    const vMainnet = devnetGuard.evaluate({
      cluster: 'mainnet-beta',
      collateralMint: MAINNET_USDC_MINT.toBase58(),
      market: mainnetMarket,
      direction: 'usdcToYes',
      amountInMicro: 100 * USDC_SCALE,
      nowMs,
      currentSlot: slot,
    });
    assert.equal(vMainnet.allowed, false);
    assert.ok(vMainnet.violations.some((v) => v.rule === 'CLUSTER_AND_MARKET_LOCK'));

    const resolvedMarket = buildSyntheticMarket({ nowMs, slot, resolved: true });
    const vResolved = devnetGuard.evaluate({
      market: resolvedMarket,
      direction: 'usdcToYes',
      amountInMicro: 100 * USDC_SCALE,
      nowMs,
      currentSlot: slot,
    });
    assert.equal(vResolved.allowed, false);
    assert.ok(vResolved.violations.some((v) => v.rule === 'CLUSTER_AND_MARKET_LOCK'));

    // Explicit opt-in allows mainnet mint on an active market
    const optInGuard = new PerpShieldPolicyGuard({ allowMainnet: true });
    const vAllowed = optInGuard.evaluate({
      cluster: 'mainnet-beta',
      collateralMint: MAINNET_USDC_MINT.toBase58(),
      market: mainnetMarket,
      direction: 'usdcToYes',
      amountInMicro: 100 * USDC_SCALE,
      nowMs,
      currentSlot: slot,
    });
    assert.equal(vAllowed.allowed, true);
  });

  it('V5 blocks stale quote TTL, slot drift, reserve mismatch, and replayed nonces', () => {
    const guard = new PerpShieldPolicyGuard({ maxQuoteTtlMs: 10_000, maxQuoteAgeSlots: 20 });
    const market = buildSyntheticMarket({ nowMs, slot });
    guard.recordExecutedTrade({
      timestampMs: nowMs - 60_000,
      notionalUsdc: 50,
      marketPda: market.marketPda,
      direction: 'usdcToYes',
      nonce: 'n-reused',
    });

    const verdict = guard.evaluate({
      market,
      direction: 'usdcToYes',
      amountInMicro: 100 * USDC_SCALE,
      quoteContext: {
        fetchedSlot: slot - 40,
        fetchedAtMs: nowMs - 25_000,
        reserveFingerprint: 'drifted:reserves',
        nonce: 'n-reused',
      },
      nowMs,
      currentSlot: slot,
    });

    const rules = verdict.violations.map((v) => v.rule);
    assert.equal(verdict.allowed, false);
    assert.ok(rules.includes('QUOTE_FRESHNESS_GUARD'));
    assert.ok(rules.includes('QUOTE_NONCE_REPLAY'));
  });

  it('V6 enforces single-trade cap, rolling 24h budget cap, and cooldown breaker', () => {
    const guard = new PerpShieldPolicyGuard({
      maxSingleTradeUsdc: 300,
      maxDailyUsdc: 500,
      minHedgeCooldownMs: 15_000,
    });
    const market = buildSyntheticMarket({ nowMs, slot, depositUsdc: 25_000 });
    guard.recordExecutedTrade({
      timestampMs: nowMs - 5_000,
      notionalUsdc: 250,
      marketPda: market.marketPda,
      direction: 'usdcToYes',
    });

    const verdict = guard.evaluate({
      market,
      direction: 'usdcToYes',
      amountInMicro: 350 * USDC_SCALE,
      nowMs,
      currentSlot: slot,
    });

    const rules = verdict.violations.map((v) => v.rule);
    assert.equal(verdict.allowed, false);
    assert.ok(rules.includes('SINGLE_TRADE_CAP'));
    assert.ok(rules.includes('DAILY_BUDGET_CAP'));
    assert.ok(rules.includes('COOLDOWN_BREAKER'));
  });

  it('V6 emergency kill-switch immediately halts all trades and resumes cleanly on unfreeze', () => {
    const guard = new PerpShieldPolicyGuard();
    const market = buildSyntheticMarket({ nowMs, slot, depositUsdc: 20_000 });

    guard.freeze('Detected funding-rate flash crash');
    assert.equal(guard.isFrozen(), true);

    const blocked = guard.evaluate({
      market,
      direction: 'usdcToYes',
      amountInMicro: 50 * USDC_SCALE,
      nowMs,
      currentSlot: slot,
    });
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.violations.some((v) => v.rule === 'EMERGENCY_FREEZE'));

    guard.unfreeze();
    assert.equal(guard.isFrozen(), false);
    const resumed = guard.evaluate({
      market,
      direction: 'usdcToYes',
      amountInMicro: 50 * USDC_SCALE,
      nowMs,
      currentSlot: slot,
    });
    assert.equal(resumed.allowed, true);
  });

  it('ages out trades older than 24 hours from rolling spend calculation', () => {
    const guard = new PerpShieldPolicyGuard({ maxDailyUsdc: 500 });
    const market = buildSyntheticMarket({ nowMs, slot });
    guard.recordExecutedTrade({
      timestampMs: nowMs - 90_000_000, // 25h ago
      notionalUsdc: 490,
      marketPda: market.marketPda,
      direction: 'usdcToYes',
    });
    assert.equal(guard.getRollingSpendUsdc(nowMs), 0);
  });
});
