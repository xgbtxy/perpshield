import { AnchorProvider, BN, Wallet } from '@anchor-lang/core';
import {
  PmAmmClient,
  SWAP_FEE_BPS,
  capitalPhi,
  decodeName,
  estimateSwapOutput,
  expectedDailyLvr,
  i80f48ToNumber,
  mapAnchorError,
  phi,
  poolValue,
  priceFromReserves,
  type MarketAccount,
  type SwapDirection,
} from '@pm-amm/sdk';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import {
  BPS_DENOMINATOR,
  DEVNET_FAUCET_URL,
  DEVNET_MUSDC_MINT,
  MAINNET_USDC_MINT,
  MARKET_ACCOUNT_DATA_SIZE,
  PM_AMM_PROGRAM_ID,
  USDC_SCALE,
  type SolanaClusterName,
  assertClusterSafety,
  solscanAccountLink,
} from '../config/constants';
import { createSolanaConnection, ensureProxySafeEnv, resolveRpcConfig, sanitizeErrorMessage, type RpcConfig } from '../rpc/transport';

export interface DecodedMarketSnapshot {
  marketPda: string;
  marketId: string;
  name: string;
  authority: string;
  collateralMint: string;
  yesMint: string;
  noMint: string;
  startTs: number;
  endTs: number;
  lastAccrualTs: number;
  remainingSecs: number;
  durationSecs: number;
  resolved: boolean;
  winningSide: number;
  initialPriceBps: number;
  /** Reserves scaled to current timestamp (matching on-chain pre-swap accrual), in micro-units. */
  reserveYesMicro: number;
  reserveNoMicro: number;
  /** Raw I80F48 lZero decoded as float (micro-units / sqrt(s)). */
  lZeroMicro: number;
  /** Effective liquidity L_eff(now) = lZero * sqrt(T - now), in micro-units. */
  lEffMicro: number;
  /** Effective liquidity in human USDC scale (lEffMicro / 1e6). */
  lEffUsdc: number;
  /** Spot YES probability in [0, 1]. */
  yesPrice: number;
  /** Spot NO probability in [0, 1]. */
  noPrice: number;
  /** Current pool value V(P) in human USDC. */
  poolValueUsdc: number;
  /** Expected daily LVR in human USDC/day. */
  expectedDailyLvrUsdc: number;
  /** Snapshot metadata for V5 quote freshness checks. */
  fetchedSlot: number;
  fetchedAtMs: number;
  reserveFingerprint: string;
  solscanUrl: string;
}

export interface FeeAwareSwapQuote {
  marketPda: string;
  direction: SwapDirection;
  amountInMicro: number;
  amountInHuman: number;
  feeBps: number;
  feeMicro: number;
  feeUsdc: number;
  /** Fee-unaware raw estimate (demonstrates what naive agents get wrong on USDC legs). */
  naiveRawOutputMicro: number;
  /** Accurate expected net output after protocol 2% fee (0% on yesToNo/noToYes). */
  expectedOutputMicro: number;
  expectedOutputHuman: number;
  /** Safe minOutputMicro after protocol fee + slippageBps tolerance. */
  minOutputMicro: number;
  slippageBps: number;
  priceBefore: number;
  priceAfter: number;
  priceImpactBps: number;
  effectivePrice: number;
  isZeroFeeFlip: boolean;
  fetchedSlot: number;
  fetchedAtMs: number;
  reserveFingerprint: string;
}

export interface FaucetClaimResult {
  ok: boolean;
  wallet: string;
  signature?: string;
  amountUsdc: number;
  sol: number;
  solSkipped?: string;
  retryAfterSecs?: number;
  httpStatus: number;
  error?: string;
}

export function decodeMarketName64(nameBytes: number[] | Uint8Array | undefined): string {
  if (!nameBytes || nameBytes.length === 0) return '';
  if (Array.isArray(nameBytes)) {
    const decoded = decodeName(nameBytes);
    if (decoded) return decoded;
  }
  return Buffer.from(nameBytes).toString('utf8').replace(/\0+$/g, '').trim();
}

