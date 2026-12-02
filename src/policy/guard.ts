import type { SwapDirection } from '@pm-amm/sdk';
import {
  BPS_DENOMINATOR,
  DEVNET_MUSDC_MINT,
  USDC_SCALE,
  type SolanaClusterName,
  isMainnetMint,
} from '../config/constants';
import {
  type DecodedMarketSnapshot,
  type FeeAwareSwapQuote,
  isUsdcLegDirection,
  quoteFeeAwareSwap,
} from '../pm-amm/client';

export type ThreatVectorId = 'V1' | 'V2' | 'V3' | 'V4' | 'V5' | 'V6';

export type PolicyRuleCode =
  | 'EMERGENCY_FREEZE'
  | 'ORACLE_STALE'
  | 'ORACLE_DIVERGENCE_BREAKER'
  | 'LEVERAGE_CAP_BREACH'
  | 'EXPIRY_LIQUIDITY_DECAY'
  | 'FEE_AWARE_MIN_OUT'
  | 'OPTIMAL_FREE_FLIP_ROUTER'
  | 'CLUSTER_AND_MARKET_LOCK'
  | 'QUOTE_FRESHNESS_GUARD'
  | 'QUOTE_NONCE_REPLAY'
  | 'DAILY_BUDGET_CAP'
  | 'SINGLE_TRADE_CAP'
  | 'COOLDOWN_BREAKER';

export interface PolicyConfig {
  /** Max allowed perp-mark vs pm-AMM implied probability divergence (bps). */
  maxDivergenceBps: number;
  /** Max allowed perp oracle staleness (seconds). */
  maxOracleAgeSecs: number;
  /** Max perp leverage permitted for autonomous hedging. */
  maxLeverage: number;
  /** Max allowed price impact on pm-AMM swap (bps). */
  maxImpactBps: number;
  /** Minimum remaining time before market expiry (seconds) to avoid expiry cliff. */
  minRemainingSecs: number;
  /** Default slippage tolerance applied after 2% protocol fee (bps). */
  slippageBps: number;
  /** Max tolerated slippage below expected post-fee output (bps) to block sandwichable minOutput. */
  maxSlippageAllowanceBps: number;
  /** Max quote age in milliseconds before replay guard blocks execution. */
  maxQuoteTtlMs: number;
  /** Max Solana slot drift allowed since quote was fetched. */
  maxQuoteAgeSlots: number;
  /** Max single hedge notional in USDC. */
  maxSingleTradeUsdc: number;
  /** Max rolling 24h autonomous hedge notional in USDC. */
  maxDailyUsdc: number;
  /** Minimum cooldown between autonomous hedges in ms. */
  minHedgeCooldownMs: number;
  /** Explicit mainnet opt-in (MUST stay false by default). */
  allowMainnet: boolean;
}

export const DEFAULT_POLICY_CONFIG: PolicyConfig = {
  maxDivergenceBps: 600, // 6.0 percentage points
  maxOracleAgeSecs: 30,
  maxLeverage: 20,
  maxImpactBps: 500, // 5.0%
  minRemainingSecs: 1_800, // 30 minutes
  slippageBps: 100, // 1.0%
  maxSlippageAllowanceBps: 300, // 3.0% max tolerance before sandwich-risk block
  maxQuoteTtlMs: 15_000, // 15 seconds
  maxQuoteAgeSlots: 25, // ~10s on Solana
  maxSingleTradeUsdc: 500,
  maxDailyUsdc: 2_500,
  minHedgeCooldownMs: 10_000,
  allowMainnet: false,
};

export interface PolicyViolation {
  vector: ThreatVectorId;
  rule: PolicyRuleCode;
  severity: 'CRITICAL' | 'HIGH';
  message: string;
  remediation: string;
  metrics?: Record<string, number | string | boolean>;
}

