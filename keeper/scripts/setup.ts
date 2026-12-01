// One-time launch setup. Run as the program UPGRADE AUTHORITY (KEYPAIR=...).
//
//   TOKEN_MINT=<mint> KEEPER=<pubkey> PUBLISHER=<pubkey> node scripts/setup.ts init
//   node scripts/setup.ts treasury [--amount <raw tokens>] [--authority <multisig>]   (also pins it as the 5% SOL treasury)
//   node scripts/setup.ts dev-beneficiary --wallet <dev wallet>                     (receives the 5% dev SOL monthly)
//   node scripts/setup.ts vesting  --amount 30000000000000 --beneficiary <dev> --start 2027-01 --months 12 [--seed 1]
//   node scripts/setup.ts handover --multisig <squads vault>     (then accept from the multisig)
import { parseArgs } from "node:util";
import { PublicKey, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getMint,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { ata, BN, connect, env, pdas, tokenProgramOf, toBN } from "../src/chain.ts";

const DAY = 86_400;
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    amount: { type: "string" },
    authority: { type: "string" },
    beneficiary: { type: "string" },
    start: { type: "string" },
    months: { type: "string" },
    seed: { type: "string", default: "1" },
    multisig: { type: "string" },
    wallet: { type: "string" },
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
      allowPreGraduationBuyback: env("ALLOW_PRE_GRAD_BUYBACK", "true") === "true",
      minEpochInterval: [toBN(6 * DAY), toBN(20 * 3600)],
      challengePeriod: [toBN(Number(env("CHALLENGE_WEEKLY_SECS", String(6 * 3600)))), toBN(Number(env("CHALLENGE_DAILY_SECS", "3600")))],
      claimWindow: [toBN(90 * DAY), toBN(30 * DAY)],
    };
    const [programData] = PublicKey.findProgramAddressSync(
      [tokenomics.programId.toBuffer()],
      new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
    );
    const sig = await tokenomics.methods
      .initialize(params, new PublicKey(env("KEEPER")), new PublicKey(env("PUBLISHER")))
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
    console.log("\nNext: `setup.ts treasury` and `setup.ts dev-beneficiary` — revenue can't be split until both are set.");
    console.log("Send project revenue (creator fees etc.) to:", P.revenue.toBase58());
    break;
  }

  case "treasury": {
    // 1-year lock; authority should be your multisig now, later a governance PDA.
    const seed = BigInt(values.seed!);
    const authority = new PublicKey(values.authority ?? signer.publicKey.toBase58());
    const unlockTs = Math.floor(Date.now() / 1000) + 365 * DAY;
    const [timelock] = PublicKey.findProgramAddressSync(
      [Buffer.from("timelock"), signer.publicKey.toBuffer(), new BN(seed.toString()).toArrayLike(Buffer, "le", 8)],
      locks.programId,
    );
    await locks.methods.createTimelock(toBN(seed), toBN(unlockTs), authority).accountsPartial({ creator: signer.publicKey }).rpc();
    console.log("timelock:", timelock.toBase58(), "unlocks", new Date(unlockTs * 1000).toISOString());
    if (values.amount) {
      const vault = ata(timelock, mint, tokenProgram);
      const { decimals } = await getMint(connection, mint, undefined, tokenProgram);
      const tx = new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, vault, timelock, mint, tokenProgram),
        createTransferCheckedInstruction(ata(signer.publicKey, mint, tokenProgram), mint, vault, signer.publicKey, BigInt(values.amount), decimals, [], tokenProgram),
      );
      console.log("treasury tokens deposited:", await provider.sendAndConfirm(tx));
    }
    // Pin it as the destination of the 5% SOL treasury share (one-time, admin only).
    const sig = await tokenomics.methods.setTreasury().accountsPartial({ admin: signer.publicKey, treasury: timelock }).rpc();
    console.log("5% SOL treasury share now flows into the timelock:", sig);
    break;
  }

  case "dev-beneficiary": {
    const sig = await tokenomics.methods
      .setDevBeneficiary(new PublicKey(values.wallet!))
      .accountsPartial({ admin: signer.publicKey })
      .rpc();
    console.log("5% dev SOL share will be released monthly to", values.wallet, sig);
    break;
  }

  case "vesting": {
    const [y, m] = values.start!.split("-").map(Number);
    const seed = BigInt(values.seed!);
    const sig = await locks.methods
      .createVesting(toBN(seed), new PublicKey(values.beneficiary!), toBN(BigInt(values.amount!)), y, m, Number(values.months))
      .accountsPartial({
        creator: signer.publicKey,
        mint,
        funderToken: ata(signer.publicKey, mint, tokenProgram),
        tokenProgram,
      })
      .rpc();
    console.log(`vesting created (first release ${values.start}-01 00:00 UTC):`, sig);
    break;
  }

  case "handover": {
    // Step 1 of 2. Step 2 = `accept_admin` signed by the multisig (e.g. via Squads tx builder).
    const sig = await tokenomics.methods.proposeAdmin(new PublicKey(values.multisig!)).accountsPartial({ admin: signer.publicKey }).rpc();
    console.log("admin handover proposed:", sig);
    break;
  }

  default:
    console.log("usage: setup.ts init | treasury | dev-beneficiary | vesting | handover  (see header)");
}
