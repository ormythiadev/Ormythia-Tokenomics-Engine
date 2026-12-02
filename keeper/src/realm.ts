// Create the token holders' Realms DAO (SPL Governance) for a coin.
// Pump coins are Token-2022: SPL Governance ≥3.1.2 supports that, but the JS SDK hard-codes the
// classic Token program in create_realm's slot 6 — we swap in the mint's real token program.
import { BN } from "@anchor-lang/core";
import { Connection, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { MintMaxVoteWeightSource, withCreateRealm } from "@solana/spl-governance";

export const SPL_GOVERNANCE = new PublicKey("GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw");

export async function createRealmIxs(
  connection: Connection,
  name: string,
  mint: PublicKey,
  realmAuthority: PublicKey,
  payer: PublicKey,
  minCommunityTokensToCreateGovernance: string,
): Promise<{ realm: PublicKey; ixs: TransactionInstruction[] }> {
  const ixs: TransactionInstruction[] = [];
  const realm = await withCreateRealm(
    ixs, SPL_GOVERNANCE, 3, name, realmAuthority, mint, payer, undefined,
    MintMaxVoteWeightSource.FULL_SUPPLY_FRACTION, new BN(minCommunityTokensToCreateGovernance) as any,
  );
  const mintOwner = (await connection.getAccountInfo(mint))!.owner;
  for (const ix of ixs) {
    if (ix.programId.equals(SPL_GOVERNANCE) && ix.keys[6]?.pubkey.equals(TOKEN_PROGRAM_ID)) ix.keys[6] = { ...ix.keys[6], pubkey: mintOwner };
  }
  return { realm, ixs };
}
