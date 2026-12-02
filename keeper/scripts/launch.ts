// Launch orchestrator — run each step in order. Progress is saved to the state file so
// steps can be run (and re-run) separately. Signs with KEYPAIR = deploy/launch wallet
// (program upgrade authority + Squads proposer). Voters approve in the Squads app.
//
//   node scripts/launch.ts <step> --config launch.config.json [--state launch-state.<cluster>.json]
//
// Steps:
//   multisig        create the Squads multisig (proposer = KEYPAIR, voters from config) and fund the vault
//   coin-propose    propose ONE vault transaction: mint the coin (vault = creator) + fee sharing
//                   100% → revenue PDA + lock — atomic, so fees are routed from the very first trade
//   approve         (only for voters whose keypair files you list in --voter-keys; otherwise use the Squads app)
//   coin-execute    execute it once approved
//   init            initialize buyback_splitter for the new mint (vault ATAs, dev wallet, params)
//   realm           create the token holders' Realms DAO (community token = the coin; authority = vault)
//   treasury        create the treasury lock (2028-01-01, pinned to the Realm, authority = vault) + set_treasury
//   handover-propose / handover-execute   make the vault the buyback_splitter admin
//   timelock-propose / timelock-execute   after launch: every multisig action must wait
//                   `squads.postLaunchTimeLockSeconds` (default 48h) before it can execute
//   finalize        PERMANENTLY freeze both programs (needs --i-understand-this-is-permanent)
// Hand the treasury and the DAO to token holders (any time after launch; each *-propose → approve
// in Squads → *-execute, and each waits the multisig's 48h time lock):
//   dao-governance-propose / -execute     create the DAO's governance (voting rules from config.dao.vote)
//   dao-nominate-propose / -execute       nominate that governance as treasury-lock authority (7-day notice)
//   dao-accept-ix                         print the accept instruction for a DAO proposal (after 7 days)
//   dao-realm-authority-propose / -execute   the DAO governs its own Realm (last step)
//   preflight       mainnet readiness checks (run before every launch step; refuses on problems)
//   status          print everything
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BN, Program } from "@anchor-lang/core";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { getRealm, serializeInstructionToBase64 } from "@solana/spl-governance";
import { createGovernanceIxs, createRealmIxs, setRealmAuthorityIx } from "../src/realm.ts";
import { connect, loadKeypair, pdas } from "../src/chain.ts";
import { sharingConfigOf, PUMP_FEES_PROGRAM, PUMP_PROGRAM } from "../src/pumpfees.ts";
import * as sq from "../src/squads.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "launch.config.json" },
    state: { type: "string" },
    "voter-keys": { type: "string" },
    "i-understand-this-is-permanent": { type: "boolean", default: false },
  },
});
const step = positionals[0];
const cfg = JSON.parse(readFileSync(values.config!, "utf8"));
const { connection, signer: launcher, provider, tokenomics, locks } = connect();
const TREASURY_LOCK = new PublicKey("Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa");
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
    log(`members: proposer ${launcher.publicKey.toBase58()} (initiate+execute), voters ${voters.map(String).join(", ")} — threshold ${cfg.squads.threshold}`);
    break;
  }

  case "coin-propose": {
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
    const latest = ["realmAuthTx", "nominateTx", "governanceTx", "timelockTx", "handoverTx", "coinTx"]
      .map((k) => state[k]).filter(Boolean).map(BigInt).sort((a, b) => (a > b ? -1 : 1))[0];
    if (!positionals[1] && !latest) throw new Error("no proposal yet - run a *-propose step first");
    const index = BigInt(positionals[1] ?? latest);
    log(`approving proposal #${index}`);
    for (const f of (values["voter-keys"] ?? "").split(",").filter(Boolean)) {
      const kp = loadKeypair(f);
      await sq.approve(connection, kp, multisigPda, index);
      log(`approved #${index} by ${kp.publicKey.toBase58()}`);
    }
    log(`status: ${await sq.proposalStatus(connection, multisigPda, index)}`);
    break;
  }

  case "coin-execute": {
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need("coinTx"));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    if (status !== "Approved") throw new Error(`proposal #${index} is ${status}; needs approval first`);
    const sig = await sq.execute(connection, launcher, multisigPda, index);
    log(`coin minted + fee lock set: ${sig}`);
    const fees: any = new Program(idl("pump_fees"), provider);
    const sc = await fees.account.sharingConfig.fetch(sharingConfigOf(new PublicKey(need("mint"))), "confirmed");
    log(`fee sharing: ${sc.shareholders.map((s: any) => `${s.address.toBase58()}:${s.shareBps}`).join(", ")}  admin_revoked=${sc.adminRevoked}`);
    break;
  }

  case "init": {
    const out = run(["scripts/setup.ts", "init"], { TOKEN_MINT: need("mint"), KEEPER: cfg.bots.keeper, PUBLISHER: cfg.bots.publisher });
    log(out.split("\n").filter((l) => /initialized|revenue/.test(l)).join("\n   "));
    state.initialized = true;
    save();
    break;
  }

  case "realm": {
    const mint = new PublicKey(need("mint"));
    const vault = new PublicKey(need("vault"));
    const { realm, ixs } = await createRealmIxs(connection, cfg.dao.name, mint, vault, launcher.publicKey, cfg.dao.minCommunityTokensToCreateGovernance);
    await sq.sendV0(connection, launcher, ixs);
    state.realm = realm.toBase58();
    save();
    log(`Realm "${cfg.dao.name}" ${state.realm}: community token = ${mint.toBase58()}, realm authority = vault (hand to the DAO's governance later)`);
    break;
  }

  case "treasury": {
    const out = run(["scripts/setup.ts", "treasury", "--authority", need("vault"), "--realm", need("realm")], { TOKEN_MINT: need("mint") });
    log(out.split("\n").filter(Boolean).join("\n   "));
    state.treasury = true;
    save();
    break;
  }

  case "handover-propose": {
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

  case "dao-governance-propose": {
    const realm = new PublicKey(need("realm"));
    const vault = new PublicKey(need("vault"));
    const v = cfg.dao.vote ?? {};
    const { governance, ixs } = await createGovernanceIxs(realm, new PublicKey(need("mint")), vault, TREASURY_LOCK, {
      ...v,
      minTokensToCreateProposal: v.minTokensToCreateProposal ?? cfg.dao.minCommunityTokensToCreateGovernance,
    });
    const index = await sq.proposeVaultTx(connection, launcher, new PublicKey(need("multisig")), ixs, { memo: "Create the DAO governance" });
    Object.assign(state, { governance: governance.toBase58(), governanceTx: index.toString() });
    save();
    log(`proposal #${index}: create DAO governance ${governance.toBase58()} (yes ≥ ${v.yesVotePercent ?? 10}% of supply, ${v.votingDays ?? 3}-day votes, ${v.holdUpHours ?? 24}h hold-up)`);
    break;
  }
  case "dao-nominate-propose": {
    const governance = new PublicKey(need("governance"));
    const gi = await connection.getAccountInfo(governance);
    if (!gi) throw new Error("governance not created yet - run dao-governance-execute first");
    const ix = await (locks.methods as any).proposeTimelockAuthority(governance)
      .accountsPartial({ timelock: TREASURY_LOCK, authority: new PublicKey(need("vault")) }).instruction();
    const index = await sq.proposeVaultTx(connection, launcher, new PublicKey(need("multisig")), [ix], { memo: "Nominate the DAO as treasury authority" });
    state.nominateTx = index.toString();
    save();
    log(`proposal #${index}: nominate ${governance.toBase58()} as treasury-lock authority (DAO can accept 7 days after execution)`);
    break;
  }
  case "dao-accept-ix": {
    const governance = new PublicKey(need("governance"));
    const ix: TransactionInstruction = await (locks.methods as any).acceptTimelockAuthority()
      .accountsPartial({ timelock: TREASURY_LOCK, newAuthority: governance }).instruction();
    const lock: any = await (locks.account as any).timeLock.fetch(TREASURY_LOCK);
    const from = Number(lock.pendingSince) + 7 * 86_400;
    log(`pending authority: ${lock.pendingAuthority.toBase58()}  acceptable from ${Number(lock.pendingSince) ? new Date(from * 1000).toISOString() : "(not nominated yet)"}`);
    log("In app.realms.today → your DAO → New proposal → Add instruction → 'Execute custom instruction' → paste:");
    log(`program ${ix.programId.toBase58()}  accounts ${ix.keys.map((k) => `${k.pubkey.toBase58()}${k.isSigner ? "(signer)" : ""}${k.isWritable ? "(w)" : ""}`).join(", ")}  data(base64) ${ix.data.toString("base64")}`);
    log(`instruction (base64, Realms format): ${serializeInstructionToBase64(ix)}`);
    break;
  }
  case "dao-realm-authority-propose": {
    const ix = setRealmAuthorityIx(new PublicKey(need("realm")), new PublicKey(need("vault")), new PublicKey(need("governance")));
    const index = await sq.proposeVaultTx(connection, launcher, new PublicKey(need("multisig")), [ix], { memo: "Realm authority -> DAO governance" });
    state.realmAuthTx = index.toString();
    save();
    log(`proposal #${index}: hand the Realm's authority to the DAO governance`);
    break;
  }
  case "dao-governance-execute":
  case "dao-nominate-execute":
  case "dao-realm-authority-execute": {
    const key = { "dao-governance-execute": "governanceTx", "dao-nominate-execute": "nominateTx", "dao-realm-authority-execute": "realmAuthTx" }[step]!;
    const multisigPda = new PublicKey(need("multisig"));
    const index = BigInt(need(key));
    const status = await sq.proposalStatus(connection, multisigPda, index);
    if (status !== "Approved") throw new Error(`proposal #${index} is ${status}`);
    log(`${step}: ${await sq.execute(connection, launcher, multisigPda, index)}`);
    break;
  }

  case "finalize": {
    if (!values["i-understand-this-is-permanent"]) throw new Error("this permanently freezes both programs; re-run with --i-understand-this-is-permanent");
    for (const id of ["3nkDGeUsszhAZj9X7tfmCtbd5iUGM74ykd4fPphQgxUE", tokenomics.programId.toBase58()]) {
      const out = execFileSync("solana", ["program", "set-upgrade-authority", id, "--final", "-u", connection.rpcEndpoint, "-k", process.env.KEYPAIR ?? `${process.env.HOME}/.config/solana/id.json`], { encoding: "utf8" });
      log(out.trim());
    }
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
    const keys = [launcher.publicKey.toBase58(), ...cfg.squads.voters, cfg.bots.keeper, cfg.bots.publisher];
    const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
    if (dupes.length) bad(`the same wallet is used for more than one role: ${[...new Set(dupes)].join(", ")} — deploy, voter, keeper and publisher must all differ`);
    else okp("deploy / voter / keeper / publisher wallets are all distinct");
    if (cfg.squads.threshold < 1 || cfg.squads.threshold > cfg.squads.voters.length) bad("bad squads threshold");
    if ((cfg.squads.postLaunchTimeLockSeconds ?? 0) < 86_400) bad("postLaunchTimeLockSeconds should be ≥ 24h (48h recommended)");
    else okp(`post-launch Squads time lock ${(cfg.squads.postLaunchTimeLockSeconds / 3600).toFixed(0)}h`);
    for (const role of ["keeper", "publisher"]) {
      if (/^</.test(cfg.bots[role])) continue; // placeholder, already reported
      const b = (await connection.getBalance(new PublicKey(cfg.bots[role])).catch(() => 0)) / 1e9;
      const min = role === "keeper" ? 1 : 0.1; // keeper runs the every-minute pipeline (~0.2–0.3 SOL/day after graduation)
      if (b < min) bad(`${role} wallet has ${b} SOL (fund ≥ ${min} SOL for fees)`);
      else okp(`${role} wallet funded (${b} SOL)`);
    }
    if (!placeholders) {
      try {
        const meta = await (await fetch(cfg.coin.metadataUri.replace(/^ipfs:\/\//, "https://ipfs.io/ipfs/"), { signal: AbortSignal.timeout(15_000) })).json();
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
    if (state.multisig) {
      const i = await sq.inspect(connection, new PublicKey(state.multisig));
      log(`multisig: threshold ${i.threshold}, time lock ${i.timeLock}s, config authority ${i.configAuthority}`);
      for (const m of i.members) log(`  member ${m.key}  vote=${m.vote} initiate=${m.initiate} execute=${m.execute}`);
      for (const p of i.pending) log(`  PENDING proposal #${p.index}: ${p.status}`);
    }
    if (state.realm) {
      const r = await getRealm(connection, new PublicKey(state.realm));
      log(`realm authority: ${r.account.authority?.toBase58() ?? "none"}  community mint: ${r.account.communityMint.toBase58()}`);
    }
    break;
  }

  default:
    console.log("steps: multisig | coin-propose | approve | coin-execute | init | realm | treasury | handover-propose | handover-execute | finalize | status");
}
void PUMP_FEES_PROGRAM;
