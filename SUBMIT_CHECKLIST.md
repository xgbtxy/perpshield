# PerpShield — 3-Step Hackathon Submission Checklist

- **Hackathon:** Solana Foundation *Perps and Prediction Markets* (`$50,000` Main Track + `$1,000` USDC `$PREDICT` pm-AMM Bounty + OrbitFlare Free RPC)
- **Hard Cutoff:** **`2026-12-08 21:00 UTC`** (`2026-12-09 05:00 Asia/Shanghai`)
- **Estimated Human Time:** `~15–20 minutes` total

---

## Step 1: Hackathon Registration & Optional OrbitFlare Key (`~3 min`)

1. Open the official portal and register with your Solana wallet or Google account:
   - Portal: `https://hackathons.solana.com/hackathons/perps-and-prediction-markets`
2. *(Optional, `$0`)* Claim the complimentary 1-week OrbitFlare Developer RPC key (`https://docs.orbitflare.com/`) and paste it into your local gitignored `.env` (`ORBITFLARE_RPC_URL` / `ORBITFLARE_WS_URL`). Never commit `.env` — `PerpShield` automatically redacts `?api_key=...` in all logs and UI telemetry.

---

## Step 2: Optional Full On-Chain Write Upgrade & Local Verification (`~5 min`)

`npm run proof` has already verified live Devnet program executability (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`), decoded `2,529+` live Devnet markets, and minted `1,000 mUSDC` via `$PREDICT`'s headless faucet into your gitignored local burner wallet.

To also execute live on-chain `createMarket`, fee-aware `swap(usdcToYes)`, `0%`-fee `swap(yesToNo)`, and `createVault` + `vaultCommit` transactions (public RPC `requestAirdrop` is closed with HTTP 410):

```powershell
# 1. Check your throwaway Devnet burner public key (in gitignored .perpshield/devnet-proof.md)
npm run proof:check

# 2. Request 0.5 free Devnet SOL for that burner public key at https://faucet.solana.com
# 3. Re-run live Devnet proof (auto-executes createMarket -> swap -> 0%-fee yesToNo -> Commitment Vault!)
$env:NODE_USE_ENV_PROXY="1"
npm run proof

# 4. Run full local verification suite
npm run typecheck
npm run build
npm test
npm run drill
```

---

## Step 3: Push Public Repo, Record `<= 3 min` Video & Submit (`~10 min`)

1. **Create & push public GitHub repository** (pre-commit / pre-push privacy hooks are already installed; never pass `--no-verify`):
   ```powershell
   git status --short
   gh repo create perpshield --public --source=. --remote=origin --push
   ```
2. **Record `<= 2m 45s` demo video** following [DEMO_SCRIPT.md](./DEMO_SCRIPT.md):
   - Launch `npm run dashboard`, open `http://127.0.0.1:8787`, record `1920x1080` walkthrough, and upload to YouTube (Unlisted/Public) or Loom.
3. **Submit on Hackathon Portal** (`https://hackathons.solana.com/hackathons/perps-and-prediction-markets/submit`) before **`2026-12-08 21:00 UTC`**:
   - Paste title, tagline, description, and links from [SUBMISSION_COPY.md](./SUBMISSION_COPY.md).
   - Upload `assets/featured-banner.png` (`1280x640`).
   - **IMPORTANT — Tick Sponsor Track:** **`Best use of the pm-AMM by PREDICT`** (`$1,000` USDC on-chain escrow bounty).
   - Attach public GitHub URL, Demo Video URL, and Solscan Devnet tx links from `.perpshield/devnet-proof.md`.