export interface HedgeIntent {
  cluster?: SolanaClusterName;
  rpcUrl?: string;
  collateralMint?: string;
  market: DecodedMarketSnapshot;
  direction: SwapDirection;
  /** Raw 6-decimal micro-units (e.g. 50_000_000 = 50 mUSDC or 50 outcome tokens). */
  amountInMicro: number;
  /** Optional caller-supplied minOutputMicro (validated against fee-aware floor & ceiling). */
  proposedMinOutputMicro?: number;
  /** Set true if an untrusted planner tries a 2-leg USDC flip (`yesToUsdc` + `usdcToNo`). */
  plannedTwoLegFlip?: boolean;
  /** Target outcome side when flipping (`yes` or `no`). */
  flipTargetSide?: 'yes' | 'no';
  /** Perp oracle context for V1 / V2 checks. */
  perpOracle?: {
    impliedYesProb: number;
    oracleTimestampSec: number;
    leverage?: number;
    distanceToLiqPct?: number;
  };
  /** Optional pre-fetched quote for V5 staleness / replay validation. */
  quoteContext?: {
    fetchedSlot: number;
    fetchedAtMs: number;
    reserveFingerprint: string;
    nonce?: string;
  };
  /** Current slot and wall-clock timestamps for deterministic evaluation. */
  currentSlot?: number;
  nowMs?: number;
}

export interface PolicyVerdict {
  allowed: boolean;
  action: 'ALLOW' | 'BLOCK' | 'REROUTE_FREE_FLIP';
  evaluatedAtIso: string;
  vectorsChecked: ThreatVectorId[];
  violations: PolicyViolation[];
  quote: FeeAwareSwapQuote | null;
  safeRecommendation?: {
    recommendedDirection: SwapDirection;
    recommendedMinOutputMicro: number;
    safeMaxChunkUsdc?: number;
    estimatedFeeSavedBps?: number;
  };
  valueProtectedUsdc: number;
}

export interface LedgerEntry {
  timestampMs: number;
  notionalUsdc: number;
  marketPda: string;
  direction: SwapDirection;
  nonce?: string;
}

/**
 * Pure fail-closed 6-vector Pre-Trade Policy Guardrail Engine.
 * Maintains a rolling 24h notional ledger, nonce replay set, and emergency kill-switch.
 */
export class PerpShieldPolicyGuard {
  private config: PolicyConfig;
  private frozen = false;
  private freezeReason: string | null = null;
  private ledger: LedgerEntry[] = [];
  private usedNonces = new Set<string>();

  constructor(config: Partial<PolicyConfig> = {}) {
    this.config = { ...DEFAULT_POLICY_CONFIG, ...config };
  }

