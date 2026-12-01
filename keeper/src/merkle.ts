// Merkle tree that matches programs/buyback_splitter/src/math.rs byte-for-byte.
//   leaf = sha256(0x00 ‖ kind:u8 ‖ epoch:u64le ‖ index:u32le ‖ claimant:32 ‖ sol:u64le ‖ tokens:u64le)
//   node = sha256(0x01 ‖ min(a,b) ‖ max(a,b))           (sorted pairs → proofs need no direction bits)
//   odd node at the end of a layer is promoted unchanged.
import { createHash } from "node:crypto";
import { base58Decode } from "./base58.ts";

export interface Payout {
  claimant: string; // base58 wallet
  sol: bigint; // lamports
  tokens: bigint; // raw token units
}

export interface Leaf extends Payout {
  index: number;
  hash: string; // hex
  proof: string[]; // hex
}

export interface DistributionFile {
  kind: number; // 0 weekly, 1 daily
  epoch: string;
  root: string; // hex
  numLeaves: number;
  totalSol: string;
  totalTokens: string;
  generatedAt: string;
  params: unknown; // scoring inputs, for auditability
  leaves: Array<Omit<Leaf, "sol" | "tokens"> & { sol: string; tokens: string }>;
}

const u64le = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};
const u32le = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
};

export function leafHash(
  kind: number,
  epoch: bigint,
  index: number,
  claimant: Uint8Array,
  sol: bigint,
  tokens: bigint,
): Buffer {
  if (claimant.length !== 32) throw new Error("claimant must be 32 bytes");
  return createHash("sha256")
    .update(Buffer.from([0x00, kind]))
    .update(u64le(epoch))
    .update(u32le(index))
    .update(claimant)
    .update(u64le(sol))
    .update(u64le(tokens))
    .digest();
}

export function nodeHash(a: Buffer, b: Buffer): Buffer {
  const [lo, hi] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a];
  return createHash("sha256").update(Buffer.from([0x01])).update(lo).update(hi).digest();
}

export function buildTree(leaves: Buffer[]): { root: Buffer; proofs: Buffer[][] } {
  if (leaves.length === 0) throw new Error("empty tree");
  const layers: Buffer[][] = [leaves];
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next: Buffer[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(i + 1 < prev.length ? nodeHash(prev[i], prev[i + 1]) : prev[i]);
    }
    layers.push(next);
  }
  const proofs = leaves.map((_, leafIdx) => {
    const proof: Buffer[] = [];
    let i = leafIdx;
    for (const layer of layers.slice(0, -1)) {
      const sib = i ^ 1;
      if (sib < layer.length) proof.push(layer[sib]);
      i >>= 1;
    }
    return proof;
  });
  return { root: layers[layers.length - 1][0], proofs };
}

export function verifyProof(proof: Buffer[], root: Buffer, leaf: Buffer): boolean {
  return proof.reduce((acc, p) => nodeHash(acc, p), leaf).equals(root);
}

/** Builds the full distribution file the publisher uploads (IPFS/Arweave) and publishes. */
export function buildDistribution(
  kind: number,
  epoch: bigint,
  payouts: Payout[],
  params: unknown,
): DistributionFile {
  const hashes = payouts.map((p, i) =>
    leafHash(kind, epoch, i, base58Decode(p.claimant), p.sol, p.tokens),
  );
  const { root, proofs } = buildTree(hashes);
  return {
    kind,
    epoch: epoch.toString(),
    root: root.toString("hex"),
    numLeaves: payouts.length,
    totalSol: payouts.reduce((s, p) => s + p.sol, 0n).toString(),
    totalTokens: payouts.reduce((s, p) => s + p.tokens, 0n).toString(),
    generatedAt: new Date().toISOString(),
    params,
    leaves: payouts.map((p, i) => ({
      index: i,
      claimant: p.claimant,
      sol: p.sol.toString(),
      tokens: p.tokens.toString(),
      hash: hashes[i].toString("hex"),
      proof: proofs[i].map((x) => x.toString("hex")),
    })),
  };
}
