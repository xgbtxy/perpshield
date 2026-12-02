import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BN } from '@anchor-lang/core';
import { PublicKey } from '@solana/web3.js';
import { capitalPhi, phi } from '@pm-amm/sdk';
import {
  DEVNET_MUSDC_MINT,
  USDC_SCALE,
  humanToMicro,
  microToHuman,
} from '../src/config/constants';
import {
  compareFlipVsTwoLegUsdc,
  decodeMarketAccount,
  decodeMarketName64,
  quoteFeeAwareSwap,
} from '../src/pm-amm/client';
import {
  calibrateLZeroFromDeposit,
  compareAmmModels,
  planPerpHedge,
  reservesAtPrice,
} from '../src/pm-amm/lvr';
import { buildSyntheticMarket } from '../src/drill/adversarial-drill';

describe('pm-AMM Math, I80F48 Decoding & LVR Comparator', () => {
  it('converts human USDC <-> 6-dp micro-units safely and rejects invalid inputs', () => {
    assert.equal(humanToMicro(12.345678), 12_345_678);
    assert.equal(microToHuman(50_000_000), 50);
    assert.throws(() => humanToMicro(-1), RangeError);
    assert.throws(() => humanToMicro(Number.NaN), RangeError);
    assert.throws(() => microToHuman(-10), RangeError);
  });

  it('decodes 64-byte null-padded UTF-8 market names cleanly', () => {
    const raw = Array.from(Buffer.from('SOL > $260 Weekly?'));
    while (raw.length < 64) raw.push(0);
    assert.equal(decodeMarketName64(raw), 'SOL > $260 Weekly?');
    assert.equal(decodeMarketName64([]), '');
  });

  it('decodes Q64.64 I80F48 reserves with accrual time scaling preserving spot price', () => {
    const q48 = (n: number): BN => new BN((BigInt(Math.round(n * 1000)) * (1n << 48n) / 1000n).toString());
    const startTs = 1_796_000_000;
    const endTs = startTs + 100_000;
    const l0 = 200_000; // micro / sqrt(s)
    const lEffStart = l0 * Math.sqrt(100_000);
    const { reserveYes, reserveNo } = reservesAtPrice(0.65, lEffStart);
    const nameBytes = Array.from(Buffer.from('BTC > $120k?'));
    while (nameBytes.length < 64) nameBytes.push(0);

    const mockAccount = {
      authority: PublicKey.default,
      marketId: new BN(77),
      collateralMint: DEVNET_MUSDC_MINT,
      yesMint: PublicKey.default,
      noMint: PublicKey.default,
      vault: PublicKey.default,
      startTs: new BN(startTs),
      endTs: new BN(endTs),
      lZero: q48(l0),
      reserveYes: q48(reserveYes),
      reserveNo: q48(reserveNo),
      lastAccrualTs: new BN(startTs),
      cumYesPerShare: new BN(0),
      cumNoPerShare: new BN(0),
      totalYesDistributed: new BN(0),
      totalNoDistributed: new BN(0),
      totalLpShares: new BN(1),
      resolved: false,
      winningSide: 0,
      bump: 255,
      name: nameBytes,
      initialPriceBps: 6500,
      group: PublicKey.default,
      unclaimedExcessYes: new BN(0),
      unclaimedExcessNo: new BN(0),
    };

    // Halfway through market lifetime: L_eff shrinks by 1/sqrt(2), reserves scale identically, price stays 0.65!
    const snap = decodeMarketAccount(DEVNET_MUSDC_MINT, mockAccount, {
      nowSec: startTs + 50_000,
      fetchedSlot: 528_500_000,
    });
    assert.equal(snap.name, 'BTC > $120k?');
    assert.ok(Math.abs(snap.yesPrice - 0.65) < 0.002, `expected ~0.65, got ${snap.yesPrice}`);
    assert.ok(snap.lEffMicro < lEffStart * 0.72 && snap.lEffMicro > lEffStart * 0.69);
  });

  it('deducts exact 2% USDC fee on USDC legs and charges 0% fee on yesToNo / noToYes', () => {
    const market = buildSyntheticMarket({ depositUsdc: 20_000, yesPrice: 0.50 });
    const amountMicro = 100 * USDC_SCALE;

    const buyYes = quoteFeeAwareSwap(market, 'usdcToYes', amountMicro, 100);
    assert.equal(buyYes.feeBps, 200);
    assert.equal(buyYes.feeMicro, 2_000_000);
    assert.equal(buyYes.isZeroFeeFlip, false);
    assert.ok(buyYes.expectedOutputMicro < buyYes.naiveRawOutputMicro);
    assert.ok(buyYes.minOutputMicro < buyYes.expectedOutputMicro);

    const sellYes = quoteFeeAwareSwap(market, 'yesToUsdc', amountMicro, 100);
    assert.equal(sellYes.feeBps, 200);
    assert.ok(sellYes.feeMicro > 0);
    assert.ok(sellYes.expectedOutputMicro < sellYes.naiveRawOutputMicro);

    const flipYesNo = quoteFeeAwareSwap(market, 'yesToNo', amountMicro, 100);
    assert.equal(flipYesNo.feeBps, 0);
    assert.equal(flipYesNo.feeMicro, 0);
    assert.equal(flipYesNo.isZeroFeeFlip, true);
    assert.equal(flipYesNo.expectedOutputMicro, flipYesNo.naiveRawOutputMicro);

    const flipNoYes = quoteFeeAwareSwap(market, 'noToYes', amountMicro, 100);
    assert.equal(flipNoYes.feeBps, 0);
    assert.equal(flipNoYes.feeMicro, 0);
    assert.equal(flipNoYes.isZeroFeeFlip, true);
  });

  it('proves 0%-fee direct flip beats 2-leg USDC round-trip by ~396 bps (~4%)', () => {
    const market = buildSyntheticMarket({ depositUsdc: 25_000, yesPrice: 0.52 });
    const cmp = compareFlipVsTwoLegUsdc(market, 'yes', 200 * USDC_SCALE, 100);
    assert.equal(cmp.directDirection, 'yesToNo');
    assert.deepEqual(cmp.twoLegDirections, ['yesToUsdc', 'usdcToNo']);
    assert.ok(cmp.directOutputMicro > cmp.twoLegOutputMicro);
    assert.ok(cmp.savingsBps >= 350 && cmp.savingsBps <= 450, `expected ~396 bps, got ${cmp.savingsBps}`);
    assert.ok(cmp.feesAvoidedUsdc > 3.5);
  });

  it('proves Paradigm pm-AMM has uniform LVR across P=[0.1..0.9] unlike CPMM and LMSR', () => {
    const summary = compareAmmModels({
      initialDepositUsdc: 10_000,
      durationDays: 7,
      remainingDays: 3.5,
      referenceTradeUsdc: 250,
    });

    assert.ok(summary.pmAmmLvrSpreadPctPts <= 0.01, `expected uniform LVR, got spread ${summary.pmAmmLvrSpreadPctPts}`);
    assert.ok(summary.cpmmLvrSpreadPctPts > 1.0, `expected CPMM non-uniform LVR, got ${summary.cpmmLvrSpreadPctPts}`);
    assert.ok(summary.lmsrLvrSpreadPctPts > 0.5, `expected LMSR non-uniform LVR, got ${summary.lmsrLvrSpreadPctPts}`);
    assert.equal(summary.pmAmmExpectedTerminalWealthUsdc, 5_000);
  });

  it('captures expiry-cliff L_eff(t)=L0*sqrt(T-t) collapse and CRITICAL risk near expiry', () => {
    const summary = compareAmmModels({
      initialDepositUsdc: 10_000,
      durationDays: 7,
      referenceTradeUsdc: 400,
    });
    const first = summary.expiryDecay[0];
    const last = summary.expiryDecay[summary.expiryDecay.length - 1];
    assert.ok(last.lEffUsdc < first.lEffUsdc * 0.1);
    assert.ok(last.pmAmmImpactBps > first.pmAmmImpactBps * 5);
    assert.equal(last.expiryCliffRisk, 'CRITICAL');
    assert.ok(last.cpmmDailyLvrUsdc > last.pmAmmDailyLvrUsdc * 5);
  });

  it('computes accurate perp hedge sizing and Gaussian invariant reserves', () => {
    const l0 = calibrateLZeroFromDeposit(10_000, 7 * 86_400);
    const lEff = l0 * Math.sqrt(3.5 * 86_400);
    const { reserveYes, reserveNo } = reservesAtPrice(0.42, lEff);
    const u = (reserveNo - reserveYes) / lEff;
    const invariantResidual = Math.abs((reserveNo - reserveYes) * capitalPhi(u) + lEff * phi(u) - reserveNo) / lEff;
    assert.ok(invariantResidual < 1e-6, `invariant residual too large: ${invariantResidual}`);

    const plan = planPerpHedge(
      {
        asset: 'SOL-PERP',
        side: 'long',
        notionalUsdc: 10_000,
        leverage: 10,
        entryPrice: 200,
        markPrice: 200,
        liquidationPrice: 184,
        impliedEventProb: 0.40,
        coverageRatio: 0.6,
      },
      { yesPrice: 0.40, lEffUsdc: lEff, remainingSecs: 3.5 * 86_400, durationSecs: 7 * 86_400 },
    );
    assert.equal(plan.marginAtRiskUsdc, 1000);
    assert.equal(plan.targetPayoutUsdc, 600);
    assert.equal(plan.distanceToLiqPct, 8);
    assert.ok(plan.recommendedStakeUsdc > 240 && plan.recommendedStakeUsdc < 250);
  });
});
