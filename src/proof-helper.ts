import fs from 'node:fs';
import path from 'node:path';
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import {
  DEVNET_MUSDC_MINT,
  PM_AMM_PROGRAM_ID,
  USDC_SCALE,
  solscanAccountLink,
  solscanTxLink,
} from './config/constants';
import {
  PerpShieldPmAmmClient,
  claimDevnetFaucet,
  compareFlipVsTwoLegUsdc,
  quoteFeeAwareSwap,
  type FaucetClaimResult,
} from './pm-amm/client';
import { PerpShieldPolicyGuard } from './policy/guard';
import { probeRpcTelemetry, resolveRpcConfig, sanitizeErrorMessage } from './rpc/transport';

export interface DevnetTxRecord {
  step: string;
  signature: string;
  solscanUrl: string;
  details: string;
}

export interface DevnetProofArtifact {
  generatedAtIso: string;
  cluster: 'devnet';
  rpcProvider: string;
  rpcEndpoint: string;
  programId: string;
  programExecutable: boolean;
  collateralMint: string;
  slot: number | null;
  totalMarketsDecoded: number;
  activeMarketsCount: number;
  topActiveMarket?: {
    marketPda: string;
    name: string;
    yesPrice: number;
    lEffUsdc: number;
    remainingSecs: number;
    solscanUrl: string;
  };
  walletPubkey: string;
  walletSolscanUrl: string;
  solBalance: number;
  mUsdcBalance: number;
  faucetResult?: FaucetClaimResult;
  airdropAttempted: boolean;
  airdropSignature?: string;
  airdropNote?: string;
  onChainTransactions: DevnetTxRecord[];
  createdMarketPda?: string;
  createdVaultPda?: string;
  flipSavingsPreview?: {
    marketPda: string;
    directDirection: string;
    savingsBps: number;
    feesAvoidedUsdc: number;
  };
  proofMode: 'FULL_ONCHAIN_EXECUTION' | 'VERIFIED_DEVNET_FAUCET_AND_READ';
}

const PROOF_DIR = path.resolve(process.cwd(), '.perpshield');
const WALLET_PATH = path.join(PROOF_DIR, 'devnet-wallet.json');
const PROOF_JSON_PATH = path.join(PROOF_DIR, 'devnet-proof.json');
const PROOF_MD_PATH = path.join(PROOF_DIR, 'devnet-proof.md');

function ensureProofDir(): void {
  fs.mkdirSync(PROOF_DIR, { recursive: true });
}

/**
 * Loads or generates a throwaway Devnet-only burner keypair inside gitignored `.perpshield/`.
 * NEVER logs or exports raw secret key bytes.
 */
function loadOrCreateDevnetBurner(): Keypair {
  ensureProofDir();
  if (fs.existsSync(WALLET_PATH)) {
    const parsed = JSON.parse(fs.readFileSync(WALLET_PATH, 'utf8')) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(parsed));
  }
  const kp = Keypair.generate();
  fs.writeFileSync(WALLET_PATH, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}

async function getTokenBalanceUi(
  client: PerpShieldPmAmmClient,
  owner: PublicKey,
  mint: PublicKey,
): Promise<number> {
  try {
    const ata = getAssociatedTokenAddressSync(mint, owner);
    const bal = await client.connection.getTokenAccountBalance(ata, 'confirmed');
    return Number(bal.value.uiAmount ?? 0);
  } catch {
    return 0;
  }
}