export function isUsdcLegDirection(direction: SwapDirection): boolean {
  return (
    direction === 'usdcToYes' ||
    direction === 'usdcToNo' ||
    direction === 'yesToUsdc' ||
    direction === 'noToUsdc'
  );
}

export function isZeroFeeFlipDirection(direction: SwapDirection): boolean {
  return direction === 'yesToNo' || direction === 'noToYes';
}

export function feeBpsForDirection(direction: SwapDirection): number {
  return isUsdcLegDirection(direction) ? SWAP_FEE_BPS : 0;
}

function findXFromY(yTarget: number, lEff: number): number {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const yMid = lEff * (mid * capitalPhi(mid) + phi(mid));
    if (yMid < yTarget) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * capitalPhi(u) + phi(u) - u);
}

function findYFromX(xTarget: number, lEff: number): number {
  let lo = -6;
  let hi = 6;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    const xMid = lEff * (mid * capitalPhi(mid) + phi(mid) - mid);
    if (xMid > xTarget) lo = mid;
    else hi = mid;
  }
  const u = (lo + hi) / 2;
  return lEff * (u * capitalPhi(u) + phi(u));
}

export function computeReserveFingerprint(
  marketPda: string,
  reserveYesMicro: number,
  reserveNoMicro: number,
  lEffMicro: number,
): string {
  return `${marketPda}:${Math.round(reserveYesMicro)}:${Math.round(reserveNoMicro)}:${Math.round(lEffMicro)}`;
}

/**
 * Decodes an Anchor MarketAccount into an accrual-synchronized snapshot.
 * Scales on-chain reserves by sqrt((endTs - now) / (endTs - lastAccrualTs))
 * to match the exact pre-swap accrual behavior of the Anchor program.
 */
export function decodeMarketAccount(
  marketPda: PublicKey | string,
  account: MarketAccount,
  opts: {
    nowSec?: number;
    fetchedSlot?: number;
    fetchedAtMs?: number;
    cluster?: SolanaClusterName;
  } = {},
): DecodedMarketSnapshot {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const fetchedAtMs = opts.fetchedAtMs ?? Date.now();
  const fetchedSlot = opts.fetchedSlot ?? 0;
  const cluster = opts.cluster ?? 'devnet';
  const pdaStr = typeof marketPda === 'string' ? marketPda : marketPda.toBase58();

  const startTs = account.startTs.toNumber();
  const endTs = account.endTs.toNumber();
  const lastAccrualTs = account.lastAccrualTs.toNumber();
  const durationSecs = Math.max(1, endTs - startTs);
  const remainingSecs = Math.max(0, endTs - nowSec);
  const remAtAccrual = Math.max(1, endTs - lastAccrualTs);

  const rawYesMicro = i80f48ToNumber(account.reserveYes);
  const rawNoMicro = i80f48ToNumber(account.reserveNo);
  const lZeroMicro = i80f48ToNumber(account.lZero);

  const effectiveRem = Math.max(1, remainingSecs);
  const accrualScale = remainingSecs > 0 ? Math.sqrt(effectiveRem / remAtAccrual) : 0;
  const reserveYesMicro = rawYesMicro * accrualScale;
  const reserveNoMicro = rawNoMicro * accrualScale;
  const lEffMicro = remainingSecs > 0 ? lZeroMicro * Math.sqrt(remainingSecs) : 0;
  const lEffUsdc = lEffMicro / USDC_SCALE;

  const lEffAtAccrual = lZeroMicro * Math.sqrt(remAtAccrual);
  const yesPrice =
    lEffMicro > 0
      ? priceFromReserves(reserveYesMicro, reserveNoMicro, lEffMicro)
      : lEffAtAccrual > 0
        ? priceFromReserves(rawYesMicro, rawNoMicro, lEffAtAccrual)
        : 0.5;
  const clampedYesPrice = Math.min(0.9999, Math.max(0.0001, yesPrice));
  const poolValueUsdc = lEffUsdc > 0 ? poolValue(clampedYesPrice, lEffUsdc) : 0;
  const dailyLvrUsdc =
    lEffUsdc > 0 && remainingSecs > 0 ? expectedDailyLvr(clampedYesPrice, lEffUsdc, remainingSecs) : 0;

  return {
    marketPda: pdaStr,
    marketId: account.marketId.toString(),
    name: decodeMarketName64(account.name),
    authority: account.authority.toBase58(),
    collateralMint: account.collateralMint.toBase58(),
    yesMint: account.yesMint.toBase58(),
    noMint: account.noMint.toBase58(),
    startTs,
    endTs,
    lastAccrualTs,
    remainingSecs,
    durationSecs,
    resolved: Boolean(account.resolved),
    winningSide: account.winningSide,
    initialPriceBps: account.initialPriceBps,
    reserveYesMicro,
    reserveNoMicro,
    lZeroMicro,
    lEffMicro,
    lEffUsdc,
    yesPrice: clampedYesPrice,
    noPrice: 1 - clampedYesPrice,
    poolValueUsdc,
    expectedDailyLvrUsdc: dailyLvrUsdc,
    fetchedSlot,
    fetchedAtMs,
    reserveFingerprint: computeReserveFingerprint(pdaStr, reserveYesMicro, reserveNoMicro, lEffMicro),
    solscanUrl: solscanAccountLink(pdaStr, cluster),
  };
}

