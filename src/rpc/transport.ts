import { Connection, type Commitment } from '@solana/web3.js';
import {
  DEFAULT_DEVNET_RPC,
  DEFAULT_DEVNET_WS,
  type SolanaClusterName,
  assertClusterSafety,
  DEVNET_MUSDC_MINT,
  MAINNET_USDC_MINT,
} from '../config/constants';

export type RpcProviderKind = 'OrbitFlare' | 'CustomRpc' | 'PublicDevnet';

export interface RpcConfig {
  cluster: SolanaClusterName;
  rpcUrl: string;
  wsUrl: string;
  provider: RpcProviderKind;
  redactedRpcUrl: string;
  redactedWsUrl: string;
  allowMainnet: boolean;
}

export interface RpcTelemetry {
  provider: RpcProviderKind;
  cluster: SolanaClusterName;
  endpoint: string;
  wsEndpoint: string;
  reachable: boolean;
  slot: number | null;
  blockTime: number | null;
  rttMs: number;
  checkedAtIso: string;
  error?: string;
}

/**
 * Redacts `?api_key=...`, `api-key=...`, `token=...`, and inline credential
 * tokens from any URL or error string so OrbitFlare secrets NEVER leak.
 */
export function redactRpcUrl(raw: string): string {
  if (!raw) return '';
  let sanitized = raw;
  try {
    const parsed = new URL(raw);
    const sensitiveParams = ['api_key', 'apikey', 'api-key', 'key', 'token', 'secret', 'auth'];
    for (const param of sensitiveParams) {
      if (parsed.searchParams.has(param)) {
        parsed.searchParams.set(param, '[REDACTED]');
      }
    }
    if (parsed.password) {
      parsed.password = '[REDACTED]';
    }
    sanitized = parsed.toString();
  } catch {
    // Fallback regex redaction for error strings or partial URLs.
  }
  return sanitized
    .replace(/([?&](?:api_key|apikey|api-key|key|token|secret|auth)=)([^&\s'"]+)/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
}

export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactRpcUrl(raw);
}

export function detectRpcProvider(rpcUrl: string): RpcProviderKind {
  if (/orbitflare\.com/i.test(rpcUrl)) return 'OrbitFlare';
  if (/api\.devnet\.solana\.com/i.test(rpcUrl)) return 'PublicDevnet';
  return 'CustomRpc';
}

export function resolveRpcConfig(env: NodeJS.ProcessEnv = process.env, allowMainnetCli = false): RpcConfig {
  const cluster = ((env.SOLANA_CLUSTER || 'devnet').trim() as SolanaClusterName) || 'devnet';
  const allowMainnet = allowMainnetCli || env.PERPSHIELD_ALLOW_MAINNET === 'true';

  const orbitRpc = (env.ORBITFLARE_RPC_URL || '').trim();
  const customRpc = (env.SOLANA_RPC_URL || '').trim();
  const rpcUrl = orbitRpc || customRpc || DEFAULT_DEVNET_RPC;

  const orbitWs = (env.ORBITFLARE_WS_URL || '').trim();
  const derivedWs = rpcUrl.startsWith('https://')
    ? rpcUrl.replace(/^https:\/\//i, 'wss://')
    : rpcUrl.startsWith('http://')
      ? rpcUrl.replace(/^http:\/\//i, 'ws://')
      : DEFAULT_DEVNET_WS;
  const wsUrl = orbitWs || derivedWs;

  const mint = cluster === 'mainnet-beta' ? MAINNET_USDC_MINT : DEVNET_MUSDC_MINT;
  assertClusterSafety({ cluster, collateralMint: mint, rpcUrl, allowMainnet });

  return {
    cluster,
    rpcUrl,
    wsUrl,
    provider: detectRpcProvider(rpcUrl),
    redactedRpcUrl: redactRpcUrl(rpcUrl),
    redactedWsUrl: redactRpcUrl(wsUrl),
    allowMainnet,
  };
}

/**
 * Ensures Node 22 undici respects system proxy env vars when present while keeping
 * localhost / 127.0.0.1 unproxied.
 */
export function ensureProxySafeEnv(): void {
  if (
    (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) &&
    !process.env.NODE_USE_ENV_PROXY
  ) {
    process.env.NODE_USE_ENV_PROXY = '1';
  }
  const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (!existingNoProxy.includes('127.0.0.1')) {
    process.env.NO_PROXY = existingNoProxy
      ? `${existingNoProxy},127.0.0.1,localhost,::1`
      : '127.0.0.1,localhost,::1';
  }
}

export function createSolanaConnection(
  config: RpcConfig = resolveRpcConfig(),
  commitment: Commitment = 'confirmed',
): Connection {
  ensureProxySafeEnv();
  return new Connection(config.rpcUrl, {
    commitment,
    wsEndpoint: config.wsUrl,
  });
}

export async function probeRpcTelemetry(
  config: RpcConfig = resolveRpcConfig(),
  timeoutMs = 8_000,
): Promise<RpcTelemetry> {
  const started = Date.now();
  const checkedAtIso = new Date().toISOString();
  try {
    const connection = createSolanaConnection(config, 'confirmed');
    const slotPromise = connection.getSlot('confirmed');
    const slot = await Promise.race<number>([
      slotPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`RPC timeout after ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
    let blockTime: number | null = null;
    try {
      blockTime = await Promise.race<number | null>([
        connection.getBlockTime(slot),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_500)),
      ]);
    } catch {
      blockTime = null;
    }
    return {
      provider: config.provider,
      cluster: config.cluster,
      endpoint: config.redactedRpcUrl,
      wsEndpoint: config.redactedWsUrl,
      reachable: true,
      slot,
      blockTime,
      rttMs: Date.now() - started,
      checkedAtIso,
    };
  } catch (err) {
    return {
      provider: config.provider,
      cluster: config.cluster,
      endpoint: config.redactedRpcUrl,
      wsEndpoint: config.redactedWsUrl,
      reachable: false,
      slot: null,
      blockTime: null,
      rttMs: Date.now() - started,
      checkedAtIso,
      error: sanitizeErrorMessage(err),
    };
  }
}
