// FORK diagnostic: full logs + resolved accounts for update_fee_shares_v2 on the staged graduated coin.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Program } from "@anchor-lang/core";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { connect } from "../../src/chain.ts";
const dir = process.argv[2];
const idl = (n: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../../idls/${n}.json`, import.meta.url)), "utf8"));
const { provider } = connect();
const fees: any = new Program(idl("pump_fees"), provider);
const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"), FEES = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");
const mint = new PublicKey(readFileSync(`${dir}/mint.txt`, "utf8").trim());
const creator = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(`${dir}/creator.json`, "utf8"))));
const HHN = new PublicKey(process.argv[4]);
const sc = PublicKey.findProgramAddressSync([Buffer.from("sharing-config"), mint.toBuffer()], FEES)[0];
const bc = PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), mint.toBuffer()], PUMP)[0];
const cfg = await fees.account.sharingConfig.fetch(sc);
console.log("sharing config:", JSON.stringify({ version: cfg.version, status: cfg.status, admin: cfg.admin.toBase58(), revoked: cfg.adminRevoked, sh: cfg.shareholders.map((s: any) => s.address.toBase58() + ":" + s.shareBps) }));
const ix = await fees.methods.updateFeeSharesV2([{ address: new PublicKey(process.argv[3]), shareBps: 10000 }]).accountsPartial({
  authority: creator.publicKey, mint, sharingConfig: sc, bondingCurve: bc,
  pumpCreatorVault: PublicKey.findProgramAddressSync([Buffer.from("creator-vault"), sc.toBuffer()], PUMP)[0],
  quoteMint: NATIVE_MINT, tokenProgram: TOKEN_PROGRAM_ID,
}).remainingAccounts([creator.publicKey, HHN].map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }))).instruction();
const names = idl("pump_fees").instructions.find((i: any) => i.name === "update_fee_shares_v2").accounts.map((a: any) => a.name);
ix.keys.forEach((k: any, i: number) => console.log(String(i).padStart(2), (names[i] ?? "remaining").padEnd(30), k.pubkey.toBase58()));
const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 800_000 }), ix);
tx.feePayer = provider.wallet.publicKey;
tx.recentBlockhash = (await provider.connection.getLatestBlockhash()).blockhash;
tx.partialSign(creator);
const signed = await provider.wallet.signTransaction(tx);
const sim = await provider.connection.simulateTransaction(signed);
console.log((sim.value.logs ?? []).join("\n"));
