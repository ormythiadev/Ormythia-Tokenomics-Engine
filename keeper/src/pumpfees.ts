// Permissionless creator-fee payout for coins whose Pump fee-sharing config pins
// 100% of creator fees to the revenue PDA (verified on a mainnet fork:
// keeper/scripts/dev/fork-fee-sharing.ts). Anyone can call these; the SOL can only
// go to the locked shareholder.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Program } from "@anchor-lang/core";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";

export const PUMP_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const PUMP_FEES_PROGRAM = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const idl = (n: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../idls/${n}.json`, import.meta.url)), "utf8"));
const pda = (seeds: Buffer[], prog: PublicKey) => PublicKey.findProgramAddressSync(seeds, prog)[0];

export function sharingConfigOf(mint: PublicKey): PublicKey {
  return pda([Buffer.from("sharing-config"), mint.toBuffer()], PUMP_FEES_PROGRAM);
}

/** Bonding-curve creator fees: sweep into the sharing config's vault, then distribute to shareholders. */
export async function buildSweepAndDistribute(
  provider: AnchorProvider,
  payer: PublicKey,
  mint: PublicKey,
  shareholders: PublicKey[],
): Promise<TransactionInstruction[]> {
  const pump: any = new Program(idl("pump"), provider);
  const bondingCurve = pda([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM);
  const sharingConfig = sharingConfigOf(mint);
  const creatorVault = pda([Buffer.from("creator-vault"), sharingConfig.toBuffer()], PUMP_PROGRAM);
  const sweep = await pump.methods
    .sweepCreatorFee()
    .accountsPartial({ payer, baseMint: mint, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID, bondingCurve, recipient: creatorVault })
    .instruction();
  const distribute = await pump.methods
    .distributeCreatorFeesV2(false)
    .accountsPartial({ payer, mint, bondingCurve, sharingConfig, creatorVault, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(shareholders.map((k) => ({ pubkey: k, isSigner: false, isWritable: true })))
    .instruction();
  return [sweep, distribute];
}

export const PUMP_AMM_PROGRAM = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");

/**
 * Post-graduation creator fees (verified on a mainnet fork: fork-graduated-fees.ts):
 * PumpSwap sweep_creator_fee → transfer_creator_fees_to_pump_v2 → pump distribute_creator_fees_v2.
 */
export async function buildPostGradCollect(
  provider: AnchorProvider,
  payer: PublicKey,
  mint: PublicKey,
  pool: PublicKey,
  globalConfig: PublicKey,
  poolQuoteVault: PublicKey,
  shareholders: PublicKey[],
): Promise<TransactionInstruction[]> {
  const amm: any = new Program(idl("pump_amm"), provider);
  const pump: any = new Program(idl("pump"), provider);
  const sharingConfig = sharingConfigOf(mint);
  const vaultAuth = pda([Buffer.from("creator_vault"), sharingConfig.toBuffer()], PUMP_AMM_PROGRAM);
  const { getAssociatedTokenAddressSync } = await import("@solana/spl-token");
  const sweep = await amm.methods
    .sweepCreatorFee()
    .accountsPartial({
      payer, globalConfig, pool, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID, poolQuoteTokenAccount: poolQuoteVault,
      recipient: vaultAuth, recipientTokenAccount: getAssociatedTokenAddressSync(NATIVE_MINT, vaultAuth, true, TOKEN_PROGRAM_ID),
    })
    .instruction();
  const transfer = await amm.methods
    .transferCreatorFeesToPumpV2()
    .accountsPartial({ payer, quoteMint: NATIVE_MINT, tokenProgram: TOKEN_PROGRAM_ID, coinCreator: sharingConfig })
    .instruction();
  const bondingCurve = pda([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM);
  const creatorVault = pda([Buffer.from("creator-vault"), sharingConfig.toBuffer()], PUMP_PROGRAM);
  const distribute = await pump.methods
    .distributeCreatorFeesV2(false)
    .accountsPartial({ payer, mint, bondingCurve, sharingConfig, creatorVault, quoteMint: NATIVE_MINT, quoteTokenProgram: TOKEN_PROGRAM_ID })
    .remainingAccounts(shareholders.map((k) => ({ pubkey: k, isSigner: false, isWritable: true })))
    .instruction();
  return [sweep, transfer, distribute];
}
