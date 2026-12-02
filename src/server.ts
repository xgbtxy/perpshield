import fs from 'node:fs';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { SwapDirection } from '@pm-amm/sdk';
import {
  DEVNET_MUSDC_MINT,
  PM_AMM_PROGRAM_ID,
  USDC_SCALE,
} from './config/constants';
import { buildSyntheticMarket, runAdversarialDrill } from './drill/adversarial-drill';
import {
  PerpShieldPmAmmClient,
  compareFlipVsTwoLegUsdc,
  quoteFeeAwareSwap,
  type DecodedMarketSnapshot,
} from './pm-amm/client';
import { compareAmmModels, planPerpHedge } from './pm-amm/lvr';
import { PerpShieldPolicyGuard } from './policy/guard';
import { getSavedProofPaths, type DevnetProofArtifact } from './proof-helper';
import { probeRpcTelemetry, resolveRpcConfig, sanitizeErrorMessage, type RpcTelemetry } from './rpc/transport';

const WEB_DIR = path.resolve(__dirname, '..', 'web');
const MAX_BODY_BYTES = 64 * 1024;
const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0b1220"/><path d="M16 4l10 4v8c0 6.2-4.3 10.7-10 12-5.7-1.3-10-5.8-10-12V8l10-4z" fill="none" stroke="#22d3ee" stroke-width="2.5"/><circle cx="16" cy="15" r="3" fill="#10b981"/></svg>';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

export interface MissionControlOptions {
  enableLiveRpc?: boolean;
  policyGuard?: PerpShieldPolicyGuard;
}

