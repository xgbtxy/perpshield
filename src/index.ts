import { BN } from '@anchor-lang/core';
import { PmAmmClient } from '@pm-amm/sdk';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { Connection, PublicKey } from '@solana/web3.js';

export const PM_AMM_PROGRAM_ID = new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
export const DEVNET_MUSDC_MINT = new PublicKey('3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ');
export const MAINNET_USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const DEFAULT_DEVNET_RPC = 'https://api.devnet.solana.com';
export const DEVNET_FAUCET_URL = 'https://pm-amm-devnet.vercel.app/api/faucet';
export const USDC_DECIMALS = 6;
export const USDC_SCALE = 1_000_000;

export function createReadOnlyPmAmmClient(rpcUrl: string = DEFAULT_DEVNET_RPC): PmAmmClient {
  const connection = new Connection(rpcUrl, 'confirmed');
  return PmAmmClient.readOnly(connection, PM_AMM_PROGRAM_ID, DEVNET_MUSDC_MINT);
}

export function usdcToMicro(amountUsdc: number): BN {
  return new BN(Math.round(amountUsdc * USDC_SCALE));
}

export { TOKEN_PROGRAM_ID };
