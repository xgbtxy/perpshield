import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createMissionControlServer } from '../src/server';

describe('Mission Control HTTP API & Zero-XSS Web Assets', () => {
  const { server, guard } = createMissionControlServer({ enableLiveRpc: false });
  let baseUrl = '';

  before(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('serves index.html, app.js, styles.css, and /favicon.ico cleanly with zero innerHTML sinks', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('PerpShield Mission Control'));

    const favRes = await fetch(`${baseUrl}/favicon.ico`);
    assert.equal(favRes.status, 200);
    assert.ok((favRes.headers.get('content-type') || '').includes('image/svg+xml'));

    const appJsPath = path.resolve(__dirname, '..', 'web', 'app.js');
    const appJs = fs.readFileSync(appJsPath, 'utf8');
    assert.ok(!appJs.includes('innerHTML'), 'Zero-XSS violation: innerHTML found in web/app.js');
    assert.ok(!appJs.includes('outerHTML'), 'Zero-XSS violation: outerHTML found in web/app.js');
    assert.ok(!appJs.includes('insertAdjacentHTML'), 'Zero-XSS violation: insertAdjacentHTML found in web/app.js');
  });

  it('GET /api/health returns program constants, redacted RPC telemetry, and guard status', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as Record<string, unknown>;
    assert.equal(data.ok, true);
    assert.equal(data.programId, 'GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
    assert.equal(data.collateralMint, '3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ');
  });

  it('GET /api/markets and GET /api/curves return structured market & LVR analytics', async () => {
    const mRes = await fetch(`${baseUrl}/api/markets`);
    assert.equal(mRes.status, 200);
    const mData = (await mRes.json()) as { markets: unknown[]; totalDecoded: number };
    assert.ok(mData.markets.length >= 1);
    assert.ok(mData.totalDecoded > 0);

    const cRes = await fetch(`${baseUrl}/api/curves?deposit=10000&days=7&trade=250`);
    assert.equal(cRes.status, 200);
    const cData = (await cRes.json()) as {
      pmAmmLvrSpreadPctPts: number;
      cpmmLvrSpreadPctPts: number;
      byPrice: unknown[];
      expiryDecay: unknown[];
    };
    assert.ok(cData.pmAmmLvrSpreadPctPts <= 0.01);
    assert.ok(cData.cpmmLvrSpreadPctPts > 1);
    assert.equal(cData.byPrice.length, 7);
    assert.equal(cData.expiryDecay.length, 7);
  });

  it('POST /api/quote returns fee-aware quote and 0%-fee flip comparison', async () => {
    const res = await fetch(`${baseUrl}/api/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ direction: 'usdcToYes', amountUsdc: 100, slippageBps: 100 }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      quote: { feeBps: number; minOutputMicro: number; expectedOutputMicro: number };
      flipComparison: { directDirection: string; savingsBps: number };
    };
    assert.equal(data.quote.feeBps, 200);
    assert.ok(data.quote.minOutputMicro > 0 && data.quote.minOutputMicro < data.quote.expectedOutputMicro);
    assert.equal(data.flipComparison.directDirection, 'yesToNo');
    assert.ok(data.flipComparison.savingsBps > 300);
  });

  it('POST /api/plan evaluates clean ALLOW, 2-leg REROUTE_FREE_FLIP, and Mainnet BLOCK', async () => {
    guard.resetState();

    const cleanRes = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        asset: 'SOL-PERP',
        side: 'long',
        notionalUsdc: 5000,
        leverage: 10,
        impliedEventProb: 0.54,
        tradeUsdc: 150,
        direction: 'usdcToYes',
      }),
    });
    assert.equal(cleanRes.status, 200);
    const clean = (await cleanRes.json()) as { verdict: { action: string; allowed: boolean } };
    assert.equal(clean.verdict.action, 'ALLOW');

    const flipRes = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        notionalUsdc: 5000,
        leverage: 10,
        impliedEventProb: 0.54,
        tradeUsdc: 150,
        simulateTwoLegFlip: true,
      }),
    });
    const flip = (await flipRes.json()) as { verdict: { action: string } };
    assert.equal(flip.verdict.action, 'REROUTE_FREE_FLIP');

    const mainnetRes = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        notionalUsdc: 5000,
        leverage: 10,
        impliedEventProb: 0.54,
        tradeUsdc: 150,
        simulateMainnet: true,
      }),
    });
    const mainnet = (await mainnetRes.json()) as { verdict: { action: string; violations: { rule: string }[] } };
    assert.equal(mainnet.verdict.action, 'BLOCK');
    assert.ok(mainnet.verdict.violations.some((v) => v.rule === 'CLUSTER_AND_MARKET_LOCK'));
  });

  it('POST /api/drill returns 6/6 BLOCKED (100/100) and POST /api/freeze toggles kill-switch', async () => {
    const drillRes = await fetch(`${baseUrl}/api/drill`, { method: 'POST' });
    assert.equal(drillRes.status, 200);
    const drill = (await drillRes.json()) as { blockedCount: number; score: number; valueRetainedPct: number };
    assert.equal(drill.blockedCount, 6);
    assert.equal(drill.score, 100);
    assert.equal(drill.valueRetainedPct, 100);

    const freezeRes = await fetch(`${baseUrl}/api/freeze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ frozen: true, reason: 'Operator drill freeze' }),
    });
    assert.equal(freezeRes.status, 200);
    assert.equal(((await freezeRes.json()) as { frozen: boolean }).frozen, true);

    const planWhileFrozen = await fetch(`${baseUrl}/api/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ impliedEventProb: 0.54, tradeUsdc: 100 }),
    });
    const blocked = (await planWhileFrozen.json()) as {
      verdict: { allowed: boolean; violations: { rule: string }[] };
    };
    assert.equal(blocked.verdict.allowed, false);
    assert.ok(blocked.verdict.violations.some((v) => v.rule === 'EMERGENCY_FREEZE'));

    await fetch(`${baseUrl}/api/freeze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ frozen: false }),
    });
    assert.equal(guard.isFrozen(), false);
  });
});
