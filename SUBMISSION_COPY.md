# PerpShield — Ready-to-Paste Hackathon Submission Copy

## Project Name
`PerpShield`

## Tagline (One-Liner)
Autonomous policy-guarded Solana perpetual-position hedging & `$PREDICT` dynamic pm-AMM risk terminal with uniform-LVR analytics, 0%-fee `YES↔NO` flip routing, and a 6-vector adversarial guardrail kernel.

## Tracks & Sponsor Bounties to Select
- **Main Track:** Solana Foundation — Perps and Prediction Markets (`$50,000`)
- **Sponsor Bounty:** **Best use of the pm-AMM by PREDICT** (`$1,000` USDC)
- **Sponsor Infrastructure:** OrbitFlare RPC-ready transport (`ORBITFLARE_RPC_URL` / `ORBITFLARE_WS_URL` with automatic `?api_key=` redaction + Devnet fallback)

---

## Portal Description (Paste Directly)

### The Problem
Solana perpetual-futures traders face severe binary jump and liquidation risk around scheduled catalysts (macro prints, ETF flows, funding-rate flips, weekly strike breaches). Traditional order books widen or vanish during volatility spikes, while static CPMM/LMSR prediction pools suffer non-uniform LP LVR across probabilities and runaway liquidity loss near expiry. Worse, autonomous hedging agents frequently lose capital to stale perp mark oracles, `L_eff(t)` expiry-cliff slippage, fee-unaware `minOutput` traps on 2% USDC legs, and wasteful 4% round-trip fee churn when reversing hedge bias.

### What PerpShield Builds
**PerpShield** is an institutional-grade, policy-guarded hedging engine and Mission Control terminal built natively on **`$PREDICT`'s dynamic pm-AMM** (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) on Solana:

1. **Native `@pm-amm/sdk@0.2.0` Integration (Zero Mocks):** Decodes live Solana Devnet pools (`2,500+` markets) directly from Anchor accounts using precision-safe `I80F48` fixed-point math (`i80f48ToNumber`) with pre-swap `lastAccrualTs → now` reserve scaling (`L_eff(t) = L₀·√(T - t)`), exact 64-byte UTF-8 market name decoding, headless Devnet `mUSDC` faucet integration, and Commitment Vault crowd-bootstrapping (`createVault` / `vaultCommit`).
2. **Quantitative pm-AMM vs. CPMM vs. LMSR Curve Lab:** Proves live in the CLI and interactive SVG dashboard why Paradigm's dynamic pm-AMM delivers **0.00% pts LVR spread (uniform across `P ∈ [10%..90%]`)** versus `4.49%` pts on CPMM and `1.92%` pts on LMSR, while tracking expiry-cliff risk (`LOW / ELEVATED / CRITICAL`).
3. **Fee-Aware Quoting & 0%-Fee Directional Flip Router:** Deducts `$PREDICT`'s exact `2%` (`200 bps`) USDC-leg fee before computing `minOutputMicro` (avoiding the fee-unaware `estimateSwapOutput` trap) and automatically reroutes directional hedge reversals (`yesToUsdc + usdcToNo`, ~4% churn) through `$PREDICT`'s atomic **0%-fee `yesToNo` / `noToYes`** swap — saving ~`396 bps` per flip.
4. **Fail-Closed 6-Vector Adversarial Policy Kernel (`100/100` Drill Score):** Every autonomous intent passes six deterministic pre-trade checks before signing (`V1` oracle stale/divergence breaker, `V2` cascading liquidation leverage & expiry-cliff decay check, `V3` 2%-fee slippage sandwich & 0%-fee flip reroute, `V4` hard Devnet/Mainnet cluster & resolved-market lock, `V5` quote TTL / slot-drift / nonce-replay guard, `V6` single-trade cap / rolling 24h budget / cooldown breaker + 1-click Emergency Freeze).

### Verified Engineering Proof
- **Strict TypeScript Build:** `npm run typecheck` & `npm run build` (`0` errors, Node CJS `@anchor-lang/core` compatible).
- **Automated Tests:** `npm test` — `32/32` passing tests covering I80F48 math, LVR uniformity, all 6 policy vectors, OrbitFlare `?api_key=` redaction, and HTTP API endpoints.
- **Adversarial Stress Drill:** `npm run drill` — `6/6 BLOCKED | SCORE: 100/100 | VALUE RETAINED: 100% ($2,400/$2,400)`.
- **Live Devnet Verification:** `npm run proof` & `npm run proof:check` — live Devnet program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` verified executable (`2,529+` markets decoded), `1,000 mUSDC` faucet mint confirmed on Solscan (`cluster=devnet`).
- **Zero-XSS Mission Control UI:** Pure DOM construction (zero `innerHTML`), verified across Desktop (`1280x800`) and Mobile (`390x844`) with zero console, network, or layout errors.

---

## X / Social Showcase Post (Optional)
> Shipped **PerpShield** for the @solana Perps & Prediction Markets Hackathon — an autonomous policy-guarded perp hedging terminal built natively on @Predict_PM_AMM's dynamic pm-AMM (`L_eff = L₀√(T-t)`):
> - Uniform `0.00%` LVR spread vs `4.49%` CPMM / `1.92%` LMSR
> - Atomic `0%`-fee `yesToNo`/`noToYes` flip router (~396 bps saved vs 2-leg USDC churn)
> - Fail-closed 6-vector guardrail kernel (`6/6 BLOCKED`, `100/100` drill score, `32/32` tests passing)
> - Live Solana Devnet telemetry decoding `2,500+` pools + 1-click Emergency Freeze
