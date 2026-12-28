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

async function history(rpc: HistoryReader, address: any): Promise<string[]> {
  const out: string[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await rpc.getSignaturesForAddress(address, { limit: 1000, ...(before ? { before } : {}) });
    for (const x of page) if (!x.err) out.push(x.signature);
    if (page.length < 1000) return out;
    before = page[page.length - 1].signature;
  }
}

/** Runs `job` over `list`, four at a time (the site's relay limits how fast one visitor may ask). */
async function fourAtATime<T>(list: T[], job: (x: T) => Promise<void>) {
  for (let i = 0; i < list.length; i += 4) await Promise.all(list.slice(i, i + 4).map(job));
}

/** wallet → total $ORM it received from any of `senders`, for the `wallets` asked about. A payment is in the sender's
 *  history AND in the receiving token account's, so only transactions found in both are read: a short list takes seconds,
 *  however long the payout history is. `accountsOf` gives a wallet's $ORM token accounts, the default one always included
 *  (even when it is closed today: its history stays). */
export async function alreadyPaidFrom(rpc: HistoryReader, senders: string[], wallets: string[], accountsOf: (wallet: string) => Promise<any[]>, toKey: (address: string) => any, cache = seen): Promise<Map<string, number>> {
  const sent = new Set<string>();
  for (const from of senders) for (const s of await history(rpc, toKey(from))) sent.add(s);
  const shared = new Map<string, Set<string>>(); // a Set: two senders or two accounts in one transaction count once
  await fourAtATime([...new Set(wallets)].filter((w) => !senders.includes(w)), async (w) => {
    const both = new Set<string>();
    for (const account of await accountsOf(w)) for (const s of await history(rpc, account)) if (sent.has(s)) both.add(s);
    shared.set(w, both);
  });
  const missing = [...new Set([...shared.values()].flatMap((x) => [...x]))].filter((s) => !cache.has(s));
  await fourAtATime(missing, async (s) => {
    const tx = await rpc.getParsedTransaction(s, { maxSupportedTransactionVersion: 1 }).catch(() => null);
    if (!tx?.meta) throw new Error("some past transactions couldn't be read — the duplicate check is incomplete");
    cache.set(s, received(tx));
  });
  const out = new Map<string, number>();
  for (const [w, both] of shared) for (const s of both) for (const [owner, d] of cache.get(s)!) if (owner === w) out.set(w, (out.get(w) ?? 0) + d);
  return out;
}
