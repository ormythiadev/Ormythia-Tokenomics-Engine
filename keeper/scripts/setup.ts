// One-time launch setup. Run as the program UPGRADE AUTHORITY (KEYPAIR=...).
//
//   TOKEN_MINT=<mint> KEEPER=<pubkey> PUBLISHER=<pubkey> GUARDIAN=<guardian Squads vault> node scripts/setup.ts init
//   node scripts/setup.ts treasury --authority <Squads vault>
//       Creates the canonical treasury lock (run by the TREASURY_CREATOR wallet, seed 1 →
//       Ed77UoZ7otqhLjCjfxXat49k7Efm5Xq5v3tyxpumRMBa): unlocks exactly 2028-01-01 00:00 UTC; the
//       multisig vault is its authority (withdraws only after unlock) — and pins it as the 5% SOL treasury.
//   The 5% dev SOL wallet is hard-coded in the program (DEV_WALLET) and set automatically by `init`.
//   Treasury and dev shares are SOL only — no project tokens are locked or vested at launch.
//   node scripts/setup.ts handover --multisig <squads vault>     (then accept from the multisig)
import { parseArgs } from "node:util";
import { PublicKey, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { ata, BN, connect, env, pdas, tokenProgramOf, toBN } from "../src/chain.ts";

const DAY = 86_400;
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    authority: { type: "string" },
    multisig: { type: "string" },
  },
});

const { connection, signer, provider, tokenomics, locks } = connect();
const mint = new PublicKey(env("TOKEN_MINT"));
const tokenProgram = await tokenProgramOf(connection, mint);
const P = pdas(tokenomics.programId);