/**
 * Computes an exact fee-aware pm-AMM swap quote across all 6 directions:
 * - usdcToYes / usdcToNo: 2% fee deducted off USDC input BEFORE the Gaussian curve.
 * - yesToUsdc / noToUsdc: 2% fee deducted off curve USDC output AFTER solving the invariant.
 * - yesToNo / noToYes: 0% fee pure reserve swap along the Gaussian invariant.
 */
export function quoteFeeAwareSwap(
  market: Pick<
    DecodedMarketSnapshot,
    | 'marketPda'
    | 'reserveYesMicro'
    | 'reserveNoMicro'
    | 'lEffMicro'
    | 'fetchedSlot'
    | 'fetchedAtMs'
    | 'reserveFingerprint'
  >,
  direction: SwapDirection,
  amountInMicro: number,
  slippageBps = 100,
): FeeAwareSwapQuote {
  if (!Number.isFinite(amountInMicro) || amountInMicro <= 0) {
    throw new RangeError(`Swap amountInMicro must be > 0, got ${amountInMicro}`);
  }
  if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps >= BPS_DENOMINATOR) {
    throw new RangeError(`Invalid slippageBps: ${slippageBps}`);
  }
  if (market.lEffMicro <= 0) {
    throw new Error(`Market ${market.marketPda} has zero effective liquidity (expired or unseeded)`);
  }

  const rx = market.reserveYesMicro;
  const ry = market.reserveNoMicro;
  const lEff = market.lEffMicro;
  const priceBefore = priceFromReserves(rx, ry, lEff);
  const feeBps = feeBpsForDirection(direction);

  let naiveRawOutputMicro = 0;
  let expectedOutputMicro = 0;
  let feeMicro = 0;
  let priceAfter = priceBefore;

  if (direction === 'usdcToYes' || direction === 'usdcToNo') {
    const side = direction === 'usdcToYes' ? 'yes' : 'no';
    const naive = estimateSwapOutput(rx, ry, lEff, amountInMicro, side);
    naiveRawOutputMicro = Math.floor(naive.output);

    feeMicro = Math.floor((amountInMicro * feeBps) / BPS_DENOMINATOR);
    const netUsdcInMicro = amountInMicro - feeMicro;
    const netSim = estimateSwapOutput(rx, ry, lEff, netUsdcInMicro, side);
    expectedOutputMicro = Math.floor(netSim.output);
    priceAfter = netSim.priceAfter;
  } else if (direction === 'yesToUsdc') {
    // Selling YES for USDC: y' - x' = (ry - rx) - amountIn, d_gross = ry - y'
    const uAfter = (ry - rx - amountInMicro) / lEff;
    const yAfter = lEff * (uAfter * capitalPhi(uAfter) + phi(uAfter));
    const grossUsdcOut = Math.max(0, ry - yAfter);
    naiveRawOutputMicro = Math.floor(grossUsdcOut);
    feeMicro = Math.floor((grossUsdcOut * feeBps) / BPS_DENOMINATOR);
    expectedOutputMicro = Math.max(0, Math.floor(grossUsdcOut - feeMicro));
    priceAfter = capitalPhi(uAfter);
  } else if (direction === 'noToUsdc') {
    // Selling NO for USDC: y' - x' = (ry - rx) + amountIn, d_gross = rx - x'
    const uAfter = (ry - rx + amountInMicro) / lEff;
    const xAfter = lEff * (uAfter * capitalPhi(uAfter) + phi(uAfter) - uAfter);
    const grossUsdcOut = Math.max(0, rx - xAfter);
    naiveRawOutputMicro = Math.floor(grossUsdcOut);
    feeMicro = Math.floor((grossUsdcOut * feeBps) / BPS_DENOMINATOR);
    expectedOutputMicro = Math.max(0, Math.floor(grossUsdcOut - feeMicro));
    priceAfter = capitalPhi(uAfter);
  } else if (direction === 'yesToNo') {
    // 0% fee flip: put YES in, take NO out along Gaussian invariant.
    const xAfter = rx + amountInMicro;
    const yAfter = findYFromX(xAfter, lEff);
    const out = Math.max(0, ry - yAfter);
    naiveRawOutputMicro = Math.floor(out);
    expectedOutputMicro = Math.floor(out);
    feeMicro = 0;
    priceAfter = priceFromReserves(xAfter, yAfter, lEff);
  } else {
    // noToYes — 0% fee flip: put NO in, take YES out along Gaussian invariant.
    const yAfter = ry + amountInMicro;
    const xAfter = findXFromY(yAfter, lEff);
    const out = Math.max(0, rx - xAfter);
    naiveRawOutputMicro = Math.floor(out);
    expectedOutputMicro = Math.floor(out);
    feeMicro = 0;
    priceAfter = priceFromReserves(xAfter, yAfter, lEff);
  }

  const minOutputMicro = Math.max(
    0,
    Math.floor((expectedOutputMicro * (BPS_DENOMINATOR - slippageBps)) / BPS_DENOMINATOR),
  );
  const priceImpactBps =
    priceBefore > 0 ? Math.round((Math.abs(priceAfter - priceBefore) / priceBefore) * BPS_DENOMINATOR) : 0;
  const effectivePrice = expectedOutputMicro > 0 ? amountInMicro / expectedOutputMicro : 0;

  return {
    marketPda: market.marketPda,
    direction,
    amountInMicro: Math.floor(amountInMicro),
    amountInHuman: amountInMicro / USDC_SCALE,
    feeBps,
    feeMicro,
    feeUsdc: feeMicro / USDC_SCALE,
    naiveRawOutputMicro,
    expectedOutputMicro,
    expectedOutputHuman: expectedOutputMicro / USDC_SCALE,
    minOutputMicro,
    slippageBps,
    priceBefore,
    priceAfter,
    priceImpactBps,
    effectivePrice,
    isZeroFeeFlip: isZeroFeeFlipDirection(direction),
    fetchedSlot: market.fetchedSlot,
    fetchedAtMs: market.fetchedAtMs,
    reserveFingerprint: market.reserveFingerprint,
  };
}

