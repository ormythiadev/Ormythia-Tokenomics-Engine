// Launch orchestrator — run each step in order. Progress is saved to the state file so
// steps can be run (and re-run) separately. Signs with KEYPAIR = deploy/launch wallet
// (program upgrade authority + Squads proposer). Voters approve in the Squads app.
//
//   node scripts/launch.ts <step> --config launch.config.json [--state launch-state.<cluster>.json]
//
// Steps:
//   multisig        create the Squads multisig (proposer = KEYPAIR, voters from config) and fund the vault,
//                   plus the GUARDIAN multisig (same voters + threshold, NO time lock — ever): the only one
//                   that can veto a bad reward root or switch off a stolen bot key in time
//   guardian        (only if the guardian wasn't created with `multisig`) create the guardian multisig
//   coin-propose    propose ONE vault transaction: mint the coin (vault = creator) + fee sharing
//                   100% → revenue PDA + lock — atomic, so fees are routed from the very first trade
//   approve         (only for voters whose keypair files you list in --voter-keys; otherwise use the Squads app)
//   coin-execute    execute it once approved
//   init            initialize buyback_splitter for the new mint (vault ATAs, dev wallet, params, guardian)
//   program-authority  hand buyback_splitter's UPGRADE authority to the vault right after init, so no
//                   single (hot) key can upgrade it during the bake-in; freezing then goes through the multisig
//   treasury        create the treasury lock (unlocks 2028-01-01, authority = vault) + set_treasury
//   handover-propose / handover-execute   make the vault the buyback_splitter admin
//   timelock-propose / timelock-execute   after launch: every multisig action must wait
//                   `squads.postLaunchTimeLockSeconds` (default 48h) before it can execute
//   locks-authority hand token_locks' UPGRADE authority to the vault (it stays upgradeable, behind
//                   the multisig + time lock, so governance can be added later)
//   finalize-propose / finalize-execute   PERMANENTLY freeze buyback_splitter through the multisig
//                   (needs --i-understand-this-is-permanent; waits the time lock)
//   guardian-revoke --kind hourly|daily|weekly --epoch <n>   propose a veto of a published root
//   guardian-disable --role keeper|publisher                 propose switching a bot key off
//   guardian-execute --index <n>    execute an approved guardian proposal (no time lock)
//   guardian-test   harmless memo-only guardian proposal: rehearse the emergency path end to end
//   eggs-authority  hand the egg shop's upgrade authority to the vault
//   eggs-upgrade-propose --buffer <addr> [--so <file>] | eggs-pause-propose --paused true|false   multisig proposals
//   eggs-execute    execute the approved egg-shop proposal (after the time lock)
//   set-roles-propose [--keeper <pubkey>] [--publisher <pubkey>] / set-roles-execute
//                   main multisig: set new bot keys (48h). The proposal pins the CURRENT keys, so it
//                   fails if the guardian changes them meanwhile
//   locks-upgrade-propose --buffer <addr> / locks-upgrade-execute   later: upgrade token_locks
//                   through the multisig (write the buffer with `solana program write-buffer`,
//                   then `solana program set-buffer-authority <buffer> --new-buffer-authority <vault>`)
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BN, Program } from "@anchor-lang/core";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { connect, loadKeypair, pdas } from "../src/chain.ts";
import { sharingConfigOf, PUMP_FEES_PROGRAM, PUMP_PROGRAM } from "../src/pumpfees.ts";
import * as sq from "../src/squads.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "launch.config.json" },
    state: { type: "string" },
    "voter-keys": { type: "string" },
    buffer: { type: "string" },
    kind: { type: "string" },
    epoch: { type: "string" },
    role: { type: "string" },
    index: { type: "string" },
    keeper: { type: "string" },
    publisher: { type: "string" },
    "keep-publisher": { type: "boolean", default: false },
    so: { type: "string" },
    paused: { type: "string" },
    "i-understand-this-is-permanent": { type: "boolean", default: false },
  },
});
const step = positionals[0];
const cfg = JSON.parse(readFileSync(values.config!, "utf8"));
const { connection, signer: launcher, provider, tokenomics } = connect();
const TREASURY_LOCK = new PublicKey("Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa");
const LOCKS_PROGRAM = "3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE";
const BPF_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const statePath = values.state ?? `launch-state.${cfg.cluster}.json`;
const state: Record<string, any> = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
const need = (k: string) => {
  if (!state[k]) throw new Error(`run the step that sets "${k}" first`);
  return state[k] as string;
};
const GOV = new PublicKey("GovER5Lthms3bLBqWub97yVrMmEogzX7xNjdXpPPCVZw");
const MAYHEM = new PublicKey("MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e");
const idl = (n: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../idls/${n}.json`, import.meta.url)), "utf8"));
const P = pdas(tokenomics.programId);
const pda = (seeds: Buffer[], prog: PublicKey) => PublicKey.findProgramAddressSync(seeds, prog)[0];
const run = (args: string[], extraEnv: Record<string, string>) =>
  execFileSync("node", args, { env: { ...process.env, ...extraEnv }, encoding: "utf8" });
const log = (...a: unknown[]) => console.log("  ", ...a);

/** The guardian: same voters and threshold as the main multisig, NO time lock (and none can be added:
 * configAuthority null, and the watchdog alerts if its time lock is ever non-zero). */
async function createGuardian(voters: PublicKey[]) {
  const g = await sq.createMultisig(connection, launcher, launcher.publicKey, voters, cfg.squads.threshold, 0);
  state.guardianMultisig = g.multisigPda.toBase58();
  state.guardian = g.vault.toBase58();
  save();
  log(`guardian multisig ${state.guardianMultisig}`);
  log(`guardian vault    ${state.guardian}  (${cfg.squads.threshold}-of-${voters.length}, no time lock: can only veto roots / switch bot keys off)`);
}

/** Runs the solana CLI with the RPC URL in a private temp config file, never on the command line
 * (where `ps` and shell history would show the API key). */
function solanaCli(args: string[]): string {
  const dir = mkdtempSync(`${tmpdir()}/sol-`);
  try {
    // the CLI only reads keypair_path from a complete config file, so pass the signer with -k too
    const kp = process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/id.json`;
    writeFileSync(`${dir}/config.yml`, `---\njson_rpc_url: "${connection.rpcEndpoint}"\nwebsocket_url: ""\nkeypair_path: "${kp}"\naddress_labels: {}\ncommitment: confirmed\n`, { mode: 0o600 });
    return execFileSync("solana", [...args, "-C", `${dir}/config.yml`, "-k", kp], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The state file's multisig / vault must exist on THIS cluster (guards against a stale state file
 * from a rehearsal handing authority to an address nobody controls). */
async function assertVault() {
  const ms = await connection.getAccountInfo(new PublicKey(need("multisig")), "confirmed");
  if (!ms || ms.owner.toBase58() !== "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf")
    throw new Error(`multisig ${state.multisig} from ${statePath} does not exist on this cluster — stale state file?`);
  const i = await sq.inspect(connection, new PublicKey(state.multisig));
  const want = new Set(cfg.squads.voters as string[]);
  if (i.members.filter((m) => m.vote).length !== want.size || !i.members.filter((m) => m.vote).every((m) => want.has(m.key)))
    throw new Error(`multisig ${state.multisig} voters don't match launch.config.json`);
  const v = await connection.getAccountInfo(new PublicKey(need("vault")), "confirmed");
  if (!v) throw new Error(`vault ${state.vault} has no balance on this cluster — stale state file?`);
}

switch (step) {
  case "multisig": {
    if (state.multisig) throw new Error(`multisig already created: ${state.multisig}`);
    const voters = (cfg.squads.voters as string[]).map((v) => new PublicKey(v));
    const r = await sq.createMultisig(connection, launcher, launcher.publicKey, voters, cfg.squads.threshold, cfg.squads.timeLockSeconds ?? 0);
    state.multisig = r.multisigPda.toBase58();
    state.vault = r.vault.toBase58();
    save();
    const fund = BigInt(Math.round((cfg.squads.vaultFundingSol ?? 0.1) * LAMPORTS_PER_SOL));
    await sq.sendV0(connection, launcher, [SystemProgram.transfer({ fromPubkey: launcher.publicKey, toPubkey: r.vault, lamports: fund })]);
    log(`multisig ${state.multisig}`);
    log(`vault    ${state.vault}  (funded ${Number(fund) / 1e9} SOL for coin + config rent)`);
    const deployVotes = voters.some((v) => v.equals(launcher.publicKey));
    log(`members: ${voters.map(String).join(", ")} (initiate+vote+execute)${deployVotes ? "" : `, proposer ${launcher.publicKey.toBase58()} (initiate+execute)`} — ${cfg.squads.threshold}-of-${voters.length}`);
    if (!state.guardian) await createGuardian(voters);
    break;
  }

  case "guardian": {
    if (state.guardian) throw new Error(`guardian already created: ${state.guardianMultisig} (vault ${state.guardian})`);
    await createGuardian((cfg.squads.voters as string[]).map((v) => new PublicKey(v)));
    break;
  }

  case "guardian-revoke":
  case "guardian-disable": {
    const gms = new PublicKey(need("guardianMultisig"));
    const gv = new PublicKey(need("guardian"));
    let ixs: TransactionInstruction[];
    let memo: string;
    if (step === "guardian-revoke") {
      const kinds: Record<string, number> = { weekly: 0, daily: 1, hourly: 2 };
      const kind = kinds[values.kind ?? ""];
      if (kind === undefined || !values.epoch) throw new Error("--kind hourly|daily|weekly --epoch <n> required");
      const dist = P.distribution(kind, BigInt(values.epoch));
      const d: any = await (tokenomics.account as any).distribution.fetch(dist, "confirmed");
      const revoke = await (tokenomics.methods as any).revokeDistribution().accountsPartial({ authority: gv, distribution: dist, rentPayer: d.rentPayer }).instruction();
      // switch the publisher off FIRST, in the same proposal: a stolen publisher key then can't
      // republish the moment the root is revoked (--keep-publisher for an honest-mistake revoke)
      const off = await (tokenomics.methods as any).disableRole(1).accountsPartial({ authority: gv }).instruction();
      ixs = values["keep-publisher"] ? [revoke] : [off, revoke];
      memo = `Guardian: ${values["keep-publisher"] ? "" : "disable publisher + "}revoke ${values.kind} #${values.epoch}`;
    } else {
      const roles: Record<string, number> = { keeper: 0, publisher: 1 };
      const role = roles[values.role ?? ""];
      if (role === undefined) throw new Error("--role keeper|publisher required");
      ixs = [await (tokenomics.methods as any).disableRole(role).accountsPartial({ authority: gv }).instruction()];
      memo = `Guardian: disable ${values.role} key`;
    }
    const index = await sq.proposeVaultTx(connection, launcher, gms, ixs, { memo });
    // the deploy wallet is one of the guardian's voters: cast its vote now, so one more is enough
    const voted = await sq.approve(connection, launcher, gms, index).then(() => true, () => false);
    log(`guardian proposal #${index}: ${memo}${voted ? " — deploy wallet approved;" : ""} → ${voted ? "one more voter approves" : "voters approve"} in app.squads.so (guardian multisig ${gms.toBase58()}), then: launch.ts guardian-execute --index ${index}`);
    break;
  }

  case "set-roles-propose": {
    const c: any = await (tokenomics.account as any).config.fetch(P.config, "confirmed");
    const keeper = values.keeper ? new PublicKey(values.keeper) : c.keeper;
    const publisher = values.publisher ? new PublicKey(values.publisher) : c.publisher;
    if (keeper.equals(PublicKey.default) || publisher.equals(PublicKey.default)) throw new Error("--keeper / --publisher required for a disabled role");
    const ix: TransactionInstruction = await (tokenomics.methods as any)
      .setRoles(c.keeper, keeper, c.publisher, publisher)
      .accountsPartial({ admin: new PublicKey(need("vault")) })
      .instruction();
    const index = await sq.proposeVaultTx(connection, launcher, new PublicKey(need("multisig")), [ix], { memo: "Set bot keys" });
    state.setRolesTx = index.toString();
    save();
    log(`proposal #${index}: keeper ${keeper.toBase58()}, publisher ${publisher.toBase58()} → approve, wait the time lock, then launch.ts set-roles-execute`);
    break;
  }

  case "set-roles-execute": {
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need("setRolesTx"));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    if (status !== "Approved") throw new Error(`proposal #${index} is ${status}`);
    log(`bot keys set: ${await sq.execute(connection, launcher, multisigPda, index)}`);
    break;
  }

  case "eggs-authority": {
    await assertVault();
    const out = solanaCli(["program", "set-upgrade-authority", "2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB", "--new-upgrade-authority", need("vault"), "--skip-new-upgrade-authority-signer-check"]);
    log(out.trim());
    state.eggsAuthority = need("vault");
    save();
    break;
  }

  case "eggs-upgrade-propose": {
    // Upgrade egg_shop through the multisig. Prepare the buffer first:
    //   solana program write-buffer ../releases/egg_shop.so
    //   solana program set-buffer-authority <buffer> --new-buffer-authority <vault>
    const buffer = new PublicKey(values.buffer ?? (() => { throw new Error("--buffer <address> required"); })());
    const so = readFileSync(values.so ?? "../releases/egg_shop.so");
    const vault = new PublicKey(need("vault"));
    const programId = new PublicKey("2vgpjRoFZ8cnUQ8nJdDn7ofXMTxrGGGVvPwpFspjaWnB");
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_UPGRADEABLE)[0];
    const [bi, pi] = await Promise.all([connection.getAccountInfo(buffer), connection.getAccountInfo(programData)]);
    if (!bi || !bi.owner.equals(BPF_UPGRADEABLE) || bi.data[0] !== 1 || bi.data[4] !== 1 || !new PublicKey(bi.data.subarray(5, 37)).equals(vault))
      throw new Error("buffer missing or its authority is not the vault - run solana program set-buffer-authority first");
    const code = bi.data.subarray(37);
    if (!code.subarray(0, so.length).equals(so) || code.subarray(so.length).some((x) => x !== 0)) throw new Error("the buffer does not hold this egg_shop.so - write it again");
    if (!pi || pi.data[12] !== 1 || !new PublicKey(pi.data.subarray(13, 45)).equals(vault)) throw new Error("egg_shop's upgrade authority is not the vault");
    if (code.length > pi.data.length - 45) throw new Error(`the new program (${code.length} bytes) does not fit in the live one (${pi.data.length - 45})`);
    const k = (pubkey: PublicKey, isWritable: boolean, isSigner = false) => ({ pubkey, isSigner, isWritable });
    const ix: TransactionInstruction = {
      programId: BPF_UPGRADEABLE,
      keys: [
        k(programData, true), k(programId, true), k(buffer, true),
        k(launcher.publicKey, true), // the buffer's rent goes back to the deploy wallet that paid it
        k(new PublicKey("SysvarRent111111111111111111111111111111111"), false),
        k(new PublicKey("SysvarC1ock11111111111111111111111111111111"), false),
        k(vault, false, true),
      ],
      data: Buffer.from([3, 0, 0, 0]), // UpgradeableLoaderInstruction::Upgrade
    } as TransactionInstruction;
    const index = await sq.proposeVaultTx(connection, launcher, new PublicKey(need("multisig")), [ix], { memo: "Egg shop: $5 per egg at the live ORM price" });
    state.eggsTx = index.toString();
    save();
    log(`proposal #${index}: upgrade egg_shop from buffer ${buffer.toBase58()} → approve in Squads, wait the time lock, then launch.ts eggs-execute`);
    break;
  }

  case "eggs-pause-propose": {
    const { eggProgram, shopPda } = await import("../src/eggs.ts");
    const E = eggProgram(connection);
    const vault = new PublicKey(need("vault"));
    if (values.paused !== "true" && values.paused !== "false") throw new Error("--paused true|false required");
    const ix: TransactionInstruction = await E.methods.setPaused(values.paused === "true").accountsPartial({ shop: shopPda(), admin: vault }).instruction();
    const memo = `Egg sale ${values.paused === "true" ? "paused" : "resumed"}`;
    const index = await sq.proposeVaultTx(connection, launcher, new PublicKey(need("multisig")), [ix], { memo });
    state.eggsTx = index.toString();
    save();
    log(`proposal #${index}: ${memo} → approve in Squads, wait the time lock, then launch.ts eggs-execute`);
    break;
  }

  case "eggs-execute": {
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need("eggsTx"));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    if (status !== "Approved") throw new Error(`proposal #${index} is ${status}`);
    log(`executed: ${await sq.execute(connection, launcher, multisigPda, index)}`);
    break;
  }

  case "guardian-test": {
    // harmless rehearsal of the emergency path: a memo-only guardian proposal (changes nothing)
    const gms = new PublicKey(need("guardianMultisig"));
    const gv = new PublicKey(need("guardian"));
    const memoIx: TransactionInstruction = {
      programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
      keys: [{ pubkey: gv, isSigner: true, isWritable: false }],
      data: Buffer.from(`guardian rehearsal ${new Date().toISOString()}`),
    } as TransactionInstruction;
    const index = await sq.proposeVaultTx(connection, launcher, gms, [memoIx], { memo: "Guardian rehearsal (no-op)" });
    const voted = await sq.approve(connection, launcher, gms, index).then(() => true, () => false);
    log(`guardian rehearsal proposal #${index}${voted ? " (deploy wallet approved)" : ""} → approve with a hardware-wallet member in app.squads.so, then: launch.ts guardian-execute --index ${index}`);
    break;
  }

  case "guardian-execute": {
    const gms = new PublicKey(need("guardianMultisig"));
    const index = BigInt(values.index ?? (() => { throw new Error("--index <n> required"); })());
    const status = await sq.proposalStatus(connection, gms, index);
    if (status !== "Approved") throw new Error(`guardian proposal #${index} is ${status}; needs approval first`);
    log(`executed: ${await sq.execute(connection, launcher, gms, index)}`);
    break;
  }

  case "program-authority": {
    // buyback_splitter stays upgradeable during the bake-in, but ONLY by the multisig vault (time-locked)
    const vault = need("vault");
    if (!state.initialized) throw new Error("run init first (initialize needs the deploy wallet as upgrade authority)");
    await assertVault();
    const out = solanaCli(["program", "set-upgrade-authority", tokenomics.programId.toBase58(), "--new-upgrade-authority", vault, "--skip-new-upgrade-authority-signer-check"]);
    log(out.trim());
    state.programAuthority = vault;
    save();
    break;
  }

  case "coin-propose": {
    // one coin only: a second proposal would mint a DIFFERENT coin and could be approved by mistake
    if (state.coinTx) throw new Error(`a coin proposal already exists (#${state.coinTx}, mint ${state.mint}) — approve and execute that one`);
    const multisigPda = new PublicKey(need("multisig"));
    const vault = new PublicKey(need("vault"));
    const index = await sq.nextTransactionIndex(connection, multisigPda);
    const mint = sq.ephemeralSigner(multisigPda, index, 0); // the vault tx's ephemeral signer becomes the mint
    const pump: any = new Program(idl("pump"), provider);
    const fees: any = new Program(idl("pump_fees"), provider);
    const bondingCurve = pda([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP_PROGRAM);
    const sharingConfig = sharingConfigOf(mint);
    const create: TransactionInstruction = await pump.methods
      .createV2(cfg.coin.name, cfg.coin.symbol, cfg.coin.metadataUri, vault, false, { 0: false }, { 0: new BN(0) }, { 0: false })
      .accountsPartial({
        mint,
        user: vault,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        mayhemTokenVault: getAssociatedTokenAddressSync(mint, pda([Buffer.from("sol-vault")], MAYHEM), true, TOKEN_2022_PROGRAM_ID),
      })
      .instruction();
    const createSharing: TransactionInstruction = await fees.methods
      .createFeeSharingConfig()
      .accountsPartial({ payer: vault, mint, sharingConfig, bondingCurve, pool: null, pumpAmmProgram: null, pumpAmmEventAuthority: null })
      .instruction();
    const lockShares: TransactionInstruction = await fees.methods
      .updateFeeSharesV2([{ address: P.revenue, shareBps: 10_000 }])
      .accountsPartial({
        authority: vault, mint, sharingConfig, bondingCurve,
        pumpCreatorVault: pda([Buffer.from("creator-vault"), sharingConfig.toBuffer()], PUMP_PROGRAM),
        quoteMint: NATIVE_MINT, tokenProgram: TOKEN_PROGRAM_ID,
      })
      .remainingAccounts([{ pubkey: vault, isSigner: false, isWritable: true }]) // current shareholder = creator (vault)
      .instruction();
    const ixs = [create, createSharing, lockShares];
    const keys = [...new Set(ixs.flatMap((i) => [i.programId, ...i.keys.map((k) => k.pubkey)]).map(String))]
      .map((k) => new PublicKey(k))
      .filter((k) => !k.equals(vault) && !k.equals(mint));
    const lut = await sq.createLookupTable(connection, launcher, keys);
    const got = await sq.proposeVaultTx(connection, launcher, multisigPda, ixs, {
      ephemeralSigners: 1, luts: [lut], index, memo: `Mint ${cfg.coin.symbol} + lock creator fees to revenue PDA`,
    });
    state.coinTx = got.toString();
    state.mint = mint.toBase58();
    state.coinLut = lut.key.toBase58();
    save();
    log(`proposal #${got}: mint ${cfg.coin.symbol} = ${mint.toBase58()} (creator = vault) + fee sharing 100% → revenue PDA ${P.revenue.toBase58()} + lock`);
    log(`→ voters approve it in the Squads app, then run: launch.ts coin-execute`);
    break;
  }

  case "approve": {
    const multisigPda = new PublicKey(need("multisig"));
    // default: the NEWEST launch proposal (coin → handover → time lock), never a stale one
    const latest = ["eggsTx", "finalizeTx", "setRolesTx", "locksUpgradeTx", "timelockTx", "handoverTx", "coinTx"]
      .map((k) => state[k]).filter(Boolean).map(BigInt).sort((a, b) => (a > b ? -1 : 1))[0];
    if (!positionals[1] && !latest) throw new Error("no proposal yet - run a *-propose step first");
    const index = BigInt(positionals[1] ?? latest);
    log(`approving proposal #${index}`);
    // the deploy wallet votes too when it is one of the members (e.g. 2-of-3: deploy + one other)
    const signers = (cfg.squads.voters as string[]).includes(launcher.publicKey.toBase58()) ? [launcher] : [];
    for (const f of (values["voter-keys"] ?? "").split(",").filter(Boolean)) signers.push(loadKeypair(f));
    for (const kp of signers) {
      try {
        await sq.approve(connection, kp, multisigPda, index);
        log(`approved #${index} by ${kp.publicKey.toBase58()}`);
      } catch (e) {
        if (!/AlreadyApproved/i.test(String((e as Error).message))) throw e;
        log(`already approved by ${kp.publicKey.toBase58()}`);
      }
    }
    log(`status: ${await sq.proposalStatus(connection, multisigPda, index)}`);
    break;
  }

  case "coin-execute": {
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need("coinTx"));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    // safe to re-run: if it already executed (e.g. the check below failed on an RPC error), just verify
    if (status === "Executed") log(`proposal #${index} already executed — verifying`);
    else {
      if (status !== "Approved") throw new Error(`proposal #${index} is ${status}; needs approval first`);
      log(`coin minted + fee lock set: ${await sq.execute(connection, launcher, multisigPda, index)}`);
    }
    const fees: any = new Program(idl("pump_fees"), provider);
    const sc = await fees.account.sharingConfig.fetch(sharingConfigOf(new PublicKey(need("mint"))), "confirmed");
    log(`fee sharing: ${sc.shareholders.map((s: any) => `${s.address.toBase58()}:${s.shareBps}`).join(", ")}  admin_revoked=${sc.adminRevoked}`);
    if (sc.shareholders.length !== 1 || !sc.shareholders[0].address.equals(P.revenue) || sc.shareholders[0].shareBps !== 10_000 || sc.adminRevoked !== true)
      throw new Error("FEE SHARING IS NOT 100% → revenue PDA and locked — stop and investigate before continuing");
    state.coinVerified = true;
    save();
    break;
  }

  case "init": {
    if (!state.coinVerified) throw new Error("run coin-execute first (it verifies fee sharing is 100% → revenue PDA and locked)");
    // refuse a mint with Token-2022 extensions that would break or endanger the vaults
    {
      const { getExtensionTypes, ExtensionType, unpackMint } = await import("@solana/spl-token");
      const mintKey = new PublicKey(need("mint"));
      const mi = await connection.getAccountInfo(mintKey, "confirmed");
      if (!mi) throw new Error("mint not found");
      const parsed = unpackMint(mintKey, mi, mi.owner);
      if (parsed.freezeAuthority) throw new Error(`mint has a freeze authority (${parsed.freezeAuthority.toBase58()}) — it could freeze the vaults`);
      if (parsed.mintAuthority) throw new Error(`mint still has a mint authority (${parsed.mintAuthority.toBase58()}) — supply could be inflated`);
      if (mi.owner.equals(TOKEN_2022_PROGRAM_ID)) {
        const types = getExtensionTypes(parsed.tlvData);
        const banned = types.filter((t) => [ExtensionType.TransferHook, ExtensionType.PermanentDelegate, ExtensionType.TransferFeeConfig, ExtensionType.NonTransferable, ExtensionType.DefaultAccountState, ExtensionType.PausableConfig, ExtensionType.ConfidentialTransferMint, ExtensionType.MintCloseAuthority, ExtensionType.InterestBearingConfig].includes(t));
        if (banned.length) throw new Error(`mint has Token-2022 extensions that would break or endanger the vaults: ${banned.map((t) => ExtensionType[t]).join(", ")}`);
        log(`mint extensions OK: ${types.map((t) => ExtensionType[t]).join(", ") || "none"}`);
      }
    }
    const out = run(["scripts/setup.ts", "init"], { TOKEN_MINT: need("mint"), KEEPER: cfg.bots.keeper, PUBLISHER: cfg.bots.publisher, GUARDIAN: need("guardian") });
    log(out.split("\n").filter((l) => /initialized|revenue|permanent params/.test(l)).join("\n   "));
    state.initialized = true;
    save();
    break;
  }

  case "treasury": {
    if (!state.programAuthority || !state.locksAuthority) throw new Error("run program-authority and locks-authority first (no hot key may hold an upgrade authority once SOL flows)");
    await assertVault();
    const out = run(["scripts/setup.ts", "treasury", "--authority", need("vault")], { TOKEN_MINT: need("mint") });
    log(out.split("\n").filter(Boolean).join("\n   "));
    state.treasury = true;
    save();
    break;
  }

  case "handover-propose": {
    if (!state.treasury) throw new Error("run treasury first (launch order: … → treasury → handover)");
    const multisigPda = new PublicKey(need("multisig"));
    const vault = new PublicKey(need("vault"));
    await (tokenomics.methods as any).proposeAdmin(vault).accountsPartial({ admin: launcher.publicKey }).rpc();
    const accept: TransactionInstruction = await (tokenomics.methods as any).acceptAdmin().accountsPartial({ newAdmin: vault }).instruction();
    const index = await sq.proposeVaultTx(connection, launcher, multisigPda, [accept], { memo: "Accept buyback_splitter admin" });
    state.handoverTx = index.toString();
    save();
    log(`proposal #${index}: vault accepts buyback_splitter admin → voters approve, then launch.ts handover-execute`);
    break;
  }

  case "handover-execute": {
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need("handoverTx"));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    if (status !== "Approved") throw new Error(`proposal #${index} is ${status}`);
    log(`admin handed to vault: ${await sq.execute(connection, launcher, multisigPda, index)}`);
    break;
  }

  case "timelock-propose": {
    const multisigPda = new PublicKey(need("multisig"));
    {
      // the time lock goes on only after the vault really is the admin, with nothing else queued
      // (a config change can make still-pending proposals stale)
      const c: any = await (tokenomics.account as any).config.fetch(P.config, "confirmed");
      if (!c.admin.equals(new PublicKey(need("vault")))) throw new Error("the vault is not the program admin yet — run handover-propose / handover-execute first");
      const pending = (await sq.inspect(connection, multisigPda)).pending;
      if (pending.length) throw new Error(`proposal(s) ${pending.map((p) => `#${p.index} (${p.status})`).join(", ")} still pending — execute or cancel them first`);
    }
    const secs = cfg.squads.postLaunchTimeLockSeconds ?? 172_800;
    const index = await sq.proposeSetTimeLock(connection, launcher, multisigPda, secs);
    state.timelockTx = index.toString();
    save();
    log(`proposal #${index}: set Squads time lock to ${secs}s → approve in Squads, then launch.ts timelock-execute`);
    break;
  }

  case "timelock-execute": {
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need("timelockTx"));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    if (status !== "Approved") throw new Error(`proposal #${index} is ${status}`);
    log(`time lock set: ${await sq.executeConfig(connection, launcher, multisigPda, index)}`);
    const i = await sq.inspect(connection, multisigPda);
    log(`multisig: threshold ${i.threshold}, time lock ${i.timeLock}s`);
    break;
  }

  case "locks-authority": {
    // token_locks stays upgradeable, but ONLY by the multisig vault (48h time lock, watchdog alerts)
    const vault = need("vault");
    if (!state.programAuthority) throw new Error("run program-authority first (launch order: init → program-authority → locks-authority → treasury)");
    await assertVault();
    const out = solanaCli(["program", "set-upgrade-authority", LOCKS_PROGRAM, "--new-upgrade-authority", vault, "--skip-new-upgrade-authority-signer-check"]);
    log(out.trim());
    state.locksAuthority = vault;
    save();
    break;
  }

  case "locks-upgrade-propose": {
    // Upgrade token_locks through the multisig. Prepare the buffer first:
    //   solana program write-buffer target/deploy/token_locks.so
    //   solana program set-buffer-authority <buffer> --new-buffer-authority <vault>
    const buffer = new PublicKey(values.buffer ?? (() => { throw new Error("--buffer <address> required"); })());
    const vault = new PublicKey(need("vault"));
    const programId = new PublicKey(LOCKS_PROGRAM);
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_UPGRADEABLE)[0];
    const bi = await connection.getAccountInfo(buffer);
    if (!bi || bi.data[0] !== 1 || bi.data[4] !== 1 || !new PublicKey(bi.data.subarray(5, 37)).equals(vault))
      throw new Error("buffer missing or its authority is not the vault - run solana program set-buffer-authority first");
    const ix: TransactionInstruction = {
      programId: BPF_UPGRADEABLE,
      keys: [
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: programId, isSigner: false, isWritable: true },
        { pubkey: buffer, isSigner: false, isWritable: true },
        { pubkey: vault, isSigner: false, isWritable: true }, // spill: buffer rent refund
        { pubkey: new PublicKey("SysvarRent111111111111111111111111111111111"), isSigner: false, isWritable: false },
        { pubkey: new PublicKey("SysvarC1ock11111111111111111111111111111111"), isSigner: false, isWritable: false },
        { pubkey: vault, isSigner: true, isWritable: false }, // upgrade authority
      ],
      data: Buffer.from([3, 0, 0, 0]), // UpgradeableLoaderInstruction::Upgrade
    } as TransactionInstruction;
    const index = await sq.proposeVaultTx(connection, launcher, new PublicKey(need("multisig")), [ix], { memo: "Upgrade token_locks" });
    state.locksUpgradeTx = index.toString();
    save();
    log(`proposal #${index}: upgrade token_locks from buffer ${buffer.toBase58()} → approve in Squads, wait the time lock, then launch.ts locks-upgrade-execute`);
    break;
  }

  case "locks-upgrade-execute": {
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need("locksUpgradeTx"));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    if (status !== "Approved") throw new Error(`proposal #${index} is ${status}`);
    log(`token_locks upgraded: ${await sq.execute(connection, launcher, multisigPda, index)}`);
    break;
  }

  case "finalize-propose": {
    if (!values["i-understand-this-is-permanent"]) throw new Error("this permanently freezes buyback_splitter; re-run with --i-understand-this-is-permanent");
    const vault = new PublicKey(need("vault"));
    const programData = PublicKey.findProgramAddressSync([tokenomics.programId.toBuffer()], BPF_UPGRADEABLE)[0];
    const pd = (await connection.getAccountInfo(programData))?.data;
    if (!pd || pd[12] !== 1 || !new PublicKey(pd.subarray(13, 45)).equals(vault)) throw new Error("buyback_splitter's upgrade authority is not the vault — run program-authority first (or it is already frozen)");
    const ix: TransactionInstruction = {
      programId: BPF_UPGRADEABLE,
      keys: [
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: vault, isSigner: true, isWritable: false }, // current authority; no new authority → frozen forever
      ],
      data: Buffer.from([4, 0, 0, 0]), // UpgradeableLoaderInstruction::SetAuthority
    } as TransactionInstruction;
    const index = await sq.proposeVaultTx(connection, launcher, new PublicKey(need("multisig")), [ix], { memo: "PERMANENTLY freeze buyback_splitter" });
    state.finalizeTx = index.toString();
    save();
    log(`proposal #${index}: freeze buyback_splitter → approve in Squads, wait the time lock, then launch.ts finalize-execute`);
    break;
  }

  case "finalize-execute": {
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need("finalizeTx"));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    if (status !== "Approved") throw new Error(`proposal #${index} is ${status}`);
    log(`buyback_splitter frozen: ${await sq.execute(connection, launcher, multisigPda, index)}`);
    state.finalized = true;
    save();
    break;
  }

  case "preflight": {
    const problems: string[] = [];
    const okp = (m: string) => log(`OK    ${m}`);
    const bad = (m: string) => problems.push(m);
    const placeholders = JSON.stringify(cfg).match(/<[^>]+>/g);
    if (placeholders) bad(`launch.config.json still has placeholders: ${[...new Set(placeholders)].join(", ")}`);
    else okp("launch.config.json filled in");
    const genesis = await connection.getGenesisHash();
    const isMainnet = genesis === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    if (cfg.cluster === "mainnet-beta" && !isMainnet) bad(`RPC_URL is not mainnet (genesis ${genesis})`);
    else okp(`cluster ${isMainnet ? "mainnet-beta" : cfg.cluster}`);
    const TREASURY_CREATOR = "Evic8yyVQCDixxzezQ95UGrGmUYYPPxsxyJ5iNFRZb9D";
    if (launcher.publicKey.toBase58() !== TREASURY_CREATOR) bad(`KEYPAIR is ${launcher.publicKey.toBase58()}; the treasury lock requires ${TREASURY_CREATOR}`);
    else okp("deploy wallet = treasury creator Evic8y…");
    const bal = (await connection.getBalance(launcher.publicKey)) / 1e9;
    const needSol = state.multisig ? 1 : 9;
    if (bal < needSol) bad(`deploy wallet has ${bal} SOL; need ≥ ${needSol} SOL for the remaining steps`);
    else okp(`deploy wallet balance ${bal} SOL`);
    const voters: string[] = cfg.squads.voters;
    const badVoters = voters.filter((v) => { try { return new PublicKey(v).toBase58() !== v; } catch { return true; } });
    if (badVoters.length) bad(`squads.voters has entries that are not wallet addresses: ${badVoters.join(", ")}`);
    // the deploy wallet may be a voter; voters, bots and (non-voting) deploy must otherwise all differ
    const keys = [...new Set([launcher.publicKey.toBase58(), ...voters]), cfg.bots.keeper, cfg.bots.publisher];
    const dupes = [...voters.filter((k, i) => voters.indexOf(k) !== i), ...keys.filter((k, i) => keys.indexOf(k) !== i)];
    if (dupes.length) bad(`the same wallet is used for more than one role: ${[...new Set(dupes)].join(", ")} — voters, keeper and publisher must all differ`);
    else okp("voter / keeper / publisher wallets are all distinct");
    if (cfg.squads.threshold < 1 || cfg.squads.threshold > voters.length) bad("bad squads threshold");
    else if (voters.includes(launcher.publicKey.toBase58()) && cfg.squads.threshold < 2) bad("the deploy wallet is a voter, so threshold must be ≥ 2 (it is a hot key)");
    else okp(`multisig ${cfg.squads.threshold}-of-${voters.length}${voters.includes(launcher.publicKey.toBase58()) ? " (deploy wallet is one voter)" : ""}`);
    if (voters.includes("DkUoDnGitvcLqDRSehUvFuo4Fw5Lxwq5NZsndM5RXAFy"))
      okp("note: the dev wallet is a voter; it alone can also redirect the 5% dev SOL (rotate_dev_beneficiary) — by design");
    if ((cfg.squads.postLaunchTimeLockSeconds ?? 0) < 86_400) bad("postLaunchTimeLockSeconds should be ≥ 24h (48h recommended)");
    else okp(`post-launch Squads time lock ${(cfg.squads.postLaunchTimeLockSeconds / 3600).toFixed(0)}h`);
    for (const [role, v] of [["keeper", process.env.VAULT_KEEPER_PUBKEY], ["publisher", process.env.VAULT_PUBLISHER_PUBKEY]] as const) {
      if (!v) bad(`run preflight through the vault (vault.ts run --role launch …) so the ${role} key can be compared with launch.config.json`);
      else if (cfg.bots[role] !== v) bad(`launch.config.json bots.${role} is ${cfg.bots[role]}, but the vault's ${role} key (the one server-push installs) is ${v}`);
      else okp(`bots.${role} = the vault's ${role} key`);
    }
    if (!process.env.HELIUS_LAUNCH_API_KEY_SET) bad("HELIUS_LAUNCH_API_KEY is not set in the vault — this laptop would use the keeper's (IP-locked) key, so emergency guardian commands would fail. vault.ts set HELIUS_LAUNCH_API_KEY");
    else okp("this laptop has its own Helius key (HELIUS_LAUNCH_API_KEY)");
    for (const role of ["keeper", "publisher"]) {
      if (/^</.test(cfg.bots[role])) continue; // placeholder, already reported
      const b = (await connection.getBalance(new PublicKey(cfg.bots[role])).catch(() => 0)) / 1e9;
      const min = role === "keeper" ? 1 : 0.1; // keeper runs the every-minute pipeline (~0.2–0.3 SOL/day after graduation)
      if (b < min) bad(`${role} wallet has ${b} SOL (fund ≥ ${min} SOL for fees)`);
      else okp(`${role} wallet funded (${b} SOL)`);
    }
    if (!placeholders) {
      try {
        // try the link as given, then Pinata's gateway for the same CID (public gateways rate-limit)
        const cid = cfg.coin.metadataUri.match(/(?:ipfs:\/\/|\/ipfs\/)([A-Za-z0-9]+)/)?.[1];
        const urls = [cfg.coin.metadataUri.replace(/^ipfs:\/\//, "https://ipfs.io/ipfs/"), ...(cid ? [`https://gateway.pinata.cloud/ipfs/${cid}`] : [])];
        let meta: any;
        for (const u of urls) {
          meta = await fetch(u, { signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
          if (meta) break;
        }
        if (!meta) throw new Error(`no gateway returned it (${urls.join(", ")})`);
        if (!meta.name || !meta.symbol || !meta.image) bad("coin metadata JSON is missing name/symbol/image");
        else okp(`coin metadata reachable (${meta.name} / ${meta.symbol})`);
      } catch (e) {
        bad(`coin metadata not reachable: ${(e as Error).message}`);
      }
    }
    {
      const sec = readFileSync(fileURLToPath(new URL("../../security.json", import.meta.url)), "utf8");
      const holes = sec.match(/<[^>]+>|example\.com|Audit Firm A/g);
      if (holes) bad(`security.json still has placeholders (${holes.length}) — fill in contact, URLs, source revision`);
      else okp("security.json filled in (upload with: anchor program deploy --security-metadata)");
    }
    for (const [name, id] of [["token_locks", "3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE"], ["buyback_splitter", tokenomics.programId.toBase58()]]) {
      const info = await connection.getAccountInfo(new PublicKey(id));
      okp(`${name} ${info ? "deployed" : "NOT deployed yet (step 1)"}`);
    }
    if (problems.length) {
      for (const p of problems) console.log(`   FAIL  ${p}`);
      process.exit(1);
    }
    log("preflight passed");
    break;
  }

  case "status": {
    console.log(JSON.stringify(state, null, 2));
    if (state.guardianMultisig) {
      const g = await sq.inspect(connection, new PublicKey(state.guardianMultisig));
      log(`guardian: threshold ${g.threshold}, time lock ${g.timeLock}s${g.timeLock ? "  ← MUST be 0" : ""}, ${g.members.length} members`);
      const c: any = await (tokenomics.account as any).config.fetchNullable(P.config);
      if (c) log(`config.guardian ${c.guardian.toBase58()}${c.guardian.toBase58() === state.guardian ? " ✓" : "  ← does not match the guardian vault"}; keeper ${c.keeper.toBase58()}; publisher ${c.publisher.toBase58()}`);
    }
    {
      const li = await connection.getAccountInfo(TREASURY_LOCK);
      if (li && state.vault) log(`treasury lock authority ${new PublicKey(li.data.subarray(40, 72)).toBase58()}${new PublicKey(li.data.subarray(40, 72)).toBase58() === state.vault ? " ✓ (vault)" : "  ← NOT the vault"}`);
    }
    if (state.multisig) {
      const i = await sq.inspect(connection, new PublicKey(state.multisig));
      log(`multisig: threshold ${i.threshold}, time lock ${i.timeLock}s, config authority ${i.configAuthority}`);
      for (const m of i.members) log(`  member ${m.key}  vote=${m.vote} initiate=${m.initiate} execute=${m.execute}`);
      for (const p of i.pending) log(`  PENDING proposal #${p.index}: ${p.status}`);
    }
    for (const [name, id] of [["buyback_splitter", tokenomics.programId], ["token_locks", new PublicKey(LOCKS_PROGRAM)]] as const) {
      const pd = (await connection.getAccountInfo(PublicKey.findProgramAddressSync([id.toBuffer()], BPF_UPGRADEABLE)[0]))?.data;
      log(`${name} upgrade authority: ${pd ? (pd[12] === 1 ? new PublicKey(pd.subarray(13, 45)).toBase58() : "none (frozen)") : "not deployed"}`);
    }
    break;
  }

  default:
    console.log("steps: preflight | multisig | guardian | coin-propose | approve | coin-execute | init | program-authority | treasury | handover-propose | handover-execute | timelock-propose | timelock-execute | locks-authority | finalize-propose | finalize-execute | status | guardian-revoke | guardian-disable | guardian-execute | locks-upgrade-propose | locks-upgrade-execute");
}
void PUMP_FEES_PROGRAM;
