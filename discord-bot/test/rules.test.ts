import { test } from "node:test";
import assert from "node:assert/strict";
import { bulkRecruits, compileClaims, type Claim, DAY_MS, emptyState, leaderboard, recordTicketWallet, suspiciousInviters, verdict, walletsIn, firstAlert, isTicketChannel, type State } from "../src/rules.ts";

const ev = { start: Date.UTC(2026, 11, 7), end: Date.UTC(2026, 11, 18) };
const t0 = ev.start + DAY_MS;
const old = t0 - 400 * DAY_MS;
function join(s: State, member: string, inviter: string | null, o: { at?: number; created?: number; left?: boolean } = {}) {
  s.joins[member] = { member, inviter, joinedAt: o.at ?? t0, accountCreatedAt: o.created ?? old, ...(o.left ? { leftAt: t0 + 1000 } : {}) };
}

test("only real invites count", () => {
  const s = emptyState();
  join(s, "m1", "alice");
  join(s, "m2", "alice", { created: t0 - 2 * DAY_MS }); // 2-day-old account
  join(s, "m3", "alice", { left: true });
  join(s, "m4", "alice"); s.alts.push("m4");
  join(s, "m5", "alice", { at: ev.start - 1000 }); // before the event
  join(s, "alice", "alice");
  join(s, "m6", null);
  assert.equal(verdict(s.joins.m1, s, ev), "valid");
  assert.equal(verdict(s.joins.m2, s, ev), "too-new");
  assert.equal(verdict(s.joins.m3, s, ev), "left");
  assert.equal(verdict(s.joins.m4, s, ev), "alt");
  assert.equal(verdict(s.joins.m5, s, ev), "outside-window");
  assert.equal(verdict(s.joins.alice, s, ev), "self");
  assert.equal(verdict(s.joins.m6, s, ev), "unknown-inviter");
  const lb = leaderboard(s, ev);
  assert.deepEqual(lb, [{ inviter: "alice", valid: 1, notCounted: 4 }]);
});

test("leaderboard: top 10 by valid invites, ties go to whoever got there first", () => {
  const s = emptyState();
  for (let i = 0; i < 12; i++) for (let k = 0; k <= i; k++) join(s, `u${i}-${k}`, `inv${i}`, { at: t0 + k * 1000 });
  join(s, "x1", "late", { at: t0 + 50_000 }); join(s, "x2", "late", { at: t0 + 60_000 });
  join(s, "y1", "early", { at: t0 + 100 }); join(s, "y2", "early", { at: t0 + 200 });
  const lb = leaderboard(s, ev);
  assert.equal(lb.length, 10);
  assert.equal(lb[0].inviter, "inv11");
  assert.equal(lb[0].valid, 12);
  const twos = leaderboard(s, ev, 100).filter((r) => r.valid === 2).map((r) => r.inviter);
  assert.ok(twos.indexOf("early") < twos.indexOf("late"));
});

test("flagged alt inviters can't win", () => {
  const s = emptyState();
  join(s, "a", "cheater"); join(s, "b", "cheater"); s.alts.push("cheater");
  assert.equal(leaderboard(s, ev).length, 0);
});

test("suspicious inviters: many brand-new or departed recruits", () => {
  const s = emptyState();
  for (let i = 0; i < 3; i++) join(s, `n${i}`, "farmer", { created: t0 - DAY_MS });
  for (let i = 0; i < 2; i++) join(s, `ok${i}`, "honest");
  assert.deepEqual(suspiciousInviters(s, ev), [{ inviter: "farmer", tooNew: 3, left: 0 }]);
});

test("finds Solana wallets in ticket text, ignores junk", () => {
  const a = "CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR", b = "KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN";
  assert.deepEqual(walletsIn(`my wallet: ${a} thanks! also ${b}. id 1234567890123456789012345678901234`).sort(), [a, b].sort());
  assert.deepEqual(walletsIn("no wallet here, just hello"), []);
});

test("ticket abuse flags: shared wallet, multiple wallets, new account", () => {
  const s = emptyState();
  const w1 = "CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR", w2 = "CmFDQKBa4wi3ac3tScmFyDn88QecZdNJer2uvJwABwVL";
  assert.deepEqual(recordTicketWallet(s, "u1", w1, "l1", t0, old), []);
  const f2 = recordTicketWallet(s, "u2", w1, "l2", t0, old);
  assert.deepEqual(f2.map((f) => f.kind), ["wallet-shared"]);
  const f3 = recordTicketWallet(s, "u1", w2, "l3", t0, old);
  assert.deepEqual(f3.map((f) => f.kind), ["multi-wallet"]);
  const f4 = recordTicketWallet(s, "u9", "KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN", "l4", t0, t0 - 3 * DAY_MS);
  assert.deepEqual(f4, [{ kind: "new-account", user: "u9", ageDays: 3 }]);
});

