# PerpShield — <= 3-Minute English Demo Script (`2m 40s`)

> **Target Format:** `1920x1080`, crisp English voiceover, zero filler, live terminal + Mission Control dashboard + Solscan Devnet proof.

---

## Scene 1: The Real Perp Trader Pain (`0:00 – 0:25`)
- **Visual:** `assets/featured-banner.png` -> transition directly into live `PerpShield Mission Control` (`http://127.0.0.1:8787`).
- **Narration:**
  > "Solana perpetual traders lose millions every week to binary catalyst spikes — CPI prints, ETF flows, and weekend liquidations. Order books thin out right when you need protection, while naive hedging agents get wrecked by stale oracles, expiry-cliff slippage, and four-percent round-trip fee churn. Meet **PerpShield**: an autonomous, policy-guarded Solana perp hedging terminal built directly on **`$PREDICT`'s dynamic pm-AMM**."

## Scene 2: Why `$PREDICT` pm-AMM Wins Quantitatively (`0:25 – 0:55`)
- **Visual:** Pan to **pm-AMM vs CPMM vs LMSR Curve Lab** SVG chart + Expiry-Cliff table. Click **Recalculate**.
- **Narration:**
  > "Why build on `$PREDICT`'s dynamic pm-AMM instead of a constant-product pool or LMSR? Look at the live Curve Lab powered by `@pm-amm/sdk`. Because `$PREDICT` scales liquidity dynamically as `L_eff(t) = L₀·√(T - t)`, LPs get **completely uniform LVR** — zero point zero-zero percentage points spread from ten percent to ninety percent probability — compared to four-point-five points on CPMM and runaway expiry LVR. At fifty percent spot, pm-AMM also delivers tighter execution impact than CPMM."

## Scene 3: 0%-Fee Directional Flip Router & Policy Guard (`0:55 – 1:35`)
- **Visual:**
  1. Scroll to **0%-Fee Flip Router Simulator** -> click **Compare Routes** (shows `yesToNo` saving ~`396 bps` vs `yesToUsdc → usdcToNo`).
  2. In **Perp Hedge Guard**, check *"Simulate wasteful 2-leg USDC flip"* -> click **Evaluate Hedge** -> shows amber **`VERDICT: REROUTE_FREE_FLIP`** with `yesToNo`.
  3. Check *"Simulate Mainnet USDC drift"* -> click **Evaluate Hedge** -> shows red **`VERDICT: BLOCK` (`CLUSTER_AND_MARKET_LOCK`)**.
  4. Click **Emergency Freeze** in topbar -> badge switches to **`GUARD: FROZEN`** and blocks every trade with **`EMERGENCY_FREEZE`**, then resume.
- **Narration:**
  > "PerpShield treats every autonomous planner as untrusted input. Notice how `$PREDICT` charges two percent on USDC legs, while `yesToNo` and `noToYes` flips are **zero percent fee**. When a trader reverses bias, PerpShield blocks wasteful two-leg USDC churn and reroutes atomically through `yesToNo` — saving nearly four hundred basis points. Every trade also passes our fail-closed Devnet cluster lock, accrual-scaled fee-aware `minOutput` check, and one-click Emergency Freeze."

## Scene 4: 6-Vector Adversarial Stress Drill (`1:35 – 2:05`)
- **Visual:** Click **Run 6-Vector Drill** (and show CLI `npm run drill` + `npm test` passing `32/32`).
- **Narration:**
  > "To prove deterministic safety, PerpShield ships with a six-vector adversarial stress drill covering spoofed perp oracles, thirty-five-x liquidation cascades into expiry cliffs, fee-unaware slippage traps, unauthorized mainnet drift, replayed quote nonces, and runaway hedge loops. Every single run blocks **six out of six vectors** — scoring **one hundred out of one hundred** with **one hundred percent notional value retained**, backed by thirty-two passing automated tests."

## Scene 5: Live Solana Devnet Proof & Closing (`2:05 – 2:40`)
- **Visual:** Show **Live Devnet `$PREDICT` Markets** panel (`2,529+` markets decoded live on `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) + open Solscan Devnet tx proof (`npm run proof` output).
- **Narration:**
  > "Everything runs live on Solana Devnet today — decoding over two thousand five hundred live `$PREDICT` pm-AMM pools with exact `I80F48` accrual math, OrbitFlare API-key-redacted RPC telemetry, and headless Devnet faucet funding confirmed on Solscan. Clone `PerpShield`, run `npm test`, `npm run drill`, and `npm run dashboard` to test every guardrail yourself. Thank you!"
