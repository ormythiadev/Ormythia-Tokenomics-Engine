import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
registerHooks({ resolve: (s, c, next) => { try { return next(s, c); } catch (e) { if (s.startsWith(".")) return next(`${s}.ts`, c); throw e; } } });
const { alreadyPaidFrom } = await import("../lib/paidScan.ts");
const { ORM_MINT } = await import("../lib/airdropDay.ts");

const bal = (owner, n, mint = ORM_MINT) => ({ owner, mint, uiTokenAmount: { uiAmountString: String(n) } });
/** `n` past payments: s<k> pays wallet w<k> 1000 $ORM from TEAM. A wallet's token account is "acc-<wallet>" and also has other traffic. */
function chain(n, opts = {}) {
  const c = { pages: 0, read: [] };
  const list = (a) => {
    if (a === "TEAM") return Array.from({ length: c.n }, (_, i) => ({ signature: `s${c.n - 1 - i}`, err: opts.failed === `s${c.n - 1 - i}` ? {} : null }));
    if (a === "ME") return opts.me ?? [];
    const k = Number(a.slice(5)); // acc-w<k>
    const own = Array.from({ length: opts.trades ?? 3 }, (_, i) => ({ signature: `trade${k}-${i}`, err: null }));
    return k < c.n ? [...own, { signature: `s${k}`, err: null }] : own; // the payment is the oldest thing the account did
  };
  return Object.assign(c, { n,
    getSignaturesForAddress: async (a, { limit, before }) => {
      c.pages++;
      if (a === opts.unreadableAccount) throw new Error("429");
      const l = list(a), at = before ? l.findIndex((x) => x.signature === before) + 1 : 0;
      return l.slice(at, at + limit);
    },
    getParsedTransaction: async (s) => {
      c.read.push(s);
      if (s === opts.unreadable) throw new Error("429");
      const k = s.slice(1);
      return { meta: { preTokenBalances: [bal("TEAM", 5000), bal("w" + k, 1)], postTokenBalances: [bal("TEAM", 4000), bal("w" + k, 1001), bal("x" + k, 7, "other mint")] } };
    } });
}
const run = (c, wallets, { senders = ["TEAM"], cache = new Map(), accounts = async (w) => [`acc-${w}`] } = {}) => alreadyPaidFrom(c, senders, wallets, accounts, (a) => a, cache);

test("five wallets: only their own payments are read, however long the history is", async () => {
  const c = chain(3500);
  const paid = await run(c, ["w0", "w1200", "w9001", "w9002", "w9003"]); // w0 is the very first payment ever
  assert.deepEqual([...paid].sort(), [["w0", 1000], ["w1200", 1000]]);
  assert.deepEqual(c.read.sort(), ["s0", "s1200"]);
  assert.equal(c.pages, 4 + 5);
});

test("a payment behind thousands of the wallet's own trades is still found", async () => {
  assert.equal((await run(chain(5, { trades: 2500 }), ["w3"])).get("w3"), 1000);
});

test("histories of exactly full pages end", async () => {
  const c = chain(2000);
  assert.equal((await run(c, ["w7"])).size, 1);
  assert.equal(c.pages, 3 + 1);
});

test("failed transactions paid nobody", async () => {
  assert.equal((await run(chain(3, { failed: "s1" }), ["w1"])).size, 0);
});

test("anything unreadable stops the check: a transaction, a history or a wallet's accounts; a retry works", async () => {
  const cache = new Map();
  await assert.rejects(run(chain(10, { unreadable: "s4" }), ["w4", "w5"], { cache }), /incomplete/);
  await assert.rejects(run(chain(10, { unreadableAccount: "acc-w4" }), ["w4"], { cache }));
  await assert.rejects(run(chain(10, { unreadableAccount: "TEAM" }), ["w4"], { cache }));
  await assert.rejects(run(chain(10), ["w4"], { cache, accounts: async () => { throw new Error("503"); } }));
  assert.equal((await run(chain(10), ["w4", "w5"], { cache })).size, 2);
});

test("the check before sending sees a payment made since Review", async () => {
  const cache = new Map(), c = chain(5);
  assert.equal((await run(c, ["w4", "w5"], { cache })).size, 1);
  c.n = 6;
  assert.equal((await run(c, ["w4", "w5"], { cache })).get("w5"), 1000);
  assert.deepEqual(c.read, ["s4", "s5"]);
});

test("a transaction in two senders' histories or two accounts counts once, senders are left out", async () => {
  const c = chain(1, { me: [{ signature: "s0", err: null }] });
  const paid = await run(c, ["w0", "w0", "ME"], { senders: ["TEAM", "ME"], accounts: async (w) => [`acc-${w}`, `acc-${w}`] });
  assert.deepEqual([...paid], [["w0", 1000]]);
});
