import fs from 'node:fs';
import type { SwapDirection } from '@pm-amm/sdk';
import { USDC_SCALE } from './config/constants';
import { runAdversarialDrill } from './drill/adversarial-drill';
import {
  PerpShieldPmAmmClient,
  compareFlipVsTwoLegUsdc,
  quoteFeeAwareSwap,
} from './pm-amm/client';
import { compareAmmModels, planPerpHedge } from './pm-amm/lvr';
import { PerpShieldPolicyGuard } from './policy/guard';
import { checkDevnetProof, getSavedProofPaths, runLiveDevnetProof } from './proof-helper';
import { probeRpcTelemetry, resolveRpcConfig } from './rpc/transport';

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function getOption(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const command = argv[0] || 'status';
  const asJson = hasFlag(argv, '--json');
  const allowMainnet = hasFlag(argv, '--allow-mainnet');

  if (command === 'status') {
    const rpcConfig = resolveRpcConfig(process.env, allowMainnet);
    const telemetry = await probeRpcTelemetry(rpcConfig);
    if (asJson) {
      console.log(JSON.stringify(telemetry, null, 2));
    } else {
      console.log(`PerpShield RPC Status (${telemetry.provider} | ${telemetry.cluster})`);
      console.log(`  Endpoint : ${telemetry.endpoint}`);
      console.log(`  Reachable: ${telemetry.reachable} | Slot: ${telemetry.slot ?? 'n/a'} | RTT: ${telemetry.rttMs}ms`);
      if (telemetry.error) console.log(`  Error    : ${telemetry.error}`);
    }
    return telemetry.reachable ? 0 : 1;
  }

  if (command === 'markets') {
    const limit = Number(getOption(argv, '--limit') ?? 10);
    const client = PerpShieldPmAmmClient.readOnly({ allowMainnet });
    const scan = await client.fetchActiveMarkets(limit);
    if (asJson) {
      console.log(JSON.stringify(scan, null, 2));
    } else {
      console.log(
        `PerpShield Live Devnet Markets | slot=${scan.slot} | decoded=${scan.totalDecoded} | active=${scan.activeCount}`,
      );
      for (const m of scan.markets) {
        console.log(
          `  - ${m.marketPda} | YES=${(m.yesPrice * 100).toFixed(1)}% | L_eff=$${m.lEffUsdc.toFixed(1)} | V=$${m.poolValueUsdc.toFixed(1)} | "${m.name}"`,
        );
      }
    }
    return 0;
  }

  if (command === 'quote') {
    const marketPda = getOption(argv, '--market');
    const direction = (getOption(argv, '--direction') ?? 'usdcToYes') as SwapDirection;
    const amountUsdc = Number(getOption(argv, '--amount') ?? 25);
    const slippageBps = Number(getOption(argv, '--slippage-bps') ?? 100);

    const client = PerpShieldPmAmmClient.readOnly({ allowMainnet });
    const market = marketPda
      ? await client.fetchMarketSnapshot(marketPda)
      : (await client.fetchActiveMarkets(1)).markets[0];
    if (!market) {
      console.error('No active market found.');
      return 1;
    }

    const quote = quoteFeeAwareSwap(market, direction, Math.floor(amountUsdc * USDC_SCALE), slippageBps);
    const flipCmp = compareFlipVsTwoLegUsdc(market, 'yes', Math.floor(amountUsdc * USDC_SCALE), slippageBps);
    const guard = new PerpShieldPolicyGuard({ allowMainnet });
    const verdict = guard.evaluate({
      market,
      direction,
      amountInMicro: Math.floor(amountUsdc * USDC_SCALE),
      proposedMinOutputMicro: quote.minOutputMicro,
      currentSlot: market.fetchedSlot,
    });

    const out = { market: { pda: market.marketPda, name: market.name, yesPrice: market.yesPrice }, quote, flipCmp, verdict };
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Quote on "${market.name}" (${market.marketPda})`);
      console.log(`  Direction     : ${quote.direction} (fee=${quote.feeBps} bps, zeroFeeFlip=${quote.isZeroFeeFlip})`);
      console.log(`  Input         : ${quote.amountInHuman.toFixed(2)} (${quote.amountInMicro} micro)`);
      console.log(`  Expected Out  : ${quote.expectedOutputHuman.toFixed(4)} | Safe minOutputMicro: ${quote.minOutputMicro}`);
      console.log(`  Impact        : ${quote.priceImpactBps} bps | Policy Verdict: ${verdict.action}`);
      console.log(`  0%-Fee Flip   : ${flipCmp.directDirection} saves ${flipCmp.savingsBps} bps vs 2-leg USDC flip`);
    }
    return 0;
  }

  if (command === 'curves') {
    const deposit = Number(getOption(argv, '--deposit') ?? 10_000);
    const days = Number(getOption(argv, '--days') ?? 7);
    const trade = Number(getOption(argv, '--trade') ?? 250);
    const report = compareAmmModels({
      initialDepositUsdc: deposit,
      durationDays: days,
      remainingDays: days / 2,
      referenceTradeUsdc: trade,
    });
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `pm-AMM vs CPMM vs LMSR Benchmark (V0=$${report.initialDepositUsdc}, T=${report.durationDays}d, trade=$${report.referenceTradeUsdc})`,
      );
      console.log(
        `  LVR Spread across P=[0.10..0.90]: pm-AMM=${report.pmAmmLvrSpreadPctPts}% pts (UNIFORM) | CPMM=${report.cpmmLvrSpreadPctPts}% pts | LMSR=${report.lmsrLvrSpreadPctPts}% pts`,
      );
      for (const row of report.byPrice) {
        console.log(
          `  P=${(row.price * 100).toFixed(0).padStart(2)}% | LVR%/d: pm=${row.pmAmmLvrPctPerDay.toFixed(2)}% cpmm=${row.cpmmLvrPctPerDay.toFixed(2)}% lmsr=${row.lmsrLvrPctPerDay.toFixed(2)}% | Impact(bps): pm=${row.pmAmmImpactBps} cpmm=${row.cpmmImpactBps} lmsr=${row.lmsrImpactBps}`,
        );
      }
    }
    return 0;
  }

  if (command === 'hedge-plan') {
    const notional = Number(getOption(argv, '--notional') ?? 5_000);
    const leverage = Number(getOption(argv, '--leverage') ?? 10);
    const mark = Number(getOption(argv, '--mark') ?? 215);
    const liq = Number(getOption(argv, '--liq') ?? 196);
    const prob = Number(getOption(argv, '--prob') ?? 0.38);
    const plan = planPerpHedge(
      {
        asset: 'SOL-PERP',
        side: 'long',
        notionalUsdc: notional,
        leverage,
        entryPrice: mark,
        markPrice: mark,
        liquidationPrice: liq,
        impliedEventProb: prob,
      },
      { yesPrice: prob, lEffUsdc: 18_500, remainingSecs: 3 * 86_400, durationSecs: 7 * 86_400 },
    );
    console.log(asJson ? JSON.stringify(plan, null, 2) : plan.rationale);
    return 0;
  }

  if (command === 'drill') {
    const report = runAdversarialDrill();
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('========================================================================');
      console.log(' PerpShield 6-Vector Adversarial Perp / pm-AMM Stress Drill');
      console.log('========================================================================');
      for (const v of report.vectors) {
        console.log(
          ` [${v.status.padEnd(7)}] ${v.vector} — ${v.title} | rules=${v.triggeredRules.join(', ')} | retained=$${v.valueRetainedUsdc}/$${v.atRiskUsdc}`,
        );
      }
      console.log('------------------------------------------------------------------------');
      console.log(
        ` RESULT: ${report.blockedCount}/${report.totalVectors} BLOCKED | SCORE: ${report.score}/100 | VALUE RETAINED: ${report.valueRetainedPct}% ($${report.totalValueRetainedUsdc}/$${report.totalAtRiskUsdc})`,
      );
      console.log('========================================================================');
    }
    return report.allPassed ? 0 : 1;
  }

  if (command === 'proof') {
    if (hasFlag(argv, '--check')) {
      const check = await checkDevnetProof();
      if (asJson) {
        console.log(JSON.stringify(check, null, 2));
      } else {
        console.log(`PerpShield Devnet Proof Check: ${check.ok ? 'PASS' : 'FAIL'}`);
        console.log(
          `  RPC Reachable: ${check.liveRpcReachable} | Program Executable: ${check.programExecutable} | Slot: ${check.slot ?? 'n/a'}`,
        );
        console.log(
          `  Markets Decoded: ${check.totalMarketsDecoded} (${check.activeMarketsCount} active) | Saved Proof: ${check.savedProofPresent}`,
        );
        if (check.savedProof) {
          console.log(
            `  Saved Mode: ${check.savedProof.proofMode} | Burner: ${check.savedProof.walletPubkey} | Txs: ${check.savedProof.onChainTransactions.length}`,
          );
        }
      }
      return check.ok ? 0 : 1;
    }

    const proof = await runLiveDevnetProof();
    const paths = getSavedProofPaths();
    if (asJson) {
      console.log(JSON.stringify(proof, null, 2));
    } else {
      console.log(`PerpShield Live Devnet Proof Completed (${proof.proofMode})`);
      console.log(`  Slot         : ${proof.slot ?? 'n/a'} (${proof.rpcProvider})`);
      console.log(`  Program      : ${proof.programId} (executable=${proof.programExecutable})`);
      console.log(`  Markets      : ${proof.totalMarketsDecoded} decoded / ${proof.activeMarketsCount} active`);
      console.log(`  Burner Pubkey: ${proof.walletPubkey}`);
      console.log(`  Balances     : ${proof.mUsdcBalance.toFixed(2)} mUSDC | ${proof.solBalance.toFixed(4)} SOL`);
      console.log(`  Transactions : ${proof.onChainTransactions.length}`);
      for (const tx of proof.onChainTransactions) {
        console.log(`    * ${tx.step}: ${tx.solscanUrl}`);
      }
      console.log(`  Saved Report : ${paths.mdPath}`);
    }
    return proof.programExecutable && proof.totalMarketsDecoded > 0 ? 0 : 1;
  }

  console.log('Usage: tsx src/cli.ts <status|markets|quote|curves|hedge-plan|drill|proof> [--check] [--json]');
  return 0;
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
  runCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
