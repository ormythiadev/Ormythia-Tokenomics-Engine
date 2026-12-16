import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { BITMAP_OFFSET, TX_MAX_BYTES, packClaims, pushClaims, txSize } from "../src/claims.ts";

const PROGRAM = Keypair.generate().publicKey;
const mint = Keypair.generate().publicKey;
const TOKEN = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

/** A claim-shaped instruction: 8 shared + 2 per-claimant accounts, proof of `depth` hashes. */
function fakeClaim(claimant: PublicKey, depth: number, shared: PublicKey[]): TransactionInstruction {
  return new TransactionInstruction({
    programId: PROGRAM,
    keys: [...shared.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })), { pubkey: claimant, isSigner: false, isWritable: true }, { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true }],
    data: Buffer.alloc(8 + 1 + 8 + 4 + 8 + 8 + 4 + 32 * depth),
  });
}

test("claims pack into transactions that always fit", () => {
  const payer = Keypair.generate().publicKey;
  const shared = Array.from({ length: 8 }, () => Keypair.generate().publicKey);
  for (const depth of [4, 10, 17]) {
    const items = Array.from({ length: 20 }, (_, i) => ({ item: i, ix: fakeClaim(Keypair.generate().publicKey, depth, shared) }));
    const groups = packClaims(payer, items, () => []);
    assert.deepEqual(groups.flat(), items.map((x) => x.item)); // every claim once, in order
    for (const g of groups) assert.ok(txSize(payer, g.map((i) => items[i].ix)) <= TX_MAX_BYTES);
    // small trees share transactions; at ~1,000 holders (depth 10) one claim nearly fills a tx
    if (depth <= 4) assert.ok(groups[0].length >= 2, `depth ${depth}: ${groups[0].length} per tx`);
  }
});

/** In-memory chain for pushClaims: records every RPC call; lands txs unless told otherwise. */
function fakeChain(n: number, opts: { alreadyClaimed?: Set<number>; dropFirst?: boolean } = {}) {
  const signer = Keypair.generate();
  const calls: Record<string, number> = {};
  const count = (m: string) => (calls[m] = (calls[m] ?? 0) + 1);
  const landed = new Map<string, null | object>();
  const leafOfIx = new Map<string, number>();
  const shared = Array.from({ length: 8 }, () => Keypair.generate().publicKey);
  const leaves = Array.from({ length: n }, (_, i) => ({ index: i, claimant: Keypair.generate().publicKey.toBase58(), sol: "5000000", tokens: "100", proof: Array(10).fill("00".repeat(32)) }));
  let height = 100;
  let dropped = false;
  const connection = {
    rpcEndpoint: "http://127.0.0.1:8899",
    getAccountInfo: async () => (count("getAccountInfo"), { data: Buffer.alloc(BITMAP_OFFSET + 64) }),
    getMinimumBalanceForRentExemption: async () => (count("getMinimumBalanceForRentExemption"), 890_880),
    getMultipleAccountsInfo: async (keys: PublicKey[]) => (count("getMultipleAccountsInfo"), keys.map(() => ({ lamports: 1 }))),
    getLatestBlockhash: async () => (count("getLatestBlockhash"), { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: height + 150 }),
    getBlockHeight: async () => (count("getBlockHeight"), height),
    sendRawTransaction: async (raw: Buffer) => {
      count("sendRawTransaction");
      const tx = Transaction.from(raw);
      assert.ok(tx.verifySignatures());
      const idx = tx.instructions.filter((ix) => ix.programId.equals(PROGRAM)).map((ix) => leafOfIx.get(ix.keys[8].pubkey.toBase58())!);
      if (idx.some((i) => opts.alreadyClaimed?.has(i))) throw new Error("Simulation failed: custom program error AlreadyClaimed");
      const sig = Buffer.from(tx.signature!).toString("hex");
      if (opts.dropFirst && !dropped) { dropped = true; height += 1000; return sig; } // never lands, blockhash expires
      landed.set(sig, null);
      return sig;
    },
    getSignatureStatuses: async (sigs: string[]) => (count("getSignatureStatuses"), { value: sigs.map((s) => (landed.has(s) ? { err: landed.get(s), confirmationStatus: "confirmed" } : null)) }),
  };
  const tokenomics = {
    programId: PROGRAM,
    methods: {
      claim: (_k: number, _e: unknown, index: number) => ({
        accountsPartial: (a: any) => ({
          instruction: async () => {
            const ix = fakeClaim(a.claimant, 10, shared);
            leafOfIx.set(a.claimant.toBase58(), index);
            return ix;
          },
        }),
      }),
    },
  };
  return { ctx: { connection, signer, tokenomics }, dist: { kind: 2, epoch: "7", leaves } as any, calls };
}

test("pushClaims pays everything with ~1 RPC call per claim", async () => {
  process.env.PRIORITY_FEES = "off";
  const { ctx, dist, calls } = fakeChain(200);
  const r = await pushClaims(ctx as any, dist, mint, TOKEN, 8, () => {});
  assert.deepEqual(r, { paid: 200, failed: 0, unclaimed: 200 });
  const total = Object.values(calls).reduce((a, b) => a + b, 0);
  assert.equal(calls.getLatestBlockhash, 1);
  assert.equal(calls.sendRawTransaction, 200); // depth-10 proofs: one claim per tx
  assert.ok(total <= 215, `${total} RPC calls for 200 claims (was ~1,200)`);
});

test("a self-claimed leaf only costs its own retry, and an expired tx is re-sent", async () => {
  process.env.PRIORITY_FEES = "off";
  const { ctx, dist } = fakeChain(30, { alreadyClaimed: new Set([5]), dropFirst: true });
  const logs: string[] = [];
  const r = await pushClaims(ctx as any, dist, mint, TOKEN, 1, (s) => logs.push(s));
  // leaf 5 is not counted as paid or failed; everything else lands, including the dropped batch
  assert.deepEqual(r, { paid: 29, failed: 0, unclaimed: 30 });
});