/**
 * Compares a 0%-fee direct flip (`yesToNo`/`noToYes`) against a naive 2-leg
 * USDC round-trip (`yesToUsdc` + `usdcToNo`) to quantify exact token & fee savings.
 */
export function compareFlipVsTwoLegUsdc(
  market: DecodedMarketSnapshot,
  fromSide: 'yes' | 'no',
  amountTokensMicro: number,
  slippageBps = 100,
): {
  directDirection: 'yesToNo' | 'noToYes';
  twoLegDirections: [SwapDirection, SwapDirection];
  directOutputMicro: number;
  twoLegOutputMicro: number;
  tokensSavedMicro: number;
  savingsBps: number;
  feesAvoidedUsdc: number;
} {
  const directDirection: 'yesToNo' | 'noToYes' = fromSide === 'yes' ? 'yesToNo' : 'noToYes';
  const leg1Dir: SwapDirection = fromSide === 'yes' ? 'yesToUsdc' : 'noToUsdc';
  const leg2Dir: SwapDirection = fromSide === 'yes' ? 'usdcToNo' : 'usdcToYes';

  const directQuote = quoteFeeAwareSwap(market, directDirection, amountTokensMicro, slippageBps);
  const leg1 = quoteFeeAwareSwap(market, leg1Dir, amountTokensMicro, slippageBps);
  const leg2 =
    leg1.expectedOutputMicro > 0
      ? quoteFeeAwareSwap(market, leg2Dir, leg1.expectedOutputMicro, slippageBps)
      : null;

  const twoLegOutputMicro = leg2 ? leg2.expectedOutputMicro : 0;
  const tokensSavedMicro = Math.max(0, directQuote.expectedOutputMicro - twoLegOutputMicro);
  const savingsBps =
    directQuote.expectedOutputMicro > 0
      ? Math.round((tokensSavedMicro / directQuote.expectedOutputMicro) * BPS_DENOMINATOR)
      : 0;
  const feesAvoidedUsdc = leg1.feeUsdc + (leg2 ? leg2.feeUsdc : 0);

  return {
    directDirection,
    twoLegDirections: [leg1Dir, leg2Dir],
    directOutputMicro: directQuote.expectedOutputMicro,
    twoLegOutputMicro,
    tokensSavedMicro,
    savingsBps,
    feesAvoidedUsdc,
  };
}

