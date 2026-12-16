// Who has already received $ORM from the team's payout wallets — read straight from the chain, so nothing
// (deleted tickets, manual sends, a page that mislabelled a send as failed) can make the bot list them again.
//
// Incremental: the totals and each payout wallet's newest scanned signature are kept in a state file, so a
// refresh only asks for signatures newer than that (`until`) and reads just those transactions — usually
// one cheap call per wallet instead of thousands of getTransaction calls every few minutes. Once a day (and
// whenever the state is missing, for another mint or another wallet list) the whole history is rescanned
// from scratch and replaces the totals, so a bad incremental step can never stick.
// Fail safe as before: if any transaction can't be read, the refresh throws and the state isn't advanced.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
export const PAYOUT_WALLETS = (process.env.PAYOUT_WALLETS || "CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR").split(",").map((s) => s.trim()).filter(Boolean);
export const FULL_RESCAN_MS = Number(process.env.PAID_FULL_RESCAN_HOURS ?? "24") * 3_600_000;

export type Rpc = (method: string, params: unknown[]) => Promise<any>;

async function rpcFetch(method: string, params: unknown[]): Promise<any> {
  for (let k = 0; k < 6; k++) {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const t = r ? await r.text().catch(() => "") : "";
    if (r && r.status !== 429 && r.status < 500 && t) { const j = JSON.parse(t); if (!j.error) return j.result; }
    await new Promise((res) => setTimeout(res, 600 * (k + 1)));
  }
  throw new Error(`RPC ${method} failed`);
}

export interface PaidState {
  mint: string;
  wallets: string[];
  /** payout wallet → newest signature already counted */
  newest: Record<string, string>;
  totals: Record<string, number>;
  fullAt: number;
}

/** Signatures of `from` newer than `until` (all of them when `until` is undefined), oldest last. Failed txs dropped. */
async function signaturesSince(rpc: Rpc, from: string, until?: string): Promise<{ sigs: string[]; newest?: string }> {
  const sigs: string[] = [];
  let newest: string | undefined;
  let before: string | undefined;
  for (;;) {
    const p: any[] = await rpc("getSignaturesForAddress", [from, { limit: 1000, ...(before ? { before } : {}), ...(until ? { until } : {}) }]);
    if (!newest && p.length) newest = p[0].signature;
    sigs.push(...p.filter((x) => !x.err).map((x) => x.signature));
    if (p.length < 1000) break;
    before = p[p.length - 1].signature;
  }
  return { sigs, newest };
}

/** Adds the $ORM each recipient got in these transactions to `out`. Throws if any can't be read. */
async function addPayouts(rpc: Rpc, mint: string, sigs: string[], out: Record<string, number>) {
  for (let i = 0; i < sigs.length; i += 4) {
    const txs = await Promise.all(sigs.slice(i, i + 4).map((s) => rpc("getTransaction", [s, { maxSupportedTransactionVersion: 1, encoding: "jsonParsed" }])));
    for (const tx of txs) {
      if (!tx?.meta) throw new Error("a payout transaction couldn't be read");
      const pre = new Map<string, number>((tx.meta.preTokenBalances ?? []).filter((b: any) => b.mint === mint).map((b: any) => [b.owner, Number(b.uiTokenAmount.uiAmountString)]));
      for (const b of (tx.meta.postTokenBalances ?? []).filter((b: any) => b.mint === mint && !PAYOUT_WALLETS.includes(b.owner))) {
        const d = Number(b.uiTokenAmount.uiAmountString) - (pre.get(b.owner) ?? 0);
        if (d > 0) out[b.owner] = (out[b.owner] ?? 0) + d;
      }
    }
  }
}

/** One refresh: incremental from `prev`, or a full rescan when due. Returns the new state (prev is untouched). */
export async function scanPaid(rpc: Rpc, mint: string, prev: PaidState | undefined, now = Date.now()): Promise<PaidState> {
  const sameSetup = prev && prev.mint === mint && prev.wallets.join(",") === PAYOUT_WALLETS.join(",");
  const full = !sameSetup || now - prev!.fullAt >= FULL_RESCAN_MS;
  const next: PaidState = full
    ? { mint, wallets: [...PAYOUT_WALLETS], newest: {}, totals: {}, fullAt: now }
    : { ...prev!, newest: { ...prev!.newest }, totals: { ...prev!.totals } };
  for (const from of PAYOUT_WALLETS) {
    const { sigs, newest } = await signaturesSince(rpc, from, full ? undefined : next.newest[from]);
    await addPayouts(rpc, mint, sigs, next.totals);
    if (newest) next.newest[from] = newest;
  }
  return next;
}

function readState(file: string): PaidState | undefined {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as PaidState) : undefined;
  } catch {
    return undefined; // unreadable state: the next scan is a full one
  }
}

/** wallet → total $ORM received from any payout wallet. Throws if anything can't be read (fail safe). With
 * `stateFile`, refreshes incrementally and saves the state atomically; without it, scans everything. */
export async function paidOnChain(mint: string, stateFile?: string, rpc: Rpc = rpcFetch): Promise<Map<string, number>> {
  const next = await scanPaid(rpc, mint, stateFile ? readState(stateFile) : undefined);
  if (stateFile) {
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(next));
    renameSync(`${stateFile}.tmp`, stateFile);
  }
  return new Map(Object.entries(next.totals));
}