switch (positionals[0]) {
  case "init": {
    const params = {
      maxSwapLamports: toBN(BigInt(env("MAX_SWAP_LAMPORTS", String(5e9)))),
      maxSlippageBps: Number(env("MAX_SLIPPAGE_BPS", "300")),
      // OFF by default: before graduation there is no pool to price-check a swap against, so a
      // compromised keeper could route buyback SOL through a hostile pool. Buyback SOL simply
      // accumulates until graduation, then runs through the price-guarded PumpSwap path.
      allowPreGraduationBuyback: env("ALLOW_PRE_GRAD_BUYBACK", "false") === "true",
      // [weekly game tokens, daily airdrop tokens, hourly holder SOL]
      minEpochInterval: [toBN(6 * DAY), toBN(20 * 3600), toBN(55 * 60)],
      challengePeriod: [
        toBN(Number(env("CHALLENGE_WEEKLY_SECS", String(24 * 3600)))),
        toBN(Number(env("CHALLENGE_DAILY_SECS", String(4 * 3600)))),
        toBN(Number(env("CHALLENGE_HOURLY_SECS", String(3600)))),
      ],
      claimWindow: [toBN(90 * DAY), toBN(30 * DAY), toBN(3 * DAY)],
    };
    // These are fixed FOREVER at initialize. Show them, and refuse unusual values unless asked.
    console.log("permanent params:", JSON.stringify({ maxSwapLamports: params.maxSwapLamports.toString(), maxSlippageBps: params.maxSlippageBps, allowPreGraduationBuyback: params.allowPreGraduationBuyback, minEpochInterval: params.minEpochInterval.map(String), challengePeriod: params.challengePeriod.map(String), claimWindow: params.claimWindow.map(String) }));
    if (process.env.ALLOW_CUSTOM_PARAMS !== "1") {
      if (params.maxSlippageBps > 300) throw new Error(`MAX_SLIPPAGE_BPS=${params.maxSlippageBps} > 300 is permanent and widens what a stolen keeper can extract — unset it (or ALLOW_CUSTOM_PARAMS=1)`);
      if (BigInt(params.maxSwapLamports.toString()) > 5_000_000_000n) throw new Error("MAX_SWAP_LAMPORTS above 5 SOL — unset it (or ALLOW_CUSTOM_PARAMS=1)");
      for (const k of ["MAX_SWAP_LAMPORTS", "MAX_SLIPPAGE_BPS", "CHALLENGE_WEEKLY_SECS", "CHALLENGE_DAILY_SECS", "CHALLENGE_HOURLY_SECS", "ALLOW_PRE_GRAD_BUYBACK"])
        if (process.env[k] !== undefined) throw new Error(`${k} is set in the environment — leftover from a rehearsal? unset it (or ALLOW_CUSTOM_PARAMS=1)`);
    }
    const [programData] = PublicKey.findProgramAddressSync(
      [tokenomics.programId.toBuffer()],
      new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
    );
    const sig = await tokenomics.methods
      .initialize(
        params,
        new PublicKey(env("KEEPER")),
        new PublicKey(env("PUBLISHER")),
        // the guardian multisig vault (launch.ts passes it); local test chains may default to the signer
        new PublicKey(process.env.GUARDIAN ?? (/127\.0\.0\.1|localhost/.test(connection.rpcEndpoint) ? signer.publicKey.toBase58() : env("GUARDIAN"))),
      )
      .accountsPartial({
        admin: signer.publicKey,
        tokenMint: mint,
        tokenProgram,
        program: tokenomics.programId,
        programData,
      })
      .rpc();
    console.log("initialized:", sig);

    // Vault token accounts (idempotent; anyone could create them).
    const tx = new Transaction();
    for (const owner of [P.buyback, P.lp, P.rewards, P.airdrop]) {
      tx.add(createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, ata(owner, mint, tokenProgram), owner, mint, tokenProgram));
    }
    for (const owner of [P.buyback, P.lp]) {
      tx.add(createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, ata(owner, NATIVE_MINT, TOKEN_PROGRAM_ID), owner, NATIVE_MINT, TOKEN_PROGRAM_ID));
    }
    console.log("vault ATAs:", await provider.sendAndConfirm(tx));
    console.log("\nNext: `setup.ts treasury` — revenue can't be split until the treasury lock is registered.");
    console.log("Send project revenue (creator fees etc.) to:", P.revenue.toBase58());
    break;
  }

  case "treasury": {
    // Locked until 2028-01-01; authority = the multisig vault (a future DAO can be handed it later).
    const seed = 1n; // canonical treasury seed (TREASURY_LOCK_SEED in the program)
    const authority = new PublicKey(values.authority ?? signer.publicKey.toBase58());
    const unlockTs = 1_830_297_600; // 2028-01-01 00:00:00 UTC (pinned in buyback_splitter)
    const [timelock] = PublicKey.findProgramAddressSync(
      [Buffer.from("timelock"), signer.publicKey.toBuffer(), new BN(seed.toString()).toArrayLike(Buffer, "le", 8)],
      locks.programId,
    );
    const existing = await connection.getAccountInfo(timelock);
    if (!existing) {
      await locks.methods.createTimelock(toBN(seed), toBN(unlockTs), authority).accountsPartial({ creator: signer.publicKey }).rpc();
    } else {
      // an existing lock is only accepted if it already belongs to the intended authority
      const have = new PublicKey(existing.data.subarray(40, 72));
      if (!have.equals(authority)) throw new Error(`treasury lock ${timelock.toBase58()} already exists with authority ${have.toBase58()}, not ${authority.toBase58()} — refusing to register it`);
    }
    const lockData = (await connection.getAccountInfo(timelock, "confirmed"))!.data;
    if (!new PublicKey(lockData.subarray(40, 72)).equals(authority)) throw new Error("treasury lock authority mismatch after creation");
    console.log("timelock:", timelock.toBase58(), "unlocks", new Date(unlockTs * 1000).toISOString(), "authority", authority.toBase58());
    // Pin it as the destination of the 5% SOL treasury share (one-time, admin only).
    const sig = await tokenomics.methods.setTreasury().accountsPartial({ admin: signer.publicKey, treasury: timelock }).rpc();
    console.log("5% SOL treasury share now flows into the timelock:", sig);
    break;
  }

  case "handover": {
    // Step 1 of 2. Step 2 = `accept_admin` signed by the multisig (e.g. via Squads tx builder).
    const sig = await tokenomics.methods.proposeAdmin(new PublicKey(values.multisig!)).accountsPartial({ admin: signer.publicKey }).rpc();
    console.log("admin handover proposed:", sig);
    break;
  }

  default:
    console.log("usage: setup.ts init | treasury | handover  (see header)");
}
