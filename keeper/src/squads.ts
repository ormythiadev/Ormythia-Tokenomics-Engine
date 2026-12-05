// Squads v4 multisig helpers for the launch.
//
// Roles (set at creation, changeable only by the members' own vote — no config authority):
//   * voters    — the signing members (e.g. 2-of-3): Initiate + Vote + Execute, so any `threshold`
//                 of them can run the multisig on their own. `threshold` counts voters.
//   * proposer  — the launch/deploy wallet. If it is also listed as a voter it is a full member;
//                 otherwise it only gets Initiate + Execute (no vote).
import * as multisig from "@sqds/multisig";
import {
  AddressLookupTableProgram, ComputeBudgetProgram, Connection, Keypair, PublicKey, TransactionMessage,
  VersionedTransaction, type AddressLookupTableAccount, type TransactionInstruction,
} from "@solana/web3.js";

const { Permission, Permissions } = multisig.types;

export function vaultOf(multisigPda: PublicKey): PublicKey {
  return multisig.getVaultPda({ multisigPda, index: 0 })[0];
}

export async function createMultisig(
  connection: Connection,
  creator: Keypair,
  proposer: PublicKey,
  voters: PublicKey[],
  threshold: number,
  timeLockSeconds: number,
) {
  if (threshold < 1 || threshold > voters.length) throw new Error("threshold must be between 1 and the number of voters");
  const createKey = Keypair.generate();
  const [multisigPda] = multisig.getMultisigPda({ createKey: createKey.publicKey });
  const [programConfigPda] = multisig.getProgramConfigPda({});
  const programConfig = await multisig.accounts.ProgramConfig.fromAccountAddress(connection, programConfigPda);
  if (new Set(voters.map(String)).size !== voters.length) throw new Error("duplicate voter");
  const full = Permissions.fromPermissions([Permission.Initiate, Permission.Vote, Permission.Execute]);
  const members = voters.map((key) => ({ key, permissions: full }));
  if (!voters.some((v) => v.equals(proposer))) members.unshift({ key: proposer, permissions: Permissions.fromPermissions([Permission.Initiate, Permission.Execute]) });
  const sig = await multisig.rpc.multisigCreateV2({
    connection,
    treasury: programConfig.treasury,
    createKey,
    creator,
    multisigPda,
    configAuthority: null, // autonomous: only the members' own votes can change membership/threshold
    threshold,
    members,
    timeLock: timeLockSeconds,
    rentCollector: null,
    sendOptions: { skipPreflight: false },
  });
  await connection.confirmTransaction(sig, "confirmed");
  return { multisigPda, vault: vaultOf(multisigPda), sig };
}

export async function nextTransactionIndex(connection: Connection, multisigPda: PublicKey): Promise<bigint> {
  const ms = await multisig.accounts.Multisig.fromAccountAddress(connection, multisigPda, "confirmed");
  return BigInt(ms.transactionIndex.toString()) + 1n;
}

