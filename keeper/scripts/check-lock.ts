// Checks a personal lock on-chain and prints its line for keeper/locks.json. Read-only, no keypair.
//   RPC_URL=... TOKEN_MINT=... node scripts/check-lock.ts --account <locked token account> --wallet <your wallet>
// With no arguments it checks every lock already listed. Read the lock's end date and "can't be
// cancelled" on the lock service's own page: this script doesn't know every service's format.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Connection, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { pdas, rewardExclusions } from "../src/chain.ts";
import { assertLocksAllowed, parseLocks, personalLocks } from "../src/locks.ts";

const { values } = parseArgs({ options: { account: { type: "string" }, wallet: { type: "string" } } });
if (!process.env.RPC_URL || !process.env.TOKEN_MINT) throw new Error("set RPC_URL and TOKEN_MINT");
const connection = new Connection(process.env.RPC_URL, "confirmed");
const mint = new PublicKey(process.env.TOKEN_MINT);
const mintInfo = await connection.getAccountInfo(mint);
if (!mintInfo) throw new Error("no such coin on this RPC");
const programId = new PublicKey(JSON.parse(readFileSync(new URL("../../idls/buyback_splitter.json", import.meta.url), "utf8")).address);
// pools, launch curve and project vaults; also refuses to start if a listed lock is one of them
const excluded = rewardExclusions(pdas(programId), mint, mintInfo.owner);
let bad = 0;
const check = (ok: boolean, text: string) => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${text}`);
  if (!ok) bad++;
};

async function look(account: string, wallet: string) {
  const info = await connection.getAccountInfo(new PublicKey(account));
  const token = !!info && (info.owner.equals(TOKEN_2022_PROGRAM_ID) || info.owner.equals(TOKEN_PROGRAM_ID)) && info.data.length >= 165;
  console.log(account);
  check(token, "is a token account");
  if (!token) return undefined;
  check(new PublicKey(info!.data.subarray(0, 32)).equals(mint), "holds this coin");
  const lock = new PublicKey(info!.data.subarray(32, 64));
  const amount = info!.data.readBigUInt64LE(64);
  check(amount > 0n, `holds ${amount} raw units`);
  check(!PublicKey.isOnCurve(lock.toBytes()), `is owned by a contract, not by somebody's wallet (${lock.toBase58()})`);
  check(PublicKey.isOnCurve(new PublicKey(wallet).toBytes()), `${wallet} is an ordinary wallet`);
  const all = await connection.getTokenAccountsByOwner(lock, { mint });
  check(all.value.length === 1, `that contract address holds this one account only (${all.value.length}): not a shared pot or a pool`);
  const program = (await connection.getAccountInfo(lock))?.owner.toBase58();
  console.log(`       lock contract: ${program ?? "(no data at the owner address)"}`);
  return { lock: lock.toBase58(), account, wallet, amount: amount.toString() };
}

if (values.account && values.wallet) {
  const line = await look(values.account, values.wallet);
  if (line) {
    try {
      parseLocks([line]);
      assertLocksAllowed([line], excluded);
      check(true, "is not a pool, vault or excluded wallet");
    } catch (e: any) {
      check(false, e.message);
    }
  }
  if (line && !bad) {
    console.log(`\nline for locks.json:\n${JSON.stringify(line)}`);
  }
} else {
  const locks = personalLocks();
  if (!locks.length) console.log("locks.json lists no locks");
  for (const l of locks) {
    const now = await look(l.account, l.wallet);
    check(now?.lock === l.lock, "the lock address is the listed one");
    check(BigInt(now?.amount ?? "0") >= BigInt(l.amount), "at least the listed amount is still in the escrow");
    const escrow = await connection.getAccountInfo(new PublicKey(l.lock));
    if (!escrow || escrow.data.length < 208) check(false, "lock account is not a Jupiter Lock escrow");
    else {
      const cliff = Number(escrow.data.readBigUInt64LE(144));
      const freq = Number(escrow.data.readBigUInt64LE(152));
      const periods = Number(escrow.data.readBigUInt64LE(176));
      const claimed = escrow.data.readBigUInt64LE(184);
      const cancelled = escrow.data.readBigUInt64LE(200);
      const unlock = cliff + freq * periods;
      const cancelMode = escrow.data[138];
      const recipientMode = escrow.data[137];
      console.log(`       unlock ${new Date(unlock * 1000).toISOString()}  cancel_mode ${cancelMode}  recipient_mode ${recipientMode}  claimed ${claimed}`);
      check(cancelled === 0n, "escrow is not cancelled");
      check(cancelMode === 0, "nobody can cancel this lock");
      check(recipientMode === 0, "the recipient cannot be changed");
      check(Date.now() / 1000 < unlock, `still locked until ${new Date(unlock * 1000).toISOString()}`);
      if (Date.now() / 1000 >= unlock) console.log("       this escrow is unlocked and claimable — do not describe it as locked");
    }
  }
}
if (bad) {
  console.error(`\n${bad} check(s) failed: don't list this lock`);
  process.exit(1);
}
