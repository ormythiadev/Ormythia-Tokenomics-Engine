import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
registerHooks({ resolve: (s, c, next) => { try { return next(s, c); } catch (e) { if (s.startsWith(".")) return next(`${s}.ts`, c); throw e; } } });
const { alreadyPaidFrom } = await import("../lib/paidScan.ts");
const { ORM_MINT } = await import("../lib/airdropDay.ts");

const bal = (owner, n, mint = ORM_MINT) => ({ owner, mint, uiTokenAmount: { uiAmountString: String(n) } });
/** `history`: sender → signatures, newest first. Transaction s<n> pays wallet w<n> 1000 $ORM from TEAM. */
function chain(history, opts = {}) {
  const calls = { pages: 0, txs: 0 };
  return { calls, history,
    getSignaturesForAddress: async (a, { limit, before }) => {
      calls.pages++;
      const l = history[a] ?? [], at = before ? l.findIndex((x) => x.signature === before) + 1 : 0;
      return l.slice(at, at + limit);
    },
    getParsedTransaction: async (s) => {
      calls.txs++;
      if (s === opts.unreadable) throw new Error("429");
      const n = s.slice(1);
      return { meta: { preTokenBalances: [bal("TEAM", 5000), bal("w" + n, 1)], postTokenBalances: [bal("TEAM", 4000), bal("w" + n, 1001), bal("x" + n, 7, "other mint")] } };
    } };
}
const sigs = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ signature: `s${from + n - 1 - i}`, err: null }));
const run = (c, senders = ["TEAM"], cache = new Map()) => alreadyPaidFrom(c, senders, (a) => a, cache);

test("payments older than 2,000 transactions are still found", async () => {
  const paid = await run(chain({ TEAM: sigs(3500) }));
  assert.equal(paid.size, 3500);
  assert.equal(paid.get("w0"), 1000); // the very first one
  assert.ok(!paid.has("TEAM") && !paid.has("x0"));
});

test("a history of exactly full pages ends", async () => {
  const c = chain({ TEAM: sigs(2000) });
  assert.equal((await run(c)).size, 2000);
  assert.equal(c.calls.pages, 3);
});

test("failed transactions paid nobody", async () => {
  const paid = await run(chain({ TEAM: [{ signature: "s1", err: {} }, { signature: "s0", err: null }] }));
  assert.deepEqual([...paid], [["w0", 1000]]);
});

test("anything unreadable stops the check, and a retry reads it", async () => {
  const cache = new Map(), h = { TEAM: sigs(10) };
  await assert.rejects(run(chain(h, { unreadable: "s0" }), ["TEAM"], cache), /incomplete/);
  assert.equal((await run(chain(h), ["TEAM"], cache)).size, 10);
});

test("the second check reads only what is new, and sees it", async () => {
  const cache = new Map(), c = chain({ TEAM: sigs(100) });
  await run(c, ["TEAM"], cache);
  c.history.TEAM = [{ signature: "s100", err: null }, ...c.history.TEAM];
  assert.equal((await run(c, ["TEAM"], cache)).get("w100"), 1000);
  assert.equal(c.calls.txs, 101);
});

test("a transaction in two senders' histories counts once", async () => {
  const paid = await run(chain({ TEAM: sigs(1), ME: sigs(1) }), ["TEAM", "ME"]);
  assert.equal(paid.get("w0"), 1000);
});