test("alert de-duplication and ticket channel detection", () => {
  const s = emptyState();
  assert.equal(firstAlert(s, "k", t0), true);
  assert.equal(firstAlert(s, "k", t0 + 1000), false);
  assert.equal(firstAlert(s, "k", t0 + 2 * DAY_MS), true);
  assert.ok(isTicketChannel("ticket-0042") && isTicketChannel("airdrop-claims") && !isTicketChannel("general"));
});

test("staff are excluded from the rankings", () => {
  const s = emptyState();
  join(s, "a", "staffer"); join(s, "b", "staffer"); join(s, "c", "player");
  assert.deepEqual(leaderboard(s, ev, 10, new Set(["staffer"])).map((r) => r.inviter), ["player"]);
});

test("compile claims: one row per eligible claim, problems go to review, no double pay", () => {
  const s = emptyState();
  const W = ["CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR", "CmFDQKBa4wi3ac3tScmFyDn88QecZdNJer2uvJwABwVL", "KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN", "EVRLH3GUtxPfJttfgHJBMem8c4B4D9zPwDxPzEDdMwZ"];
  const claim = (user: string, wallet: string, o: Partial<Claim> = {}): Claim => ({ user, wallet, thread: "t", link: "l", at: t0, accountCreatedAt: old, status: "pending", ...o });
  s.claims.u1 = claim("u1", W[0]);
  s.claims.u2 = claim("u2", W[1], { accountCreatedAt: t0 - DAY_MS }); // brand-new account
  s.claims.u3 = claim("u3", W[2]); s.wallets[W[2]] = { users: ["u3", "u9"], firstSeen: t0, links: [] }; // shared wallet
  s.claims.u4 = claim("u4", W[3]);
  const opts = { blocked: new Set([W[3]]), linked: new Map(), staff: new Set<string>(), paid: new Map<string, number>() };
  let r = compileClaims(s, 1000, opts);
  assert.deepEqual(r.pay.map((c) => c.user), ["u1"]);
  assert.equal(r.csv, `${W[0]}, 1000\n`);
  assert.equal(r.total, 1000);
  assert.deepEqual(r.review.map((x) => [x.claim.user, x.problems.join("+")]), [["u2", "new-account"], ["u3", "wallet-shared"], ["u4", "blocked"]]);
  s.claims.u1.status = "compiled";
  r = compileClaims(s, 1000, opts);
  assert.equal(r.pay.length, 0, "already-compiled claims are not paid twice");
  assert.equal(compileClaims(s, 1000, { ...opts, includeCompiled: true }).pay.length, 1);
  // paid on-chain → never listed again, even on a re-export
  const r2 = compileClaims(s, 1000, { ...opts, includeCompiled: true, paid: new Map([[W[0], 1000]]) });
  assert.equal(r2.pay.length, 0);
  assert.deepEqual(r2.nowPaid.map((c) => c.user), ["u1"]);
});

test("live membership: people not in the server never count, as recruits or as inviters", () => {
  const s = emptyState();
  join(s, "m1", "alice"); join(s, "m2", "alice"); join(s, "m3", "ghost");
  const members = new Set(["alice", "m1", "m3"]); // m2 left without the bot noticing; ghost isn't in the server
  assert.equal(verdict(s.joins.m2, s, ev, { members }), "left");
  assert.deepEqual(leaderboard(s, ev, 10, new Set(), { members }), [{ inviter: "alice", valid: 1, notCounted: 1 }]);
});

test("bulk-made accounts (created within days of each other) don't count", () => {
  const s = emptyState();
  for (let i = 0; i < 4; i++) join(s, `b${i}`, "farmer", { created: old + i * 3600_000 }); // 4 accounts made the same day
  join(s, "f1", "honest", { created: old }); join(s, "f2", "honest", { created: old - 200 * DAY_MS }); join(s, "f3", "honest", { created: old - 500 * DAY_MS });
  const { bulk, byInviter } = bulkRecruits(s, ev);
  assert.deepEqual([...byInviter.keys()], ["farmer"]);
  assert.equal(verdict(s.joins.b0, s, ev, { bulk }), "bulk-accounts");
  assert.deepEqual(leaderboard(s, ev, 10, new Set(), { bulk }).map((r) => [r.inviter, r.valid]), [["honest", 3]]);
});

test("claims from bulk-made accounts or people who left go to review, never the payout list", () => {
  const s = emptyState();
  const W = ["CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR", "CmFDQKBa4wi3ac3tScmFyDn88QecZdNJer2uvJwABwVL", "KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN"];
  const claim = (user: string, wallet: string): Claim => ({ user, wallet, thread: "t", link: "l", at: t0, accountCreatedAt: old, status: "pending" });
  s.claims.a = claim("a", W[0]); s.claims.b = claim("b", W[1]); s.claims.c = claim("c", W[2]);
  const r = compileClaims(s, 1000, { blocked: new Set(), linked: new Map(), staff: new Set(), paid: new Map(), members: new Set(["a", "b"]), bulk: new Set(["b"]) });
  assert.deepEqual(r.pay.map((c) => c.user), ["a"]);
  assert.deepEqual(r.review.map((x) => [x.claim.user, x.problems.join("+")]), [["b", "bulk-account"], ["c", "not-in-server"]]);
});
