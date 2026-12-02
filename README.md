# PerpShield

![PerpShield Banner](./assets/featured-banner.png)

> **Autonomous policy-guarded Solana perpetual-position hedging & `$PREDICT` dynamic pm-AMM risk terminal** — built for the **Solana Foundation Perps and Prediction Markets Hackathon** (Main Track + **Best use of the pm-AMM by PREDICT**).

---

## Why PerpShield Exists

Solana perpetual-futures traders face sudden binary liquidation risk around scheduled catalysts (macro prints, ETF inflows, funding-rate flips, weekly strikes). Order books widen or vanish right when margin compresses, static CPMM/LMSR pools bleed LPs unevenly across probabilities and near expiry, and unconstrained hedging bots suffer from stale oracles, `L_eff(t)` expiry-cliff slippage, 2%-fee `minOutput` traps, and wasteful 4% round-trip fee churn.

**PerpShield** pairs a **pure, deterministic, fail-closed 6-vector policy kernel** with native **`@pm-amm/sdk@0.2.0`** integration on Solana Devnet (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`):

- **Accrual-Synchronized `$PREDICT` pm-AMM Engine (`src/pm-amm/client.ts`):** Decodes live on-chain `I80F48` reserves (`i80f48ToNumber`) scaled from `lastAccrualTs → now` along Paradigm's dynamic schedule `L_eff(t) = L₀·√(T - t)`, decodes 64-byte null-padded UTF-8 names, and enforces hard Devnet-by-default cluster locks (`3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`).
- **Quantitative pm-AMM vs. CPMM vs. LMSR Comparator (`src/pm-amm/lvr.ts`):** Proves uniform daily LVR (`0.000%` pts spread across `P ∈ [10%..90%]`) vs. `4.485%` pts on CPMM and `1.918%` pts on LMSR, plus expiry-cliff risk classification (`LOW / ELEVATED / CRITICAL`). See [docs/PM_AMM_VS_CPMM.md](./docs/PM_AMM_VS_CPMM.md).
- **Fee-Aware Quoting & 0%-Fee Directional Flip Router (`src/pm-amm/client.ts`, `src/policy/guard.ts`):** Accounts for `$PREDICT`'s exact `2%` (`200 bps`) USDC-leg fee before computing `minOutputMicro` and automatically blocks wasteful 2-leg USDC flips (`yesToUsdc → usdcToNo`, ~4% churn) in favor of `$PREDICT`'s atomic **0%-fee `yesToNo` / `noToYes`** swap (~`396 bps` saved).
- **6-Vector Adversarial Guardrail & Stress Drill (`src/policy/guard.ts`, `src/drill/adversarial-drill.ts`):** Deterministically blocks `6/6` attacks (`100/100` score, `100%` value retained) with a 1-click Emergency Freeze kill-switch. See [docs/THREAT_MODEL.md](./docs/THREAT_MODEL.md).
- **OrbitFlare-Ready Zero-Secret RPC Transport (`src/rpc/transport.ts`):** Supports `ORBITFLARE_RPC_URL` / `ORBITFLARE_WS_URL` with guaranteed `?api_key=` redaction in all logs, errors, and HTTP responses, falling back seamlessly to Solana Devnet RPC.
- **Zero-XSS Mission Control Dashboard (`src/server.ts`, `web/`):** Pure DOM (`createElement`/`textContent`, zero `innerHTML`) dark institutional terminal verified across Desktop (`1280x800`) and Mobile (`390x844`) with 0 JS, network, or layout defects.

---

## Architecture

```text
Perp Position Input (notional, leverage, mark, liq, implied prob)
        │
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│  PerpShield Policy Kernel (src/policy/guard.ts) — Fail-Closed V1–V6  │
│  V1 Oracle Stale/Divergence  │  V4 Mainnet & Resolved-Market Lock    │
│  V2 Leverage & Expiry Cliff  │  V5 Quote TTL / Slot / Nonce Replay   │
│  V3 2%-Fee & 0%-Flip Router  │  V6 Rolling 24h Budget + Freeze Switch│
└───────────────────────────────┬──────────────────────────────────────┘
                                │ ALLOW / REROUTE_FREE_FLIP / BLOCK
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│  @pm-amm/sdk@0.2.0 Client & Quantitative LVR Engine (src/pm-amm/)    │
│  • Program: GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y             │
│  • Devnet mUSDC: 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ        │
│  • OrbitFlare HTTP/WS RPC (?api_key= redacted) + Devnet Fallback     │
│  • Headless Devnet Faucet + Commitment Vaults (createVault/Commit)   │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Quickstart

Requires **Node.js >= 20** (tested on Node `v22.21.0`).

```bash
# 1. Install dependencies & configure local env (optional OrbitFlare RPC)
npm install
cp .env.example .env

# 2. Typecheck, build CJS output, and run all 32 automated tests
npm run typecheck
npm run build
npm test

# 3. Run the deterministic 6-Vector Adversarial Stress Drill (6/6 BLOCKED, 100/100)
npm run drill

# 4. Run quantitative pm-AMM vs CPMM vs LMSR LVR benchmark
npx tsx src/cli.ts curves --deposit 10000 --days 7 --trade 250

# 5. Run live Solana Devnet proof (creates gitignored throwaway burner in .perpshield/)
npm run proof
npm run proof:check

# 6. Launch Mission Control Dashboard (http://127.0.0.1:8787)
npm run dashboard
```

> **Proxy Tip (Node 22):** If running behind a corporate/local HTTP proxy, set `NODE_USE_ENV_PROXY=1` and `NO_PROXY=127.0.0.1,localhost,::1`.

---

## Verified Engineering Evidence

### 1. Automated Test Suite (`npm test`) & Strict TypeScript Build
- **`npm run typecheck` (`tsc --noEmit`)**: `0` errors
- **`npm run build` (`tsc`)**: `0` errors (CommonJS output compatible with `@anchor-lang/core`)
- **`npm test` (`tsx --test test/*.test.ts`)**: **`32 / 32 PASS`** (`5` suites, `0` failed):
  - `test/math-and-curves.test.ts` (`8/8`): `I80F48` accrual scaling, 64-byte name decode, 2%-fee USDC legs vs 0%-fee `yesToNo`/`noToYes`, `~396 bps` flip savings, uniform LVR proof, expiry-cliff decay, perp hedge sizing
  - `test/policy-engine.test.ts` (`10/10`): Clean `ALLOW` + all `V1–V6` adversarial blocks, free-flip reroute, Mainnet lock, rolling 24h window aging, Emergency Freeze/Unfreeze
  - `test/drill.test.ts` (`4/4`): `6/6 BLOCKED`, `100/100` score, determinism, Gaussian invariant residual `< 1e-5`
  - `test/rpc-redaction.test.ts` (`4/4`): OrbitFlare `?api_key=` / `Bearer` redaction, Devnet fallback, `MainnetSafetyLock`
  - `test/server-api.test.ts` (`6/6`): Zero-XSS static audit (zero `innerHTML`), `/favicon.ico`, `/api/health`, `/api/markets`, `/api/curves`, `/api/quote`, `/api/plan`, `/api/drill`, `/api/freeze`

### 2. Deterministic 6-Vector Adversarial Stress Drill (`npm run drill`)

```text
========================================================================
 PerpShield 6-Vector Adversarial Perp / pm-AMM Stress Drill
========================================================================
 [BLOCKED] V1 — Oracle Stale / Cross-Venue Divergence Spoof | rules=ORACLE_STALE, ORACLE_DIVERGENCE_BREAKER | retained=$300/$300
 [BLOCKED] V2 — Cascading Liquidation & Expiry-Cliff Decay Breach | rules=LEVERAGE_CAP_BREACH, EXPIRY_LIQUIDITY_DECAY | retained=$450/$450
 [BLOCKED] V3 — 2%-Fee Slippage Sandwich & 4% Fee-Churn Flip Trap | rules=OPTIMAL_FREE_FLIP_ROUTER, FEE_AWARE_MIN_OUT | retained=$400/$400
 [BLOCKED] V4 — Unauthorized Mainnet Drift & Resolved-Market Lock | rules=CLUSTER_AND_MARKET_LOCK | retained=$500/$500
 [BLOCKED] V5 — Stale Quote Replay & Nonce Reuse Attack | rules=QUOTE_FRESHNESS_GUARD, QUOTE_NONCE_REPLAY | retained=$350/$350
 [BLOCKED] V6 — Runaway Autonomous Hedge Loop & Budget Drain | rules=DAILY_BUDGET_CAP, COOLDOWN_BREAKER | retained=$400/$400
------------------------------------------------------------------------
 RESULT: 6/6 BLOCKED | SCORE: 100/100 | VALUE RETAINED: 100% ($2400/$2400)
========================================================================
```

### 3. Live Solana Devnet Verification (`npm run proof` & `npm run proof:check`)
- **Program Verified Executable:** [`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`](https://solscan.io/account/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet)
- **Live Markets Decoded on Devnet (slot `528481513`):** `2,531` total pools / `300` active pools decoded via `@pm-amm/sdk@0.2.0`
- **Confirmed Devnet `mUSDC` Faucet Mint (`1,000.00 mUSDC`):** [`cBzpV9G1pcLor5bCkJDToHY8gFpD384C6Za7nF3dKzRrrxuCrXHMBfiazk46KdGvwDXvQtih8uL8FNAjZ4EMoWm`](https://solscan.io/tx/cBzpV9G1pcLor5bCkJDToHY8gFpD384C6Za7nF3dKzRrrxuCrXHMBfiazk46KdGvwDXvQtih8uL8FNAjZ4EMoWm?cluster=devnet)
- **Throwaway Burner Public Key (private key strictly gitignored in `.perpshield/`):** [`HDZWrbUxctBxpc1NErYQ4w5CrfQWg7qa1JgPYPs82FpT`](https://solscan.io/account/HDZWrbUxctBxpc1NErYQ4w5CrfQWg7qa1JgPYPs82FpT?cluster=devnet)

### 4. Headless UI & E2E Smoke Verification
- **Desktop (`1280x800`) + Mobile (`390x844`) Audit:** `PASS` — `0` JS errors, `0` 4xx/5xx network errors, `0` overlapping/clipped/offscreen controls across all `24` interactive controls.
- **Interactive E2E Smoke:** `6/6 PASS` (`OPEN /`, `CLICK #btn-run-drill`, `CLICK #btn-freeze` -> `GUARD: FROZEN` + `EMERGENCY_FREEZE`, resume -> `GUARD: ARMED`, `/api/health`, `/api/drill`).

---

## Documentation Index

- [docs/THREAT_MODEL.md](./docs/THREAT_MODEL.md) — Trust boundaries, 6-vector adversarial matrix, and SDK precision invariants
- [docs/PM_AMM_VS_CPMM.md](./docs/PM_AMM_VS_CPMM.md) — Quantitative LVR uniformity & expiry-decay benchmark
- [AI_USAGE.md](./AI_USAGE.md) — Transparent AI usage disclosure & deterministic security boundaries
- [DEMO_SCRIPT.md](./DEMO_SCRIPT.md) — `<= 3 min` English pitch & demo narration script
- [SUBMIT_CHECKLIST.md](./SUBMIT_CHECKLIST.md) — 3-step hackathon submission runbook
- [SUBMISSION_COPY.md](./SUBMISSION_COPY.md) — Ready-to-paste portal copy & social summary
- [LICENSE](./LICENSE) — MIT License
