import { PublicKey } from '@solana/web3.js';
import { SWAP_FEE_BPS } from '@pm-amm/sdk';

export type SolanaClusterName = 'devnet' | 'mainnet-beta' | 'testnet' | 'localnet';

/** Branded numeric types to prevent mixing human USDC and raw 6-dp micro-units. */
export type HumanUsdc = number & { readonly __brand: 'HumanUsdc' };
export type MicroUnits = number & { readonly __brand: 'MicroUnits' };

/** Verified $PREDICT pm-AMM Anchor Program ID (Devnet + Mainnet-beta). */
export const PM_AMM_PROGRAM_ID = new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');

/** Verified Devnet mock USDC collateral mint (6 decimals). */
export const DEVNET_MUSDC_MINT = new PublicKey('3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ');

/** Verified Mainnet Circle USDC mint (6 decimals) — HARD-BLOCKED unless --allow-mainnet. */
export const MAINNET_USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

/** Current on-chain Market account dataSize for filtering legacy layouts. */
export const MARKET_ACCOUNT_DATA_SIZE = 443;

export const DEFAULT_DEVNET_RPC = 'https://api.devnet.solana.com';
export const DEFAULT_DEVNET_WS = 'wss://api.devnet.solana.com/';
export const DEVNET_FAUCET_URL = 'https://pm-amm-devnet.vercel.app/api/faucet';
export const SOLSCAN_BASE_URL = 'https://solscan.io';

export const USDC_DECIMALS = 6;
export const USDC_SCALE = 1_000_000;
export const PM_AMM_USDC_FEE_BPS = SWAP_FEE_BPS; // 200 bps (2%) on USDC legs; 0 bps on yesToNo/noToYes
export const BPS_DENOMINATOR = 10_000;

export function asHumanUsdc(value: number): HumanUsdc {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid HumanUsdc amount: ${value}`);
  }
  return value as HumanUsdc;
}

export function asMicroUnits(value: number): MicroUnits {
  if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throw new RangeError(`Invalid MicroUnits integer: ${value}`);
  }
  return value as MicroUnits;
}

export function humanToMicro(amountUsdc: number): MicroUnits {
  if (!Number.isFinite(amountUsdc) || amountUsdc < 0) {
    throw new RangeError(`Invalid USDC amount for micro conversion: ${amountUsdc}`);
  }
  return Math.floor(amountUsdc * USDC_SCALE) as MicroUnits;
}

export function microToHuman(amountMicro: number): HumanUsdc {
  if (!Number.isFinite(amountMicro) || amountMicro < 0) {
    throw new RangeError(`Invalid micro amount for USDC conversion: ${amountMicro}`);
  }
  return (amountMicro / USDC_SCALE) as HumanUsdc;
}

export function isMainnetMint(mint: PublicKey | string): boolean {
  const base58 = typeof mint === 'string' ? mint : mint.toBase58();
  return base58 === MAINNET_USDC_MINT.toBase58();
}

export function assertClusterSafety(opts: {
  cluster?: SolanaClusterName;
  collateralMint: PublicKey | string;
  rpcUrl?: string;
  allowMainnet?: boolean;
}): void {
  const cluster = opts.cluster ?? 'devnet';
  const allowMainnet = Boolean(opts.allowMainnet);
  const rpcLooksMainnet = Boolean(
    opts.rpcUrl && /mainnet/i.test(opts.rpcUrl) && !/devnet/i.test(opts.rpcUrl),
  );
  if (!allowMainnet && (cluster === 'mainnet-beta' || isMainnetMint(opts.collateralMint) || rpcLooksMainnet)) {
    throw new Error(
      'MainnetSafetyLock: Mainnet USDC / mainnet-beta execution is hard-blocked by default. Pass explicit --allow-mainnet to override.',
    );
  }
}

export function solscanTxLink(signature: string, cluster: SolanaClusterName = 'devnet'): string {
  return cluster === 'mainnet-beta'
    ? `${SOLSCAN_BASE_URL}/tx/${signature}`
    : `${SOLSCAN_BASE_URL}/tx/${signature}?cluster=${cluster}`;
}

export function solscanAccountLink(address: string, cluster: SolanaClusterName = 'devnet'): string {
  return cluster === 'mainnet-beta'
    ? `${SOLSCAN_BASE_URL}/account/${address}`
    : `${SOLSCAN_BASE_URL}/account/${address}?cluster=${cluster}`;
}