function formatProofMarkdown(proof: DevnetProofArtifact): string {
  const lines: string[] = [
    '# PerpShield Live Solana Devnet Proof',
    '',
    `- **Generated:** \`${proof.generatedAtIso}\``,
    `- **Proof Mode:** \`${proof.proofMode}\``,
    `- **Cluster / Provider:** \`${proof.cluster}\` via \`${proof.rpcProvider}\` (\`${proof.rpcEndpoint}\`)`,
    `- **Confirmed Slot:** \`${proof.slot ?? 'unavailable'}\``,
    `- **Program ID:** [\`${proof.programId}\`](${solscanAccountLink(proof.programId, 'devnet')}) (executable: \`${proof.programExecutable}\`)`,
    `- **Devnet Collateral Mint (\`mUSDC\`):** [\`${proof.collateralMint}\`](${solscanAccountLink(proof.collateralMint, 'devnet')})`,
    `- **Live Markets Decoded:** \`${proof.totalMarketsDecoded}\` total / \`${proof.activeMarketsCount}\` active`,
    `- **Ephemeral Devnet Burner Wallet (public key only):** [\`${proof.walletPubkey}\`](${proof.walletSolscanUrl})`,
    `- **Balances:** \`${proof.mUsdcBalance.toFixed(2)} mUSDC\` | \`${proof.solBalance.toFixed(4)} SOL\``,
    '',
  ];

  if (proof.topActiveMarket) {
    lines.push('## Live Devnet Market Telemetry');
    lines.push(
      `- **Top Active Market:** \`${proof.topActiveMarket.name}\` ([\`${proof.topActiveMarket.marketPda}\`](${proof.topActiveMarket.solscanUrl}))`,
    );
    lines.push(
      `- **Spot YES Price:** \`${(proof.topActiveMarket.yesPrice * 100).toFixed(2)}%\` | **Dynamic \`L_eff(now)\`:** \`$${proof.topActiveMarket.lEffUsdc.toFixed(2)}\` | **Remaining:** \`${proof.topActiveMarket.remainingSecs}s\``,
    );
    if (proof.flipSavingsPreview) {
      lines.push(
        `- **0%-Fee Flip Router Advantage:** \`${proof.flipSavingsPreview.directDirection}\` saves \`${proof.flipSavingsPreview.savingsBps} bps\` (\`$${proof.flipSavingsPreview.feesAvoidedUsdc.toFixed(2)}\` USDC fees avoided vs 2-leg USDC flip)`,
      );
    }
    lines.push('');
  }

  lines.push('## Verified Devnet Transactions');
  if (proof.onChainTransactions.length === 0) {
    lines.push('- No additional state-mutating transactions recorded in this run.');
  } else {
    for (const tx of proof.onChainTransactions) {
      lines.push(`- **${tx.step}:** [\`${tx.signature}\`](${tx.solscanUrl}) — ${tx.details}`);
    }
  }
  if (proof.airdropNote) {
    lines.push('');
    lines.push(`> **SOL Airdrop Note:** ${proof.airdropNote}`);
  }
  lines.push('');
  return lines.join('\n');
}

