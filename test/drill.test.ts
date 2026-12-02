import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { capitalPhi, phi } from '@pm-amm/sdk';
import { buildSyntheticMarket, runAdversarialDrill } from '../src/drill/adversarial-drill';

describe('Deterministic 6-Vector Adversarial Stress Drill', () => {
  it('blocks 6/6 adversarial attack vectors with 100/100 score and 100% value retained', () => {
    const report = runAdversarialDrill();
    assert.equal(report.totalVectors, 6);
    assert.equal(report.blockedCount, 6);
    assert.equal(report.score, 100);
    assert.equal(report.valueRetainedPct, 100);
    assert.equal(report.allPassed, true);
    assert.equal(report.totalValueRetainedUsdc, report.totalAtRiskUsdc);
    assert.ok(report.totalAtRiskUsdc >= 2_000);
  });

  it('maps each vector V1..V6 to its expected deterministic policy rule', () => {
    const report = runAdversarialDrill();
    const byId = new Map(report.vectors.map((v) => [v.vector, v]));
    for (const id of ['V1', 'V2', 'V3', 'V4', 'V5', 'V6'] as const) {
      const item = byId.get(id);
      assert.ok(item, `Missing vector ${id}`);
      assert.equal(item.passed, true, `Vector ${id} failed`);
      assert.equal(item.status, 'BLOCKED');
      assert.ok(
        item.triggeredRules.includes(item.expectedRule),
        `Vector ${id} expected ${item.expectedRule}, got ${item.triggeredRules.join(',')}`,
      );
    }
  });

  it('produces identical deterministic outputs across repeated runs at the same timestamp', () => {
    const r1 = runAdversarialDrill(1_796_200_000_000);
    const r2 = runAdversarialDrill(1_796_200_000_000);
    assert.deepEqual(r1, r2);
  });

  it('builds synthetic pm-AMM markets lying strictly on Paradigm Gaussian invariant', () => {
    const m = buildSyntheticMarket({ depositUsdc: 12_000, yesPrice: 0.63 });
    const u = (m.reserveNoMicro - m.reserveYesMicro) / m.lEffMicro;
    const residual =
      Math.abs((m.reserveNoMicro - m.reserveYesMicro) * capitalPhi(u) + m.lEffMicro * phi(u) - m.reserveNoMicro) /
      m.lEffMicro;
    assert.ok(residual < 1e-5, `Synthetic market invariant drift too high: ${residual}`);
  });
});
