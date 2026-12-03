// Independent verification of a published reward root against its public data file.
// Pure (no network) so it is unit-tested; the watchdog feeds it on-chain + downloaded data.
import { base58Decode } from "./base58.ts";
import { buildTree, leafHash, type DistributionFile } from "./merkle.ts";

export interface OnChainDistribution {
  kind: number;
  epoch: bigint;
  root: string; // hex
  numLeaves: number;
  totalSol: bigint;
  totalTokens: bigint;
}

export interface VerifyOptions {
  maxLeafShareBps: number; // alert if one claimant gets more than this share of the epoch
  /** Wallets allowed a fixed amount instead (the bots' hourly gas top-ups): over the limit → alert. */
  capped?: Map<string, bigint>;
}

/** Returns a list of problems; empty means the root is exactly what the data file says. */
export function verifyDistribution(chain: OnChainDistribution, file: DistributionFile, opts: VerifyOptions): string[] {
  const issues: string[] = [];
  if (file.kind !== chain.kind || BigInt(file.epoch) !== chain.epoch) issues.push(`file is for kind ${file.kind} epoch ${file.epoch}`);
  if (file.leaves.length !== chain.numLeaves) issues.push(`file has ${file.leaves.length} leaves, chain says ${chain.numLeaves}`);
  let sol = 0n;
  let tok = 0n;
  const seen = new Set<string>();
  const hashes: Buffer[] = [];
  try {
    file.leaves.forEach((l, i) => {
      if (l.index !== i) issues.push(`leaf ${i} has index ${l.index}`);
      if (seen.has(l.claimant)) issues.push(`duplicate claimant ${l.claimant}`);
      seen.add(l.claimant);
      sol += BigInt(l.sol);
      tok += BigInt(l.tokens);
      // Recompute from the raw payout — never trust the file's own hashes.
      hashes.push(leafHash(chain.kind, chain.epoch, i, base58Decode(l.claimant), BigInt(l.sol), BigInt(l.tokens)));
    });
  } catch (e) {
    issues.push(`malformed leaf: ${(e as Error).message}`);
    return issues;
  }
  if (hashes.length === 0) return [...issues, "no leaves"];
  const root = buildTree(hashes).root.toString("hex");
  if (root !== chain.root) issues.push(`ROOT MISMATCH: data file hashes to ${root.slice(0, 16)}…, chain has ${chain.root.slice(0, 16)}…`);
  if (sol !== chain.totalSol) issues.push(`SOL total ${sol} ≠ on-chain ${chain.totalSol}`);
  if (tok !== chain.totalTokens) issues.push(`token total ${tok} ≠ on-chain ${chain.totalTokens}`);
  // Adaptive: with few recipients a big share is normal. Equal holdings with one wallet at the
  // max 3× (age × activity) multiplier gives it 3/(n+2) of the epoch — flag only above
  // max(configured, 3/(n+2)).
  const n = Math.max(file.leaves.length, 1);
  const shareBps = Math.max(opts.maxLeafShareBps, Math.ceil(30_000 / (n + 2)));
  const cap = (total: bigint) => (total * BigInt(shareBps)) / 10_000n;
  for (const l of file.leaves) {
    const limit = opts.capped?.get(l.claimant);
    if (limit !== undefined) {
      if (BigInt(l.sol) > limit || BigInt(l.tokens) > 0n) issues.push(`bot ${l.claimant} gets ${Number(BigInt(l.sol)) / 1e9} SOL (gas top-up cap ${Number(limit) / 1e9})`);
      continue;
    }
    if (chain.totalSol > 0n && BigInt(l.sol) > cap(chain.totalSol)) issues.push(`${l.claimant} gets ${Number((BigInt(l.sol) * 10_000n) / chain.totalSol) / 100}% of the SOL`);
    if (chain.totalTokens > 0n && BigInt(l.tokens) > cap(chain.totalTokens)) issues.push(`${l.claimant} gets ${Number((BigInt(l.tokens) * 10_000n) / chain.totalTokens) / 100}% of the tokens`);
  }
  return issues;
}

export function gatewayUrl(uri: string): string {
  if (uri.startsWith("ipfs://")) return `${process.env.IPFS_GATEWAY ?? "https://ipfs.io/ipfs/"}${uri.slice(7)}`;
  if (uri.startsWith("ar://")) return `https://arweave.net/${uri.slice(5)}`;
  return uri;
}