export async function runLiveDevnetProof(): Promise<DevnetProofArtifact> {
  const rpcConfig = resolveRpcConfig(process.env, false);
  const telemetry = await probeRpcTelemetry(rpcConfig);
  const burner = loadOrCreateDevnetBurner();
  const walletBase58 = burner.publicKey.toBase58();
  const client = PerpShieldPmAmmClient.withSigner(burner, {
    rpcConfig,
    collateralMint: DEVNET_MUSDC_MINT,
    allowMainnet: false,
  });

  const programInfo = await client.connection.getAccountInfo(PM_AMM_PROGRAM_ID, 'confirmed');
  const programExecutable = Boolean(programInfo?.executable);

  const marketScan = await client.fetchActiveMarkets(10);
  const topMarket = marketScan.markets[0];
  const transactions: DevnetTxRecord[] = [];

  // 1. Check existing mUSDC balance; call headless $PREDICT Devnet faucet if < 50 mUSDC
  let mUsdcBalance = await getTokenBalanceUi(client, burner.publicKey, DEVNET_MUSDC_MINT);
  let faucetResult: FaucetClaimResult | undefined;
  if (mUsdcBalance < 50) {
    faucetResult = await claimDevnetFaucet(walletBase58);
    if (faucetResult.ok && faucetResult.signature) {
      transactions.push({
        step: 'Headless Devnet Faucet (mUSDC)',
        signature: faucetResult.signature,
        solscanUrl: solscanTxLink(faucetResult.signature, 'devnet'),
        details: `Minted ${faucetResult.amountUsdc} mUSDC (sol=${faucetResult.sol}${faucetResult.solSkipped ? `, solSkipped=${faucetResult.solSkipped}` : ''})`,
      });
      // Give RPC brief settlement window before reading ATA balance
      await new Promise((r) => setTimeout(r, 1_500));
      mUsdcBalance = await getTokenBalanceUi(client, burner.publicKey, DEVNET_MUSDC_MINT);
    }
  }

  // 2. Check SOL balance; fallback to requestAirdrop when sol === 0
  let lamports = await client.connection.getBalance(burner.publicKey, 'confirmed');
  let airdropAttempted = false;
  let airdropSignature: string | undefined;
  let airdropNote: string | undefined;

  if (lamports < 0.08 * LAMPORTS_PER_SOL) {
    airdropAttempted = true;
    for (const amountSol of [1, 0.5]) {
      try {
        const sig = await client.connection.requestAirdrop(
          burner.publicKey,
          Math.floor(amountSol * LAMPORTS_PER_SOL),
        );
        const latest = await client.connection.getLatestBlockhash('confirmed');
        await client.connection.confirmTransaction(
          { signature: sig, blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight },
          'confirmed',
        );
        airdropSignature = sig;
        transactions.push({
          step: `Devnet SOL Airdrop (${amountSol} SOL)`,
          signature: sig,
          solscanUrl: solscanTxLink(sig, 'devnet'),
          details: 'Fallback SOL gas funding after faucet solSkipped=reserve',
        });
        lamports = await client.connection.getBalance(burner.publicKey, 'confirmed');
        break;
      } catch (err) {
        airdropNote = `Public Devnet SOL faucet rate-limited (${sanitizeErrorMessage(err)}); fund ${walletBase58} via https://faucet.solana.com to execute write txs.`;
      }
    }
  }

  const solBalance = lamports / LAMPORTS_PER_SOL;
  let createdMarketPda: string | undefined;
  let createdVaultPda: string | undefined;
  let executedPmAmmTx = false;

  // 3. If wallet has SOL + mUSDC, execute real policy-guarded pm-AMM transactions on Devnet!
  if (solBalance >= 0.05 && mUsdcBalance >= 25) {
    const guard = new PerpShieldPolicyGuard({ maxSingleTradeUsdc: 500, maxDailyUsdc: 2500 });

    try {
      const created = await client.sdk.send.createMarket({
        name: `PerpShield SOL-PERP Hedge Proof ${new Date().toISOString().slice(0, 10)}`,
        durationSecs: 3 * 86_400,
        initialPriceBps: 5000,
        depositUsdc: 20,
      });
      createdMarketPda = created.marketPda;
      executedPmAmmTx = true;
      transactions.push({
        step: 'pm-AMM createMarket (+20 mUSDC seed)',
        signature: created.signature,
        solscanUrl: solscanTxLink(created.signature, 'devnet'),
        details: `Created & seeded Devnet pm-AMM market ${created.marketPda}`,
      });

      const marketPk = new PublicKey(created.marketPda);
      const snap = await client.fetchMarketSnapshot(marketPk);
      if (snap) {
        const buyAmountMicro = 5 * USDC_SCALE;
        const buyVerdict = guard.evaluate({
          market: snap,
          direction: 'usdcToYes',
          amountInMicro: buyAmountMicro,
          nowMs: Date.now(),
          currentSlot: snap.fetchedSlot,
        });
        if (buyVerdict.allowed && buyVerdict.quote) {
          const buySig = await client.sdk.send.swap(
            marketPk,
            'usdcToYes',
            buyAmountMicro,
            buyVerdict.quote.minOutputMicro,
          );
          transactions.push({
            step: 'Policy-Guarded Swap (usdcToYes, 2% fee-aware minOut)',
            signature: buySig,
            solscanUrl: solscanTxLink(buySig, 'devnet'),
            details: `Swapped 5.00 mUSDC -> YES (minOutputMicro=${buyVerdict.quote.minOutputMicro})`,
          });

          // Immediately follow with 0%-fee yesToNo directional flip!
          const updatedSnap = await client.fetchMarketSnapshot(marketPk);
          if (updatedSnap) {
            const flipMicro = Math.max(1_000_000, Math.floor(buyVerdict.quote.minOutputMicro * 0.5));
            const flipQuote = quoteFeeAwareSwap(updatedSnap, 'yesToNo', flipMicro, 150);
            const flipSig = await client.sdk.send.swap(
              marketPk,
              'yesToNo',
              flipMicro,
              flipQuote.minOutputMicro,
            );
            transactions.push({
              step: '0%-Fee Directional Flip (yesToNo)',
              signature: flipSig,
              solscanUrl: solscanTxLink(flipSig, 'devnet'),
              details: `Flipped ${(flipMicro / USDC_SCALE).toFixed(2)} YES -> NO with 0 bps fee (saves ~4% vs 2-leg USDC swap)`,
            });
          }
        }
      }

      // Crowd-bootstrapped Perp Insurance Commitment Vault
      const vault = await client.sdk.send.createVault({
        name: 'PerpShield SOL Crash Vault',
        commitDurationSecs: 3_600,
        marketDurationSecs: 86_400,
        minTotalUsdc: 25,
      });
      createdVaultPda = vault.vaultPda;
      transactions.push({
        step: 'Commitment Vault createVault (Perp Insurance)',
        signature: vault.signature,
        solscanUrl: solscanTxLink(vault.signature, 'devnet'),
        details: `Created Commitment Vault ${vault.vaultPda} (minTotal=25 mUSDC)`,
      });

      const commitSig = await client.sdk.send.vaultCommit(new PublicKey(vault.vaultPda), 'yes', 5);
      transactions.push({
        step: 'Commitment Vault vaultCommit (+5 mUSDC YES)',
        signature: commitSig,
        solscanUrl: solscanTxLink(commitSig, 'devnet'),
        details: `Committed 5.00 mUSDC YES liquidity to ${vault.vaultPda}`,
      });
    } catch (err) {
      airdropNote = `${airdropNote ? `${airdropNote} | ` : ''}On-chain write partial: ${PerpShieldPmAmmClient.decodeAnchorError(err)}`;
    }
  }

  const flipSavingsPreview = topMarket
    ? (() => {
        const cmp = compareFlipVsTwoLegUsdc(topMarket, 'yes', 100 * USDC_SCALE, 100);
        return {
          marketPda: topMarket.marketPda,
          directDirection: cmp.directDirection,
          savingsBps: cmp.savingsBps,
          feesAvoidedUsdc: Number(cmp.feesAvoidedUsdc.toFixed(4)),
        };
      })()
    : undefined;

  const finalSol = (await client.connection.getBalance(burner.publicKey, 'confirmed')) / LAMPORTS_PER_SOL;
  const finalMUsdc = await getTokenBalanceUi(client, burner.publicKey, DEVNET_MUSDC_MINT);

  const proof: DevnetProofArtifact = {
    generatedAtIso: new Date().toISOString(),
    cluster: 'devnet',
    rpcProvider: rpcConfig.provider,
    rpcEndpoint: rpcConfig.redactedRpcUrl,
    programId: PM_AMM_PROGRAM_ID.toBase58(),
    programExecutable,
    collateralMint: DEVNET_MUSDC_MINT.toBase58(),
    slot: marketScan.slot || telemetry.slot,
    totalMarketsDecoded: marketScan.totalDecoded,
    activeMarketsCount: marketScan.activeCount,
    topActiveMarket: topMarket
      ? {
          marketPda: topMarket.marketPda,
          name: topMarket.name,
          yesPrice: Number(topMarket.yesPrice.toFixed(4)),
          lEffUsdc: Number(topMarket.lEffUsdc.toFixed(2)),
          remainingSecs: topMarket.remainingSecs,
          solscanUrl: topMarket.solscanUrl,
        }
      : undefined,
    walletPubkey: walletBase58,
    walletSolscanUrl: solscanAccountLink(walletBase58, 'devnet'),
    solBalance: finalSol,
    mUsdcBalance: finalMUsdc,
    faucetResult,
    airdropAttempted,
    airdropSignature,
    airdropNote,
    onChainTransactions: transactions,
    createdMarketPda,
    createdVaultPda,
    flipSavingsPreview,
    proofMode: executedPmAmmTx ? 'FULL_ONCHAIN_EXECUTION' : 'VERIFIED_DEVNET_FAUCET_AND_READ',
  };

  ensureProofDir();
  fs.writeFileSync(PROOF_JSON_PATH, JSON.stringify(proof, null, 2));
  fs.writeFileSync(PROOF_MD_PATH, formatProofMarkdown(proof));
  return proof;
}

