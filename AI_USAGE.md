# AI Usage Disclosure (`AI_USAGE.md`)

`PerpShield` is an AI-assisted open-source project built for the **Solana Perps & Prediction Markets Hackathon**. In the interest of transparency and engineering reproducibility, this document records how AI tools were used across design, implementation, and verification — and which invariants are enforced deterministically without relying on LLM judgment.

---

## 1. Where AI Was Used

- **Specification & Rubric Synthesis:** Structuring the product architecture around Paradigm's dynamic pm-AMM (`L_eff(t) = L₀·√(T - t)`), mapping `@pm-amm/sdk` CJS/I80F48 integration nuances, and drafting documentation (`README.md`, `docs/THREAT_MODEL.md`, `DEMO_SCRIPT.md`).
- **Code & Test Scaffolding:** Accelerating TypeScript implementation of the pure policy engine, pm-AMM vs. CPMM/LMSR curve comparators, adversarial 6-vector stress drill, CLI commands, and zero-XSS Mission Control dashboard.
- **Visual & Demo Asset Generation:** Generating programmatic dark-theme banner assets (`assets/featured-banner.png`) and test fixtures.

---

## 2. Deterministic Security Boundaries (Where AI Is NEVER Trusted)

`PerpShield` treats any LLM or autonomous agent planner as **untrusted input** when proposing trades:

1. **Pure Deterministic Policy Kernel (`src/policy/engine.ts`):** Every hedge order must pass six deterministic, unit-tested TypeScript rules (oracle divergence breaker, expiry-cliff liquidity decay check, fee-aware `minOutput` calculation, `0%`-fee `yesToNo` flip enforcement, Devnet/Mainnet cluster lock, quote freshness, and daily budget/cooldown caps) before any transaction is built or signed.
2. **On-Chain & SDK Ground Truth:** Market reserves (`I80F48`), curve pricing (`@pm-amm/sdk/math`), and Devnet execution proofs (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) are verified directly against live Solana Devnet RPC state and deterministic unit tests — never hallucinated or mocked.
3. **Automated Privacy & Zero-Secret Gates:** Local `pre-commit` and `pre-push` hooks verify zero committed secrets, API keys, or keypair files before every commit.

---

## 3. Verification Standard

Every core claim in `PerpShield` is independently backed by:
- TypeScript strict compilation (`npx tsc --noEmit`)
- Automated unit & adversarial stress-drill tests (`npm test` & `npm run drill`)
- Live Devnet transaction signatures on Solscan (`cluster=devnet`)
- Redaction tests confirming OrbitFlare RPC API keys never appear in logs or HTTP telemetry