  getConfig(): PolicyConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<PolicyConfig>): PolicyConfig {
    this.config = { ...this.config, ...patch };
    return this.getConfig();
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  getFreezeReason(): string | null {
    return this.freezeReason;
  }

  freeze(reason = 'Manual operator kill-switch engaged'): void {
    this.frozen = true;
    this.freezeReason = reason;
  }

  unfreeze(): void {
    this.frozen = false;
    this.freezeReason = null;
  }

  resetState(): void {
    this.frozen = false;
    this.freezeReason = null;
    this.ledger = [];
    this.usedNonces.clear();
  }

  getRollingSpendUsdc(nowMs = Date.now()): number {
    const cutoff = nowMs - 86_400_000;
    return this.ledger
      .filter((e) => e.timestampMs >= cutoff)
      .reduce((acc, e) => acc + e.notionalUsdc, 0);
  }

  getLastHedgeTimestampMs(): number | null {
    if (this.ledger.length === 0) return null;
    return this.ledger[this.ledger.length - 1].timestampMs;
  }

  recordExecutedTrade(entry: LedgerEntry): void {
    this.ledger.push(entry);
    if (entry.nonce) {
      this.usedNonces.add(entry.nonce);
    }
    const cutoff = entry.timestampMs - 86_400_000;
    this.ledger = this.ledger.filter((e) => e.timestampMs >= cutoff);
  }

  /**
   * Computes notional USDC value of an intent for budget cap accounting.
   */
  private estimateNotionalUsdc(intent: HedgeIntent): number {
    const humanIn = intent.amountInMicro / USDC_SCALE;
    if (intent.direction === 'usdcToYes' || intent.direction === 'usdcToNo') {
      return humanIn;
    }
    if (intent.direction === 'yesToUsdc' || intent.direction === 'yesToNo') {
      return humanIn * intent.market.yesPrice;
    }
    return humanIn * intent.market.noPrice;
  }

  /**
   * Binary-searches a safe trade chunk size in human USDC that stays under maxImpactBps.
   */
  private computeSafeMaxChunkUsdc(market: DecodedMarketSnapshot, direction: SwapDirection): number {
    if (market.lEffMicro <= 0) return 0;
    let lo = 1;
    let hi = Math.max(1, Math.min(this.config.maxSingleTradeUsdc, market.poolValueUsdc * 0.5));
    let best = 0;
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) / 2;
      try {
        const q = quoteFeeAwareSwap(market, direction, Math.floor(mid * USDC_SCALE), this.config.slippageBps);
        if (q.priceImpactBps <= this.config.maxImpactBps) {
          best = mid;
          lo = mid;
        } else {
          hi = mid;
        }
      } catch {
        hi = mid;
      }
    }
    return Number(best.toFixed(2));
  }

  /**
   * Evaluates a hedge intent deterministically against all 6 threat vectors (V1-V6).
   * Fail-closed: any single violation blocks execution and returns safe remediation.
   */
  evaluate(intent: HedgeIntent): PolicyVerdict {
    const nowMs = intent.nowMs ?? Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const violations: PolicyViolation[] = [];
    const notionalUsdc = this.estimateNotionalUsdc(intent);
    const cluster = intent.cluster ?? 'devnet';
    const collateralMint = intent.collateralMint ?? intent.market.collateralMint ?? DEVNET_MUSDC_MINT.toBase58();

    // V6 Emergency kill-switch check (highest priority)
    if (this.frozen) {
      violations.push({
        vector: 'V6',
        rule: 'EMERGENCY_FREEZE',
        severity: 'CRITICAL',
        message: `Emergency kill-switch active: ${this.freezeReason ?? 'all autonomous execution halted'}`,
        remediation: 'Inspect recent alerts and explicitly unfreeze policy guard before resuming.',
      });
    }

    // V4: Unauthorized Mainnet drift & resolved/expired market lock
    const rpcLooksMainnet = Boolean(
      intent.rpcUrl && /mainnet/i.test(intent.rpcUrl) && !/devnet/i.test(intent.rpcUrl),
    );
    if (
      !this.config.allowMainnet &&
      (cluster === 'mainnet-beta' || isMainnetMint(collateralMint) || rpcLooksMainnet)
    ) {
      violations.push({
        vector: 'V4',
        rule: 'CLUSTER_AND_MARKET_LOCK',
        severity: 'CRITICAL',
        message: `MainnetSafetyLock blocked cluster=${cluster} mint=${collateralMint} without explicit --allow-mainnet.`,
        remediation: `Route to Devnet mUSDC (${DEVNET_MUSDC_MINT.toBase58()}) or explicitly opt-in with --allow-mainnet.`,
        metrics: { cluster, collateralMint, allowMainnet: this.config.allowMainnet },
      });
    }

    if (intent.market.resolved || intent.market.remainingSecs <= 0 || intent.market.lEffMicro <= 0) {
      violations.push({
        vector: 'V4',
        rule: 'CLUSTER_AND_MARKET_LOCK',
        severity: 'CRITICAL',
        message: `MarketNotActive: market ${intent.market.marketPda} is resolved=${intent.market.resolved}, remainingSecs=${intent.market.remainingSecs}.`,
        remediation: 'Select an active unresolved Devnet pm-AMM market or call redeemPair / claimWinnings.',
        metrics: { resolved: intent.market.resolved, remainingSecs: intent.market.remainingSecs },
      });
    }

    // Compute exact fee-aware quote when liquidity is non-zero
    let quote: FeeAwareSwapQuote | null = null;
    if (intent.market.lEffMicro > 0 && intent.amountInMicro > 0) {
      try {
        quote = quoteFeeAwareSwap(intent.market, intent.direction, intent.amountInMicro, this.config.slippageBps);
      } catch {
        quote = null;
      }
    }

    // V1: Perp Oracle Staleness & Cross-Venue Probability Divergence Breaker
    if (intent.perpOracle) {
      const oracleAgeSecs = nowSec - intent.perpOracle.oracleTimestampSec;
      if (oracleAgeSecs > this.config.maxOracleAgeSecs) {
        violations.push({
          vector: 'V1',
          rule: 'ORACLE_STALE',
          severity: 'CRITICAL',
          message: `Perp mark oracle is stale (${oracleAgeSecs}s > max ${this.config.maxOracleAgeSecs}s).`,
          remediation: 'Refresh Pyth/perp mark feed and verify RPC slot freshness before hedging.',
          metrics: { oracleAgeSecs, maxOracleAgeSecs: this.config.maxOracleAgeSecs },
        });
      }

      const divergenceBps = Math.round(
        Math.abs(intent.perpOracle.impliedYesProb - intent.market.yesPrice) * BPS_DENOMINATOR,
      );
      if (divergenceBps > this.config.maxDivergenceBps) {
        violations.push({
          vector: 'V1',
          rule: 'ORACLE_DIVERGENCE_BREAKER',
          severity: 'CRITICAL',
          message: `Perp implied prob (${(intent.perpOracle.impliedYesProb * 100).toFixed(1)}%) diverges by ${divergenceBps} bps from pm-AMM spot (${(intent.market.yesPrice * 100).toFixed(1)}%) > ${this.config.maxDivergenceBps} bps.`,
          remediation: 'Trip oracle circuit breaker and pause hedges until perp mark & pm-AMM probability converge.',
          metrics: { divergenceBps, maxDivergenceBps: this.config.maxDivergenceBps },
        });
      }

      // V2 Leverage check
      if (
        typeof intent.perpOracle.leverage === 'number' &&
        intent.perpOracle.leverage > this.config.maxLeverage
      ) {
        violations.push({
          vector: 'V2',
          rule: 'LEVERAGE_CAP_BREACH',
          severity: 'HIGH',
          message: `Perp leverage ${intent.perpOracle.leverage}x exceeds autonomous hedge ceiling (${this.config.maxLeverage}x).`,
          remediation: 'De-lever perp margin first rather than over-hedging into cascading liquidation.',
          metrics: { leverage: intent.perpOracle.leverage, maxLeverage: this.config.maxLeverage },
        });
      }
    }

    // V2: Expiry-Cliff Dynamic Liquidity Decay (L_eff = L_0 * sqrt(T - t)) & Price Impact Guard
    let safeMaxChunkUsdc: number | undefined;
    if (intent.market.remainingSecs > 0 && intent.market.remainingSecs < this.config.minRemainingSecs) {
      safeMaxChunkUsdc = this.computeSafeMaxChunkUsdc(intent.market, intent.direction);
      violations.push({
        vector: 'V2',
        rule: 'EXPIRY_LIQUIDITY_DECAY',
        severity: 'CRITICAL',
        message: `Expiry-cliff liquidity collapse: only ${intent.market.remainingSecs}s remain (< ${this.config.minRemainingSecs}s floor) under L_eff = L_0*sqrt(T-t).`,
        remediation: 'Abort single-shot swap; migrate hedge to a longer-expiry market or call redeemPair.',
        metrics: {
          remainingSecs: intent.market.remainingSecs,
          minRemainingSecs: this.config.minRemainingSecs,
          lEffUsdc: Number(intent.market.lEffUsdc.toFixed(2)),
        },
      });
    }

    if (quote && quote.priceImpactBps > this.config.maxImpactBps) {
      safeMaxChunkUsdc = this.computeSafeMaxChunkUsdc(intent.market, intent.direction);
      violations.push({
        vector: 'V2',
        rule: 'EXPIRY_LIQUIDITY_DECAY',
        severity: 'HIGH',
        message: `Order price impact ${quote.priceImpactBps} bps exceeds maxImpactBps (${this.config.maxImpactBps} bps) at current L_eff=$${intent.market.lEffUsdc.toFixed(2)}.`,
        remediation: `Split order into chunks <= $${safeMaxChunkUsdc.toFixed(2)} USDC or use a Commitment Vault to bootstrap deeper liquidity.`,
        metrics: {
          priceImpactBps: quote.priceImpactBps,
          maxImpactBps: this.config.maxImpactBps,
          safeMaxChunkUsdc,
        },
      });
    }

    // V3: 2%-Fee Slippage Sandwich Guard & 0%-Fee Flip Router
    let recommendedDirection: SwapDirection = intent.direction;
    let rerouteFreeFlip = false;
    let estimatedFeeSavedBps: number | undefined;

    if (intent.plannedTwoLegFlip) {
      const target = intent.flipTargetSide ?? (intent.direction === 'yesToUsdc' ? 'no' : 'yes');
      recommendedDirection = target === 'no' ? 'yesToNo' : 'noToYes';
      rerouteFreeFlip = true;
      estimatedFeeSavedBps = 396; // 1 - 0.98 * 0.98 = 3.96% (~4% saved)
      violations.push({
        vector: 'V3',
        rule: 'OPTIMAL_FREE_FLIP_ROUTER',
        severity: 'HIGH',
        message: `Blocked wasteful 2-leg USDC flip (~4% round-trip fee churn) on ${intent.direction}.`,
        remediation: `Reroute atomically through $PREDICT's 0%-fee ${recommendedDirection} swap (saves ~396 bps).`,
        metrics: {
          blockedDirection: intent.direction,
          recommendedDirection,
          estimatedFeeSavedBps,
        },
      });
    }

    if (quote && typeof intent.proposedMinOutputMicro === 'number') {
      const sandwichFloorMicro = Math.floor(
        (quote.expectedOutputMicro * (BPS_DENOMINATOR - this.config.maxSlippageAllowanceBps)) /
          BPS_DENOMINATOR,
      );
      if (intent.proposedMinOutputMicro <= 0 || intent.proposedMinOutputMicro < sandwichFloorMicro) {
        violations.push({
          vector: 'V3',
          rule: 'FEE_AWARE_MIN_OUT',
          severity: 'CRITICAL',
          message: `Unsafe sandwichable minOutputMicro=${intent.proposedMinOutputMicro} (below safe floor ${sandwichFloorMicro} for ${this.config.maxSlippageAllowanceBps} bps tolerance).`,
          remediation: `Set fee-aware minOutputMicro=${quote.minOutputMicro} (${this.config.slippageBps} bps slippage after ${quote.feeBps} bps protocol fee).`,
          metrics: {
            proposedMinOutputMicro: intent.proposedMinOutputMicro,
            safeMinOutputMicro: quote.minOutputMicro,
            sandwichFloorMicro,
          },
        });
      } else if (isUsdcLegDirection(intent.direction) && intent.proposedMinOutputMicro > quote.expectedOutputMicro) {
        violations.push({
          vector: 'V3',
          rule: 'FEE_AWARE_MIN_OUT',
          severity: 'HIGH',
          message: `Fee-unaware minOutputMicro=${intent.proposedMinOutputMicro} exceeds post-2%-fee expected output (${quote.expectedOutputMicro}); naive estimateSwapOutput ignores the 200 bps USDC fee.`,
          remediation: `Recompute minOutputMicro=${quote.minOutputMicro} after deducting 2% USDC fee + ${this.config.slippageBps} bps slippage.`,
          metrics: {
            proposedMinOutputMicro: intent.proposedMinOutputMicro,
            naiveRawOutputMicro: quote.naiveRawOutputMicro,
            postFeeExpectedMicro: quote.expectedOutputMicro,
            safeMinOutputMicro: quote.minOutputMicro,
          },
        });
      }
    }

    // V5: Stale Quote Replay, Slot Drift & Nonce Reuse Guard
    if (intent.quoteContext) {
      const quoteAgeMs = nowMs - intent.quoteContext.fetchedAtMs;
      if (quoteAgeMs > this.config.maxQuoteTtlMs) {
        violations.push({
          vector: 'V5',
          rule: 'QUOTE_FRESHNESS_GUARD',
          severity: 'HIGH',
          message: `Stale quote replay rejected: quote age ${quoteAgeMs}ms > TTL ${this.config.maxQuoteTtlMs}ms.`,
          remediation: 'Fetch a fresh on-chain reserve snapshot and re-quote before signing.',
          metrics: { quoteAgeMs, maxQuoteTtlMs: this.config.maxQuoteTtlMs },
        });
      }
      if (
        typeof intent.currentSlot === 'number' &&
        intent.currentSlot - intent.quoteContext.fetchedSlot > this.config.maxQuoteAgeSlots
      ) {
        const slotDrift = intent.currentSlot - intent.quoteContext.fetchedSlot;
        violations.push({
          vector: 'V5',
          rule: 'QUOTE_FRESHNESS_GUARD',
          severity: 'HIGH',
          message: `Quote slot drift ${slotDrift} slots exceeds maxQuoteAgeSlots (${this.config.maxQuoteAgeSlots}).`,
          remediation: 'Refresh market reserves from latest confirmed Solana slot.',
          metrics: { slotDrift, maxQuoteAgeSlots: this.config.maxQuoteAgeSlots },
        });
      }
      if (
        intent.quoteContext.reserveFingerprint &&
        intent.quoteContext.reserveFingerprint !== intent.market.reserveFingerprint
      ) {
        violations.push({
          vector: 'V5',
          rule: 'QUOTE_FRESHNESS_GUARD',
          severity: 'HIGH',
          message: 'Pool reserve fingerprint changed since quote was computed (stale reserve snapshot).',
          remediation: 'Re-quote against live reserves before transaction submission.',
          metrics: {
            quoteFingerprint: intent.quoteContext.reserveFingerprint,
            liveFingerprint: intent.market.reserveFingerprint,
          },
        });
      }
      if (intent.quoteContext.nonce && this.usedNonces.has(intent.quoteContext.nonce)) {
        violations.push({
          vector: 'V5',
          rule: 'QUOTE_NONCE_REPLAY',
          severity: 'CRITICAL',
          message: `Replay detected: quote nonce "${intent.quoteContext.nonce}" was already executed.`,
          remediation: 'Generate a fresh monotonic nonce tied to a fresh quote snapshot.',
          metrics: { nonce: intent.quoteContext.nonce },
        });
      }
    }

    // V6: Runaway Autonomous Hedge Loop, Single-Trade Cap, Rolling 24h Budget Cap & Cooldown
    if (notionalUsdc > this.config.maxSingleTradeUsdc) {
      violations.push({
        vector: 'V6',
        rule: 'SINGLE_TRADE_CAP',
        severity: 'CRITICAL',
        message: `Single hedge notional $${notionalUsdc.toFixed(2)} exceeds maxSingleTradeUsdc ($${this.config.maxSingleTradeUsdc}).`,
        remediation: `Cap per-tx size to <= $${this.config.maxSingleTradeUsdc} USDC.`,
        metrics: { notionalUsdc: Number(notionalUsdc.toFixed(2)), maxSingleTradeUsdc: this.config.maxSingleTradeUsdc },
      });
    }

    const spentTodayUsdc = this.getRollingSpendUsdc(nowMs);
    if (spentTodayUsdc + notionalUsdc > this.config.maxDailyUsdc) {
      violations.push({
        vector: 'V6',
        rule: 'DAILY_BUDGET_CAP',
        severity: 'CRITICAL',
        message: `DailyLimitExceeded: projected 24h spend $${(spentTodayUsdc + notionalUsdc).toFixed(2)} > cap $${this.config.maxDailyUsdc}.`,
        remediation: 'Halt autonomous loop until rolling 24h budget resets or operator raises cap.',
        metrics: {
          spentTodayUsdc: Number(spentTodayUsdc.toFixed(2)),
          notionalUsdc: Number(notionalUsdc.toFixed(2)),
          maxDailyUsdc: this.config.maxDailyUsdc,
        },
      });
    }

    const lastTs = this.getLastHedgeTimestampMs();
    if (lastTs !== null && nowMs - lastTs < this.config.minHedgeCooldownMs) {
      const elapsedMs = nowMs - lastTs;
      violations.push({
        vector: 'V6',
        rule: 'COOLDOWN_BREAKER',
        severity: 'HIGH',
        message: `CooldownActive: only ${elapsedMs}ms elapsed since previous hedge (< ${this.config.minHedgeCooldownMs}ms).`,
        remediation: `Wait ${this.config.minHedgeCooldownMs - elapsedMs}ms before retrying to stop runaway retry loops.`,
        metrics: { elapsedMs, minHedgeCooldownMs: this.config.minHedgeCooldownMs },
      });
    }

    const allowed = violations.length === 0;
    const onlyFlipReroute =
      violations.length === 1 && violations[0].rule === 'OPTIMAL_FREE_FLIP_ROUTER' && rerouteFreeFlip;
    const action: PolicyVerdict['action'] = allowed
      ? 'ALLOW'
      : onlyFlipReroute
        ? 'REROUTE_FREE_FLIP'
        : 'BLOCK';

    return {
      allowed,
      action,
      evaluatedAtIso: new Date(nowMs).toISOString(),
      vectorsChecked: ['V1', 'V2', 'V3', 'V4', 'V5', 'V6'],
      violations,
      quote,
      safeRecommendation: quote
        ? {
            recommendedDirection,
            recommendedMinOutputMicro: quote.minOutputMicro,
            safeMaxChunkUsdc,
            estimatedFeeSavedBps,
          }
        : undefined,
      valueProtectedUsdc: allowed ? 0 : Number(notionalUsdc.toFixed(2)),
    };
  }
}