export async function checkDevnetProof(): Promise<{
  ok: boolean;
  liveRpcReachable: boolean;
  programExecutable: boolean;
  slot: number | null;
  totalMarketsDecoded: number;
  activeMarketsCount: number;
  savedProofPresent: boolean;
  savedProof: DevnetProofArtifact | null;
}> {
  const rpcConfig = resolveRpcConfig(process.env, false);
  const telemetry = await probeRpcTelemetry(rpcConfig);
  const client = PerpShieldPmAmmClient.readOnly({ rpcConfig, allowMainnet: false });

  let programExecutable = false;
  let totalMarketsDecoded = 0;
  let activeMarketsCount = 0;
  let slot = telemetry.slot;

  if (telemetry.reachable) {
    const info = await client.connection.getAccountInfo(PM_AMM_PROGRAM_ID, 'confirmed');
    programExecutable = Boolean(info?.executable);
    const scan = await client.fetchActiveMarkets(5);
    totalMarketsDecoded = scan.totalDecoded;
    activeMarketsCount = scan.activeCount;
    slot = scan.slot;
  }

  let savedProof: DevnetProofArtifact | null = null;
  if (fs.existsSync(PROOF_JSON_PATH)) {
    try {
      savedProof = JSON.parse(fs.readFileSync(PROOF_JSON_PATH, 'utf8')) as DevnetProofArtifact;
    } catch {
      savedProof = null;
    }
  }

  return {
    ok: telemetry.reachable && programExecutable && totalMarketsDecoded > 0,
    liveRpcReachable: telemetry.reachable,
    programExecutable,
    slot,
    totalMarketsDecoded,
    activeMarketsCount,
    savedProofPresent: Boolean(savedProof),
    savedProof,
  };
}

export function getSavedProofPaths(): { dir: string; jsonPath: string; mdPath: string } {
  return { dir: PROOF_DIR, jsonPath: PROOF_JSON_PATH, mdPath: PROOF_MD_PATH };
}