/**
 * Calls the official headless $PREDICT Devnet faucet (1,000 mUSDC + optional SOL).
 * Handles HTTP 429 rate-limit responses cleanly without throwing unhandled errors.
 */
export async function claimDevnetFaucet(
  walletBase58: string,
  faucetUrl: string = DEVNET_FAUCET_URL,
): Promise<FaucetClaimResult> {
  ensureProxySafeEnv();
  try {
    const res = await fetch(faucetUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ wallet: walletBase58 }),
    });
    const text = await res.text();
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      payload = { raw: text };
    }
    const retryAfterHeader = res.headers.get('retry-after');
    const retryAfterSecs = retryAfterHeader ? Number(retryAfterHeader) : undefined;

    if (!res.ok || payload.ok === false) {
      return {
        ok: false,
        wallet: walletBase58,
        amountUsdc: 0,
        sol: 0,
        retryAfterSecs: Number.isFinite(retryAfterSecs) ? retryAfterSecs : undefined,
        httpStatus: res.status,
        error: typeof payload.error === 'string' ? payload.error : `Faucet HTTP ${res.status}`,
      };
    }

    return {
      ok: true,
      wallet: walletBase58,
      signature: typeof payload.signature === 'string' ? payload.signature : undefined,
      amountUsdc: typeof payload.amount === 'number' ? payload.amount : 1000,
      sol: typeof payload.sol === 'number' ? payload.sol : 0,
      solSkipped: typeof payload.solSkipped === 'string' ? payload.solSkipped : undefined,
      httpStatus: res.status,
    };
  } catch (err) {
    return {
      ok: false,
      wallet: walletBase58,
      amountUsdc: 0,
      sol: 0,
      httpStatus: 0,
      error: sanitizeErrorMessage(err),
    };
  }
}

export class PerpShieldPmAmmClient {
  readonly rpcConfig: RpcConfig;
  readonly connection: Connection;
  readonly programId: PublicKey;
  readonly collateralMint: PublicKey;
  readonly sdk: PmAmmClient;

  private constructor(
    rpcConfig: RpcConfig,
    connection: Connection,
    collateralMint: PublicKey,
    sdk: PmAmmClient,
  ) {
    this.rpcConfig = rpcConfig;
    this.connection = connection;
    this.programId = PM_AMM_PROGRAM_ID;
    this.collateralMint = collateralMint;
    this.sdk = sdk;
  }

