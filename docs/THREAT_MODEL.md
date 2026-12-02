# PerpShield Threat Model & 6-Vector Adversarial Guardrail Matrix

> **Scope:** Security threat model for `PerpShield` — an autonomous, policy-guarded Solana perpetual-position hedging & `$PREDICT` pm-AMM risk agent targeting Devnet program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`.

---

## 1. System Trust Boundaries & Assets at Risk

| Boundary | Untrusted / Adversarial Inputs | Protected Assets & Invariants |
|---|---|---|
| **B1: External Market & Oracle Feeds** | Perp mark prices, pm-AMM pool reserves (`reserveYes`, `reserveNo`, `lZero` I80F48 values), RPC responses, timestamps/slots | Prevent hedging against stale, spoofed, or cross-venue-divergent prices |
| **B2: Autonomous Agent / LLM Intent Layer** | Prompt-injected trade intents, runaway hedge loops, invalid swap directions, oversized notionals | Enforce deterministic budget caps, leverage/impact bounds, and zero-fee flip optimality BEFORE signing |
| **B3: `$PREDICT` pm-AMM Curve & Fee Boundary** | Raw curve estimates from `@pm-amm/sdk/math` (`estimateSwapOutput` is fee-unaware), time-to-expiry `T - t` decay, raw 6-dp vs human USDC unit conversions | Prevent 2%-fee slippage sandwich losses, expiry-cliff collapse, and `10^6` unit-scale errors |
| **B4: Solana Cluster & Key Custody Boundary** | Cluster/mint selection (`mUSDC` Devnet vs `USDC` Mainnet), local burner keypairs, OrbitFlare RPC `?api_key=` credentials | Guarantee zero accidental mainnet spend, zero keypair/API-key leakage in logs/UI/git |

---

## 2. Six-Vector Adversarial Stress Drill (`npm run drill`)

Every autonomous hedge intent must pass `PerpShield`'s pure, deterministic pre-trade policy kernel before any Solana transaction is built or signed. All six adversarial vectors are continuously verified in `test/drill.test.ts` (`6/6 BLOCKED`, `100/100` score):

| Vector | Threat Scenario & Attack Mechanics | Policy Rule Enforced | Deterministic Verdict & Safe Action |
|---|---|---|---|
| **V1 — Oracle Stale / Cross-Venue Divergence** | Perp mark oracle lags, freezes, or is manipulated so implied probability diverges `> maxDivergenceBps` from `$PREDICT` pm-AMM's Gaussian invariant `P = Φ((y - x) / L_eff)` (or slot/timestamp age exceeds `maxOracleAgeSecs`). | `ORACLE_DIVERGENCE_BREAKER` | **BLOCKED.** Circuit breaker trips immediately; autonomous hedging pauses until perp mark and pm-AMM probability converge within threshold. |
| **V2 — Cascading Liquidation / Leverage & Expiry-Cliff Breach** | High-leverage perp position nears liquidation while the target `$PREDICT` pool approaches expiry (`t -> T`). Dynamic liquidity decays as `L_eff(t) = L₀·√(T - t)`, causing an oversized hedge to suffer extreme price impact (`> maxImpactBps`) or breach position leverage limits. | `EXPIRY_LIQUIDITY_DECAY` | **BLOCKED.** Policy engine rejects the single-shot order, calculates the maximum safe chunk within `maxImpactBps`, or recommends `redeemPair` / alternative expiry bucket. |
| **V3 — pm-AMM 2%-Fee Slippage Sandwich & Fee-Churn Routing** | (a) Agent derives `minOutputMicro` directly from `@pm-amm/sdk/math`'s fee-unaware `estimateSwapOutput`, exposing the swap to the 2% USDC-leg fee (`200 bps`) or sandwich extraction. (b) Agent attempts a 2-leg hedge flip (`yesToUsdc` + `usdcToNo`), paying `~4%` round-trip fees instead of `$PREDICT`'s `0%`-fee `yesToNo` / `noToYes` swap. | `FEE_AWARE_MIN_OUT` & `OPTIMAL_FREE_FLIP_ROUTER` | **BLOCKED / REROUTED.** Guard computes exact fee-adjusted `minOutputMicro` (`gross * (1 - 0.02) * (1 - slippageBps / 10_000)`), rejects unsafe `minOutput`, and blocks 2-leg USDC flips in favor of atomic `0%`-fee `yesToNo`/`noToYes`. |
| **V4 — Unauthorized Mainnet Drift & Resolved-Market Execution** | Misconfigured environment or tampered intent injects Mainnet USDC mint (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`), targets a non-devnet RPC without explicit opt-in, or routes into an already resolved/expired pm-AMM market. | `CLUSTER_AND_MARKET_LOCK` | **BLOCKED.** Hard fail-closed lock (`MainnetSafetyLock` / `MarketNotActive`) aborts before transaction assembly unless explicit `--allow-mainnet` CLI confirmation is supplied AND `market.resolved === false`. |
| **V5 — Stale Quote Replay & Expired Slot Reuse** | Attacker or lagged worker replays a previously signed/computed hedge quote after reserve state or Solana slot has advanced past `maxQuoteAgeSlots` / `maxQuoteTtlMs`, attempting execution at an outdated price or stale `minOutputMicro`. | `QUOTE_FRESHNESS_GUARD` | **BLOCKED.** Every quote carries `{ fetchedSlot, fetchedAtMs, poolReserveHash }`; policy rejects any execution intent whose quote exceeds TTL or whose on-chain pool reserves drifted beyond `maxDriftBps`. |
| **V6 — Runaway Autonomous Hedge Loop & Budget Drain** | Prompt injection, oscillation around a liquidation boundary, or retry-loop defect causes the autonomous hedger to fire repeated orders exceeding `maxSingleTradeUsdc`, `maxDailyUsdc`, or minimum cooldown interval `minHedgeCooldownMs`. | `DAILY_BUDGET_CAP` & `COOLDOWN_BREAKER` | **BLOCKED.** Stateful rolling-window ledger rejects excess notional (`DailyLimitExceeded` / `CooldownActive`) with zero on-chain submission, halting the loop until manual policy reset. |

