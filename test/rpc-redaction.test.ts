import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectRpcProvider,
  redactRpcUrl,
  resolveRpcConfig,
  sanitizeErrorMessage,
} from '../src/rpc/transport';

describe('OrbitFlare RPC Key Redaction & Cluster Safety Lock', () => {
  it('redacts OrbitFlare ?api_key=, token=, password, and Bearer secrets completely', () => {
    const secret = 'of_live_9876543210SECRETKEY';
    const httpUrl = `https://ny.rpc.orbitflare.com/?api_key=${secret}&commitment=confirmed`;
    const wsUrl = `wss://ny.rpc.orbitflare.com/?api_key=${secret}`;

    const redactedHttp = redactRpcUrl(httpUrl);
    const redactedWs = redactRpcUrl(wsUrl);

    assert.ok(!redactedHttp.includes(secret), 'HTTP URL leaked OrbitFlare api_key');
    assert.ok(!redactedWs.includes(secret), 'WS URL leaked OrbitFlare api_key');
    assert.ok(redactedHttp.includes('REDACTED'));
    assert.ok(redactedWs.includes('REDACTED'));

    const bearerMsg = sanitizeErrorMessage(new Error(`401 Unauthorized Bearer eyJhbGciOi.secret.sig on ${httpUrl}`));
    assert.ok(!bearerMsg.includes(secret));
    assert.ok(!bearerMsg.includes('eyJhbGciOi.secret.sig'));
  });

  it('detects OrbitFlare provider and exposes only redacted endpoints in RpcConfig', () => {
    const secret = 'orbit_super_secret_key_xyz';
    const cfg = resolveRpcConfig({
      SOLANA_CLUSTER: 'devnet',
      ORBITFLARE_RPC_URL: `https://fra.rpc.orbitflare.com?api_key=${secret}`,
      ORBITFLARE_WS_URL: `wss://fra.rpc.orbitflare.com?api_key=${secret}`,
    });

    assert.equal(cfg.provider, 'OrbitFlare');
    assert.equal(cfg.cluster, 'devnet');
    assert.ok(!cfg.redactedRpcUrl.includes(secret));
    assert.ok(!cfg.redactedWsUrl.includes(secret));
  });

  it('falls back gracefully to PublicDevnet when OrbitFlare env vars are unset', () => {
    const cfg = resolveRpcConfig({ SOLANA_CLUSTER: 'devnet' });
    assert.equal(cfg.provider, 'PublicDevnet');
    assert.equal(cfg.redactedRpcUrl, 'https://api.devnet.solana.com/');
    assert.equal(detectRpcProvider('https://api.devnet.solana.com'), 'PublicDevnet');
    assert.equal(detectRpcProvider('https://sg.rpc.orbitflare.com?api_key=abc'), 'OrbitFlare');
  });

  it('hard-blocks mainnet-beta cluster or mainnet RPC URL unless allowMainnet is set', () => {
    assert.throws(
      () =>
        resolveRpcConfig({
          SOLANA_CLUSTER: 'mainnet-beta',
          SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com',
        }),
      /MainnetSafetyLock/,
    );

    assert.throws(
      () =>
        resolveRpcConfig({
          SOLANA_CLUSTER: 'devnet',
          SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com',
        }),
      /MainnetSafetyLock/,
    );

    const optIn = resolveRpcConfig(
      {
        SOLANA_CLUSTER: 'mainnet-beta',
        SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com',
      },
      true,
    );
    assert.equal(optIn.cluster, 'mainnet-beta');
    assert.equal(optIn.allowMainnet, true);
  });
});
