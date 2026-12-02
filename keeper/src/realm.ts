// Create the token holders' Realms DAO (SPL Governance) for a coin.
// Pump coins are Token-2022: SPL Governance ≥3.1.2 supports that, but the JS SDK hard-codes the
// classic Token program in create_realm's slot 6 — we swap in the mint's real token program.
import { BN } from "@anchor-lang/core";
import { Connection, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  GovernanceConfig, MintMaxVoteWeightSource, SetRealmAuthorityAction, VoteThreshold, VoteThresholdType, VoteTipping,
  getTokenOwnerRecordAddress, withCreateGovernance, withCreateRealm, withSetRealmAuthority,
} from "@solana/spl-governance";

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

export type DaoVoteRules = {
  yesVotePercent?: number; // share of the FULL token supply voting yes needed to pass (default 10)
  votingDays?: number; // default 3
  holdUpHours?: number; // delay between a passed vote and execution (default 24)
  coolOffHours?: number; // default 12
  minTokensToCreateProposal: string; // raw units
};

/** The DAO's GovernanceV2 account (the treasury lock authority after the hand-over). Created by the
 * realm authority (the Squads vault), community-only: no council, no vetoes; votes never end early. */
export async function createGovernanceIxs(
  realm: PublicKey,
  mint: PublicKey,
  realmAuthority: PublicKey,
  governedAccount: PublicKey,
  rules: DaoVoteRules,
): Promise<{ governance: PublicKey; ixs: TransactionInstruction[] }> {
  const ixs: TransactionInstruction[] = [];
  const disabled = new VoteThreshold({ type: VoteThresholdType.Disabled });
  const config = new GovernanceConfig({
    communityVoteThreshold: new VoteThreshold({ type: VoteThresholdType.YesVotePercentage, value: rules.yesVotePercent ?? 10 }),
    minCommunityTokensToCreateProposal: new BN(rules.minTokensToCreateProposal),
    minInstructionHoldUpTime: Math.round((rules.holdUpHours ?? 24) * 3600),
    baseVotingTime: Math.round((rules.votingDays ?? 3) * 86_400),
    communityVoteTipping: VoteTipping.Disabled,
    minCouncilTokensToCreateProposal: new BN("18446744073709551615"),
    councilVoteThreshold: disabled,
    councilVetoVoteThreshold: disabled,
    communityVetoVoteThreshold: disabled,
    councilVoteTipping: VoteTipping.Disabled,
    votingCoolOffTime: Math.round((rules.coolOffHours ?? 12) * 3600),
    depositExemptProposalCount: 10,
  } as any);
  const tor = await getTokenOwnerRecordAddress(SPL_GOVERNANCE, realm, mint, realmAuthority);
  const governance = await withCreateGovernance(ixs, SPL_GOVERNANCE, 3, realm, governedAccount, config, tor, realmAuthority, realmAuthority);
  return { governance, ixs };
}

/** Realm authority → the DAO's own governance (SetChecked: must be a governance of this realm). */
export function setRealmAuthorityIx(realm: PublicKey, currentAuthority: PublicKey, governance: PublicKey): TransactionInstruction {
  const ixs: TransactionInstruction[] = [];
  withSetRealmAuthority(ixs, SPL_GOVERNANCE, 3, realm, currentAuthority, governance, SetRealmAuthorityAction.SetChecked);
  return ixs[0];
}
