import { test } from "node:test";
import assert from "node:assert/strict";
import { PAYOUT_WALLETS, FULL_RESCAN_MS, scanPaid, type Rpc } from "../src/paid.ts";

const MINT = "ORMmint1111111111111111111111111111111111111";
const FROM = PAYOUT_WALLETS[0];

/** A fake chain: `sigs` newest first; each tx pays `to` `amt` $ORM. Counts every call. */
function chain() {
  const sigs: { signature: string; err: null | object; to: string; amt: number }[] = [];
  const calls: Record<string, number> = {};
  const rpc: Rpc = async (method, params) => {
    calls[method] = (calls[method] ?? 0) + 1;
    if (method === "getSignaturesForAddress") {
      const { limit, before, until } = params[1] as any;
      let list = sigs;
      if (before) list = list.slice(list.findIndex((s) => s.signature === before) + 1);
      if (until) { const k = list.findIndex((s) => s.signature === until); if (k >= 0) list = list.slice(0, k); }
      return list.slice(0, limit).map(({ signature, err }) => ({ signature, err }));
    }
    const s = sigs.find((x) => x.signature === params[0])!;
    return { meta: { preTokenBalances: [], postTokenBalances: [{ mint: MINT, owner: s.to, uiTokenAmount: { uiAmountString: String(s.amt) } }] } };
  };
  const pay = (to: string, amt: number, err: null | object = null) => sigs.unshift({ signature: `sig${sigs.length}`, err, to, amt });
  return { rpc, pay, calls };
}

test("payout scan reads only new transactions after the first full scan", async () => {
  const c = chain();
  for (let i = 0; i < 1500; i++) c.pay(`w${i % 3}`, 10);
  c.pay("w9", 99, { failed: true }); // failed txs never count
  let s = await scanPaid(c.rpc, MINT, undefined, 0);
  assert.deepEqual(s.totals, { w0: 5000, w1: 5000, w2: 5000 });
  assert.equal(c.calls.getTransaction, 1500);
  assert.equal(c.calls.getSignaturesForAddress, 2); // paged past 1,000

  // nothing new: one signature call, no transactions read
  s = await scanPaid(c.rpc, MINT, s, 60_000);
  assert.equal(c.calls.getTransaction, 1500);
  assert.equal(c.calls.getSignaturesForAddress, 3);

  c.pay("w1", 7);
  c.pay("w4", 3);
  s = await scanPaid(c.rpc, MINT, s, 120_000);
  assert.equal(c.calls.getTransaction, 1502);
  assert.deepEqual(s.totals, { w0: 5000, w1: 5007, w2: 5000, w4: 3 });

  // once a day the full rescan rebuilds the same totals from scratch
  const full = await scanPaid(c.rpc, MINT, s, FULL_RESCAN_MS);
  assert.deepEqual(full.totals, s.totals);
  assert.equal(full.fullAt, FULL_RESCAN_MS);
});

test("a failed read throws and the previous state is untouched", async () => {
  const c = chain();
  c.pay("w0", 5);
  const s = await scanPaid(c.rpc, MINT, undefined, 0);
  c.pay("w1", 5);
  const broken: Rpc = async (m, p) => (m === "getTransaction" ? null : c.rpc(m, p));
  await assert.rejects(scanPaid(broken, MINT, s, 1), /couldn't be read/);
  assert.deepEqual(s.totals, { w0: 5 });
  // another mint (or wallet list) forces a full rescan
  const other = await scanPaid(c.rpc, "other", s, 2);
  assert.deepEqual(other.totals, {});
});