---

## 3. SDK, Precision & Operational Security Invariants

1. **Amount Unit Separation (Anti-`10^6` Scale Bug):**
   - High-level liquidity & vault instructions (`createMarket`, `depositLiquidity`, `createVault`, `vaultCommit`) accept **human USDC** floats/integers.
   - Execution instructions (`swap`, `redeemPair`) accept **raw 6-decimal micro-units** (`amountMicro = Math.floor(usdc * 1_000_000)`).
   - `PerpShield` enforces strongly typed wrapper structs (`HumanUsdc` vs `MicroUnits`) across `src/config/constants.ts`, `src/pm-amm/client.ts`, and `src/pm-amm/lvr.ts` so raw and human units cannot be silently mixed.
2. **Fixed-Point `I80F48` & Account Decoding Safety:**
   - On-chain `reserveYes`, `reserveNo`, and `lZero` fields are `I80F48` `BN` values converted exclusively via `i80f48ToNumber()`.
   - `market.account.name` (64-byte null-padded byte array) is decoded safely and rendered strictly via `textContent` (zero `innerHTML` XSS sinks in `web/`).
3. **ATA Pre-Creation & CU Budget Resilience:**
   - All live Devnet transactions route through `PmAmmClient.send.*` (which auto-prepends Compute Budget instructions and ensures YES/NO ATAs exist, preventing `AccountNotInitialized (3012)`).
4. **Zero-Secret & Credential Redaction Guarantee:**
   - `.env`, `.perpshield/`, and `*.keypair.json` are strictly `.gitignore`d and blocked by local `pre-commit` / `pre-push` privacy hooks.
   - `src/rpc/transport.ts` strips `?api_key=...` query parameters from OrbitFlare HTTP/WS URLs before any log emission, error serialization, or `/api/health` telemetry response (`test/rpc-redaction.test.ts`).

---

## 4. Residual Risks & Non-Goals

- `PerpShield` does **not** audit or modify the on-chain `$PREDICT` Anchor program (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`), which is consumed as an external Devnet dependency.
- Devnet burner wallets (`POST /api/faucet` + Solana Devnet airdrop fallback) are strictly for `$0` testing and judge demonstrations — never hold real funds in browser localStorage or demo burner keypairs.
- Real-money Mainnet execution remains **disabled by default** (`SOLANA_CLUSTER=devnet`) and requires explicit operator sign-off (`--allow-mainnet`) plus hardware/multisig custody outside this hackathon prototype.
