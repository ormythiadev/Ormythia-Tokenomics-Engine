// Who already received $ORM from the team: read from the payout wallets' whole on-chain history, so an old payment
// is never missed. Fail safe: throws when any part can't be read, and the batch page then refuses to send.
import { ORM_MINT } from "./airdropDay";

/** The two calls it needs of a web3.js Connection. */
export interface HistoryReader {
  getSignaturesForAddress(address: any, opts: { limit: number; before?: string }): Promise<{ signature: string; err: unknown }[]>;
  getParsedTransaction(signature: string, opts: { maxSupportedTransactionVersion: number }): Promise<any>;
}

/** What each transaction paid (owner, $ORM). A past transaction never changes, so the check right before sending
 *  only reads the ones that are new since Review. */
const seen = new Map<string, [string, number][]>();

function received(tx: any): [string, number][] {
  const orm = (l: any[] | null | undefined) => (l ?? []).filter((b) => b.mint === ORM_MINT);
  const pre = new Map<string, number>(orm(tx.meta.preTokenBalances).map((b) => [b.owner, Number(b.uiTokenAmount.uiAmountString)]));
  return orm(tx.meta.postTokenBalances)
    .map((b): [string, number] => [b.owner, Number(b.uiTokenAmount.uiAmountString) - (pre.get(b.owner) ?? 0)])
    .filter(([, d]) => d > 0);
}

/** wallet → total $ORM received from any of `senders` (their own wallets are left out). `toKey` makes the RPC's address type. */
export async function alreadyPaidFrom(rpc: HistoryReader, senders: string[], toKey: (address: string) => any, cache = seen): Promise<Map<string, number>> {
  const all = new Set<string>(); // a transfer between two senders is in both histories: count it once
  for (const from of senders) {
    let before: string | undefined;
    for (;;) {
      const page = await rpc.getSignaturesForAddress(toKey(from), { limit: 1000, ...(before ? { before } : {}) });
      for (const x of page) if (!x.err) all.add(x.signature);
      if (page.length < 1000) break;
      before = page[page.length - 1].signature;
    }
  }
  const missing = [...all].filter((s) => !cache.has(s));
  for (let i = 0; i < missing.length; i += 4) {
    const part = missing.slice(i, i + 4);
    const txs = await Promise.all(part.map((s) => rpc.getParsedTransaction(s, { maxSupportedTransactionVersion: 1 }).catch(() => null)));
    txs.forEach((tx, k) => {
      if (!tx?.meta) throw new Error("some past transactions couldn't be read — the duplicate check is incomplete");
      cache.set(part[k], received(tx));
    });
  }
  const out = new Map<string, number>();
  for (const s of all) for (const [owner, d] of cache.get(s)!) if (!senders.includes(owner)) out.set(owner, (out.get(owner) ?? 0) + d);
  return out;
}