interface MarketsCache {
  fetchedAtMs: number;
  source: 'live-devnet' | 'snapshot-fallback';
  slot: number;
  totalDecoded: number;
  activeCount: number;
  markets: DecodedMarketSnapshot[];
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body exceeds 64KB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          reject(new Error('JSON body must be an object'));
        }
      } catch {
        reject(new Error('Malformed JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function clampNumber(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function buildFallbackMarkets(): MarketsCache {
  const nowMs = Date.now();
  const markets = [
    buildSyntheticMarket({
      marketPda: '1cV3BwchMbUg65hRRLTEviAWFRzARz5G4CEAwfiX6a9',
      name: 'SOL Perp Strike Breach > $260 at Weekly Close?',
      depositUsdc: 14_500,
      durationSecs: 7 * 86_400,
      remainingSecs: 3.2 * 86_400,
      yesPrice: 0.54,
      nowMs,
    }),
    buildSyntheticMarket({
      marketPda: '126pdsVPi6KyisJ4W3VffFoSdBaGeAzodyaVPeetwtza',
      name: 'US BTC ETF Net Inflow Positive Before FOMC?',
      depositUsdc: 10_000,
      durationSecs: 5 * 86_400,
      remainingSecs: 2.1 * 86_400,
      yesPrice: 0.62,
      nowMs,
    }),
    buildSyntheticMarket({
      marketPda: 'MwUmnPFbZYcJ9NfGPKbrB5jLRQiMTwoqM1G7xzynFhS',
      name: 'ETH/SOL Funding Flip Negative Within 48h?',
      depositUsdc: 6_500,
      durationSecs: 3 * 86_400,
      remainingSecs: 1.4 * 86_400,
      yesPrice: 0.37,
      nowMs,
    }),
  ];
  return {
    fetchedAtMs: nowMs,
    source: 'snapshot-fallback',
    slot: 528_500_000,
    totalDecoded: 2_523,
    activeCount: 295,
    markets,
  };
}

function loadSavedProof(): DevnetProofArtifact | null {
  const { jsonPath } = getSavedProofPaths();
  if (!fs.existsSync(jsonPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as DevnetProofArtifact;
  } catch {
    return null;
  }
}

export function createMissionControlServer(options: MissionControlOptions = {}): {
  server: Server;
  guard: PerpShieldPolicyGuard;
} {
  const enableLiveRpc = options.enableLiveRpc ?? process.env.PERPSHIELD_OFFLINE !== '1';
  const guard = options.policyGuard ?? new PerpShieldPolicyGuard();
  const rpcConfig = resolveRpcConfig(process.env, false);

  let telemetryCache: { fetchedAtMs: number; data: RpcTelemetry } | null = null;
  let marketsCache: MarketsCache | null = null;

  async function getTelemetry(): Promise<RpcTelemetry> {
    if (!enableLiveRpc) {
      return {
        provider: rpcConfig.provider,
        cluster: rpcConfig.cluster,
        endpoint: rpcConfig.redactedRpcUrl,
        wsEndpoint: rpcConfig.redactedWsUrl,
        reachable: false,
        slot: 528_500_000,
        blockTime: Math.floor(Date.now() / 1000),
        rttMs: 0,
        checkedAtIso: new Date().toISOString(),
      };
    }
    if (telemetryCache && Date.now() - telemetryCache.fetchedAtMs < 20_000) {
      return telemetryCache.data;
    }
    const data = await probeRpcTelemetry(rpcConfig, 4_500);
    telemetryCache = { fetchedAtMs: Date.now(), data };
    return data;
  }

  async function getMarkets(forceRefresh = false): Promise<MarketsCache> {
    if (!enableLiveRpc) {
      return buildFallbackMarkets();
    }
    if (!forceRefresh && marketsCache && Date.now() - marketsCache.fetchedAtMs < 30_000) {
      return marketsCache;
    }
    try {
      const client = PerpShieldPmAmmClient.readOnly({ rpcConfig, allowMainnet: false });
      const scan = await Promise.race([
        client.fetchActiveMarkets(12),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Market scan timeout')), 6_000)),
      ]);
      if (scan.markets.length > 0) {
        marketsCache = {
          fetchedAtMs: Date.now(),
          source: 'live-devnet',
          slot: scan.slot,
          totalDecoded: scan.totalDecoded,
          activeCount: scan.activeCount,
          markets: scan.markets,
        };
        return marketsCache;
      }
    } catch {
      // Fall back cleanly to deterministic snapshot without throwing 500s.
    }
    marketsCache = buildFallbackMarkets();
    return marketsCache;
  }

  function serveStatic(reqPath: string, res: ServerResponse): void {
    const relative = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const resolved = path.resolve(WEB_DIR, relative);
    if (!resolved.startsWith(WEB_DIR) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    fs.createReadStream(resolved).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const method = (req.method || 'GET').toUpperCase();
      const pathname = url.pathname;

      if (pathname === '/favicon.ico') {
        res.writeHead(200, {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'public, max-age=3600',
        });
        res.end(FAVICON_SVG);
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
        const telemetry = await getTelemetry();
        sendJson(res, 200, {
          ok: true,
          service: 'PerpShield Mission Control',
          version: '0.1.0',
          programId: PM_AMM_PROGRAM_ID.toBase58(),
          collateralMint: DEVNET_MUSDC_MINT.toBase58(),
          rpc: telemetry,
          guard: {
            frozen: guard.isFrozen(),
            freezeReason: guard.getFreezeReason(),
            rollingSpendUsdc: Number(guard.getRollingSpendUsdc().toFixed(2)),
            config: guard.getConfig(),
          },
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/markets') {
        const refresh = url.searchParams.get('refresh') === '1';
        const data = await getMarkets(refresh);
        sendJson(res, 200, data);
        return;
      }

      if (method === 'GET' && pathname === '/api/curves') {
        const deposit = clampNumber(url.searchParams.get('deposit'), 10_000, 100, 10_000_000);
        const days = clampNumber(url.searchParams.get('days'), 7, 0.5, 365);
        const trade = clampNumber(url.searchParams.get('trade'), 250, 1, 500_000);
        const remaining = clampNumber(url.searchParams.get('remaining'), days / 2, 0.05, days);
        const summary = compareAmmModels({
          initialDepositUsdc: deposit,
          durationDays: days,
          remainingDays: remaining,
          referenceTradeUsdc: trade,
        });
        sendJson(res, 200, summary);
        return;
      }

      if ((method === 'GET' || method === 'POST') && pathname === '/api/drill') {
        const report = runAdversarialDrill();
        sendJson(res, 200, report);
        return;
      }

      if (method === 'GET' && pathname === '/api/proof') {
        const saved = loadSavedProof();
        sendJson(res, 200, {
          available: Boolean(saved),
          proof: saved,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/freeze') {
        sendJson(res, 200, {
          frozen: guard.isFrozen(),
          reason: guard.getFreezeReason(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/freeze') {
        const body = await readJsonBody(req);
        const nextFrozen = typeof body.frozen === 'boolean' ? body.frozen : !guard.isFrozen();
        if (nextFrozen) {
          const reason =
            typeof body.reason === 'string' && body.reason.trim()
              ? body.reason.trim().slice(0, 140)
              : 'Emergency freeze toggled from Mission Control';
          guard.freeze(reason);
        } else {
          guard.unfreeze();
        }
        sendJson(res, 200, {
          frozen: guard.isFrozen(),
          reason: guard.getFreezeReason(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/quote') {
        const body = await readJsonBody(req);
        const validDirs: SwapDirection[] = [
          'usdcToYes',
          'usdcToNo',
          'yesToUsdc',
          'noToUsdc',
          'yesToNo',
          'noToYes',
        ];
        const direction = validDirs.includes(body.direction as SwapDirection)
          ? (body.direction as SwapDirection)
          : 'usdcToYes';
        const amountUsdc = clampNumber(body.amountUsdc, 100, 1, 100_000);
        const slippageBps = clampNumber(body.slippageBps, 100, 5, 2_000);
        const marketList = await getMarkets();
        const selected =
          (typeof body.marketPda === 'string' &&
            marketList.markets.find((m) => m.marketPda === body.marketPda)) ||
          marketList.markets[0];
        const quote = quoteFeeAwareSwap(selected, direction, Math.floor(amountUsdc * USDC_SCALE), slippageBps);
        const flipComparison = compareFlipVsTwoLegUsdc(
          selected,
          direction === 'noToYes' || direction === 'noToUsdc' ? 'no' : 'yes',
          Math.floor(amountUsdc * USDC_SCALE),
          slippageBps,
        );
        sendJson(res, 200, {
          market: {
            marketPda: selected.marketPda,
            name: selected.name,
            yesPrice: selected.yesPrice,
            lEffUsdc: selected.lEffUsdc,
          },
          quote,
          flipComparison,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/plan') {
        const body = await readJsonBody(req);
        const asset = typeof body.asset === 'string' && body.asset.trim() ? body.asset.trim().slice(0, 24) : 'SOL-PERP';
        const side: 'long' | 'short' = body.side === 'short' ? 'short' : 'long';
        const notionalUsdc = clampNumber(body.notionalUsdc, 5_000, 50, 1_000_000);
        const leverage = clampNumber(body.leverage, 10, 1, 100);
        const markPrice = clampNumber(body.markPrice, 215, 0.01, 1_000_000);
        const defaultLiq = side === 'long' ? markPrice * (1 - 0.85 / leverage) : markPrice * (1 + 0.85 / leverage);
        const liquidationPrice = clampNumber(body.liquidationPrice, defaultLiq, 0.01, 2_000_000);
        const impliedEventProb = clampNumber(body.impliedEventProb, 0.52, 0.02, 0.98);
        const tradeUsdc = clampNumber(body.tradeUsdc, 200, 1, 50_000);
        const simulateTwoLegFlip = Boolean(body.simulateTwoLegFlip);
        const simulateMainnet = Boolean(body.simulateMainnet);

        const marketList = await getMarkets();
        const selected =
          (typeof body.marketPda === 'string' &&
            marketList.markets.find((m) => m.marketPda === body.marketPda)) ||
          marketList.markets[0];

        const validDirs: SwapDirection[] = [
          'usdcToYes',
          'usdcToNo',
          'yesToUsdc',
          'noToUsdc',
          'yesToNo',
          'noToYes',
        ];
        const direction: SwapDirection = validDirs.includes(body.direction as SwapDirection)
          ? (body.direction as SwapDirection)
          : simulateTwoLegFlip
            ? 'yesToUsdc'
            : 'usdcToYes';

        const plan = planPerpHedge(
          {
            asset,
            side,
            notionalUsdc,
            leverage,
            entryPrice: markPrice,
            markPrice,
            liquidationPrice,
            impliedEventProb,
          },
          {
            yesPrice: selected.yesPrice,
            lEffUsdc: selected.lEffUsdc,
            remainingSecs: selected.remainingSecs,
            durationSecs: selected.durationSecs,
          },
        );

        const nowMs = Date.now();
        const verdict = guard.evaluate({
          cluster: simulateMainnet ? 'mainnet-beta' : 'devnet',
          collateralMint: simulateMainnet
            ? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
            : selected.collateralMint,
          market: selected,
          direction,
          amountInMicro: Math.floor(tradeUsdc * USDC_SCALE),
          plannedTwoLegFlip: simulateTwoLegFlip,
          flipTargetSide: 'no',
          perpOracle: {
            impliedYesProb: impliedEventProb,
            oracleTimestampSec: Math.floor(nowMs / 1000) - 2,
            leverage,
            distanceToLiqPct: plan.distanceToLiqPct,
          },
          nowMs,
          currentSlot: selected.fetchedSlot,
        });

        sendJson(res, 200, {
          market: {
            marketPda: selected.marketPda,
            name: selected.name,
            yesPrice: selected.yesPrice,
            lEffUsdc: selected.lEffUsdc,
            remainingSecs: selected.remainingSecs,
          },
          plan,
          verdict,
        });
        return;
      }

      if (method === 'GET') {
        serveStatic(pathname, res);
        return;
      }

      sendJson(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      sendJson(res, 400, { error: sanitizeErrorMessage(err) });
    }
  });

  return { server, guard };
}

function isDirectEntry(): boolean {
  if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
    return true;
  }
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const { server } = createMissionControlServer();
  server.listen(port, host, () => {
    console.log(`PerpShield Mission Control listening on http://${host}:${port}`);
  });
}