  static readOnly(opts: {
    rpcConfig?: RpcConfig;
    collateralMint?: PublicKey;
    allowMainnet?: boolean;
  } = {}): PerpShieldPmAmmClient {
    const rpcConfig = opts.rpcConfig ?? resolveRpcConfig(process.env, Boolean(opts.allowMainnet));
    const collateralMint =
      opts.collateralMint ??
      (rpcConfig.cluster === 'mainnet-beta' ? MAINNET_USDC_MINT : DEVNET_MUSDC_MINT);
    assertClusterSafety({
      cluster: rpcConfig.cluster,
      collateralMint,
      rpcUrl: rpcConfig.rpcUrl,
      allowMainnet: Boolean(opts.allowMainnet) || rpcConfig.allowMainnet,
    });
    const connection = createSolanaConnection(rpcConfig, 'confirmed');
    const sdk = PmAmmClient.readOnly(connection, PM_AMM_PROGRAM_ID, collateralMint);
    return new PerpShieldPmAmmClient(rpcConfig, connection, collateralMint, sdk);
  }

  static withSigner(
    keypair: Keypair,
    opts: {
      rpcConfig?: RpcConfig;
      collateralMint?: PublicKey;
      allowMainnet?: boolean;
    } = {},
  ): PerpShieldPmAmmClient {
    const rpcConfig = opts.rpcConfig ?? resolveRpcConfig(process.env, Boolean(opts.allowMainnet));
    const collateralMint =
      opts.collateralMint ??
      (rpcConfig.cluster === 'mainnet-beta' ? MAINNET_USDC_MINT : DEVNET_MUSDC_MINT);
    assertClusterSafety({
      cluster: rpcConfig.cluster,
      collateralMint,
      rpcUrl: rpcConfig.rpcUrl,
      allowMainnet: Boolean(opts.allowMainnet) || rpcConfig.allowMainnet,
    });
    const connection = createSolanaConnection(rpcConfig, 'confirmed');
    const wallet = new Wallet(keypair);
    const provider = new AnchorProvider(connection, wallet, { commitment: 'confirmed' });
    const sdk = PmAmmClient.fromProvider(provider, PM_AMM_PROGRAM_ID, collateralMint);
    return new PerpShieldPmAmmClient(rpcConfig, connection, collateralMint, sdk);
  }

  async fetchActiveMarkets(limit = 20): Promise<{
    totalDecoded: number;
    activeCount: number;
    slot: number;
    markets: DecodedMarketSnapshot[];
  }> {
    const [slot, rawMarkets] = await Promise.all([
      this.connection.getSlot('confirmed'),
      this.sdk.fetchAllMarkets(MARKET_ACCOUNT_DATA_SIZE),
    ]);
    const nowSec = Math.floor(Date.now() / 1000);
    const fetchedAtMs = Date.now();
    const decoded = rawMarkets.map((m) =>
      decodeMarketAccount(m.publicKey, m.account, {
        nowSec,
        fetchedSlot: slot,
        fetchedAtMs,
        cluster: this.rpcConfig.cluster,
      }),
    );
    const active = decoded
      .filter((m) => !m.resolved && m.remainingSecs > 0 && m.lEffUsdc > 0)
      .sort((a, b) => b.poolValueUsdc - a.poolValueUsdc);

    return {
      totalDecoded: rawMarkets.length,
      activeCount: active.length,
      slot,
      markets: active.slice(0, Math.max(1, limit)),
    };
  }

  async fetchMarketSnapshot(marketPda: PublicKey | string): Promise<DecodedMarketSnapshot | null> {
    const pk = typeof marketPda === 'string' ? new PublicKey(marketPda) : marketPda;
    const [slot, account] = await Promise.all([
      this.connection.getSlot('confirmed'),
      this.sdk.fetchMarket(pk),
    ]);
    if (!account) return null;
    return decodeMarketAccount(pk, account, {
      fetchedSlot: slot,
      fetchedAtMs: Date.now(),
      cluster: this.rpcConfig.cluster,
    });
  }

  static decodeAnchorError(err: unknown): string {
    const mapped = mapAnchorError(err);
    if (mapped) {
      return `${mapped.name} (${mapped.code})${mapped.msg ? `: ${mapped.msg}` : ''}`;
    }
    return sanitizeErrorMessage(err);
  }
}

export { BN, SWAP_FEE_BPS };