/** Creates an address lookup table holding `keys` (needed when a vault tx touches many accounts). */
export async function createLookupTable(connection: Connection, payer: Keypair, keys: PublicKey[]): Promise<AddressLookupTableAccount> {
  // The table's "recent slot" must be one every RPC node already knows (load-balanced RPCs can
  // report a slot another node hasn't seen yet): use a slot a little behind finalized, and retry
  // with a fresh one if the network still says "not a recent slot".
  let table: PublicKey | undefined;
  for (let attempt = 0; ; attempt++) {
    const slot = (await connection.getSlot("finalized")) - 20;
    const [createIx, t] = AddressLookupTableProgram.createLookupTable({ authority: payer.publicKey, payer: payer.publicKey, recentSlot: slot });
    try {
      await sendV0(connection, payer, [createIx]);
      table = t;
      break;
    } catch (e) {
      const msg = String((e as Error).message) + JSON.stringify((e as any)?.transactionLogs ?? (e as any)?.logs ?? "");
      if (attempt >= 4 || !/not a recent slot|InvalidInstructionData|Blockhash not found/i.test(msg)) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  for (let i = 0; i < keys.length; i += 25) {
    await sendV0(connection, payer, [
      AddressLookupTableProgram.extendLookupTable({ lookupTable: table, authority: payer.publicKey, payer: payer.publicKey, addresses: keys.slice(i, i + 25) }),
    ]);
  }
  // wait until the new addresses are usable
  for (let i = 0; i < 30; i++) {
    const t = (await connection.getAddressLookupTable(table, { commitment: "confirmed" })).value;
    const cur = await connection.getSlot("confirmed");
    if (t && t.state.addresses.length === keys.length && cur > Number(t.state.lastExtendedSlot)) return t;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("lookup table not ready");
}

export async function sendV0(
  connection: Connection,
  payer: Keypair,
  ixs: TransactionInstruction[],
  luts: AddressLookupTableAccount[] = [],
  extraSigners: Keypair[] = [],
): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(luts);
  const tx = new VersionedTransaction(msg);
  tx.sign([payer, ...extraSigners]);
  const sig = await connection.sendTransaction(tx, { skipPreflight: false });
  await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  return sig;
}

/** Proposer wraps `ixs` (executed by the vault) into a vault transaction + proposal. */
export async function proposeVaultTx(
  connection: Connection,
  proposer: Keypair,
  multisigPda: PublicKey,
  ixs: TransactionInstruction[],
  opts: { ephemeralSigners?: number; luts?: AddressLookupTableAccount[]; memo?: string; index?: bigint } = {},
): Promise<bigint> {
  const vault = vaultOf(multisigPda);
  const index = opts.index ?? (await nextTransactionIndex(connection, multisigPda));
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const transactionMessage = new TransactionMessage({ payerKey: vault, recentBlockhash: blockhash, instructions: ixs });
  const createIx = multisig.instructions.vaultTransactionCreate({
    multisigPda,
    transactionIndex: index,
    creator: proposer.publicKey,
    vaultIndex: 0,
    ephemeralSigners: opts.ephemeralSigners ?? 0,
    transactionMessage,
    addressLookupTableAccounts: opts.luts,
    memo: opts.memo,
  });
  const proposalIx = multisig.instructions.proposalCreate({ multisigPda, transactionIndex: index, creator: proposer.publicKey });
  await sendV0(connection, proposer, [createIx, proposalIx]);
  return index;
}

export async function approve(connection: Connection, voter: Keypair, multisigPda: PublicKey, index: bigint) {
  const ix = multisig.instructions.proposalApprove({ multisigPda, transactionIndex: index, member: voter.publicKey });
  return sendV0(connection, voter, [ix]);
}

export async function proposalStatus(connection: Connection, multisigPda: PublicKey, index: bigint): Promise<string> {
  const [pda] = multisig.getProposalPda({ multisigPda, transactionIndex: index });
  const p = await multisig.accounts.Proposal.fromAccountAddress(connection, pda, "confirmed").catch(() => null);
  return p ? p.status.__kind : "missing";
}

/** Proposer executes an approved vault transaction (loads its lookup tables automatically). */
export async function execute(connection: Connection, proposer: Keypair, multisigPda: PublicKey, index: bigint) {
  const { instruction, lookupTableAccounts } = await multisig.instructions.vaultTransactionExecute({
    connection,
    multisigPda,
    transactionIndex: index,
    member: proposer.publicKey,
  });
  return sendV0(connection, proposer, [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction], lookupTableAccounts);
}

export function ephemeralSigner(multisigPda: PublicKey, index: bigint, n = 0): PublicKey {
  const [transactionPda] = multisig.getTransactionPda({ multisigPda, index });
  return multisig.getEphemeralSignerPda({ transactionPda, ephemeralSignerIndex: n })[0];
}

/** Proposer creates a config transaction setting the vault time lock (seconds) + its proposal. */
export async function proposeSetTimeLock(connection: Connection, proposer: Keypair, multisigPda: PublicKey, seconds: number): Promise<bigint> {
  const index = await nextTransactionIndex(connection, multisigPda);
  const createIx = multisig.instructions.configTransactionCreate({
    multisigPda,
    transactionIndex: index,
    creator: proposer.publicKey,
    actions: [{ __kind: "SetTimeLock", newTimeLock: seconds }],
    memo: `Set time lock to ${seconds}s`,
  });
  const proposalIx = multisig.instructions.proposalCreate({ multisigPda, transactionIndex: index, creator: proposer.publicKey });
  await sendV0(connection, proposer, [createIx, proposalIx]);
  return index;
}

export async function executeConfig(connection: Connection, proposer: Keypair, multisigPda: PublicKey, index: bigint) {
  const ix = multisig.instructions.configTransactionExecute({ multisigPda, transactionIndex: index, member: proposer.publicKey, rentPayer: proposer.publicKey });
  return sendV0(connection, proposer, [ix]);
}

/** Threshold, members and time lock, plus any proposals not yet executed/cancelled. */
export async function inspect(connection: Connection, multisigPda: PublicKey) {
  const ms = await multisig.accounts.Multisig.fromAccountAddress(connection, multisigPda, "confirmed");
  const members = ms.members.map((m) => ({
    key: m.key.toBase58(),
    vote: Permissions.has(m.permissions, Permission.Vote),
    initiate: Permissions.has(m.permissions, Permission.Initiate),
    execute: Permissions.has(m.permissions, Permission.Execute),
  }));
  const pending: { index: bigint; status: string }[] = [];
  const last = BigInt(ms.transactionIndex.toString());
  for (let i = last; i > 0n && i > last - 20n; i--) {
    const s = await proposalStatus(connection, multisigPda, i);
    if (s === "Active" || s === "Approved" || s === "Draft") pending.push({ index: i, status: s });
  }
  return { threshold: ms.threshold, timeLock: ms.timeLock, configAuthority: ms.configAuthority.toBase58(), members, pending };
}
