import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
// the site's imports have no file extension (Next.js resolves them): do the same here
registerHooks({ resolve: (s, c, next) => { try { return next(s, c); } catch (e) { if (s.startsWith(".")) return next(`${s}.ts`, c); throw e; } } });
const { refuse, BURST, PER_DAY, PER_SECOND } = await import("../lib/server/rpcPolicy.ts");
const { ORM_MINT } = await import("../lib/airdropDay.ts");

const SITE = "https://airdrop.ormythia.fun";
const call = (method, params = []) => ({ jsonrpc: "2.0", id: 1, method, params });
let n = 0;
const page = (over = {}) => ({ origin: SITE, ip: `10.0.0.${n++}`, ...over });

test("every call the pages make goes through", () => {
  for (const m of ["getTokenAccountBalance", "getSignaturesForAddress", "getTransaction", "getRecentPrioritizationFees", "getLatestBlockhash", "getBlockHeight", "simulateTransaction", "sendTransaction", "getSignatureStatuses"])
    assert.equal(refuse(call(m), page()), null, m);
  assert.equal(refuse(call("getTokenAccountsByOwner", ["x", { mint: ORM_MINT }]), page()), null);
});

test("other sites, look-alikes and callers without an origin are refused", () => {
  for (const origin of ["", "https://evil.com", "https://airdrop.ormythia.fun.evil.com", "http://airdrop.ormythia.fun"])
    assert.equal(refuse(call("getTransaction"), page({ origin }))?.status, 403, origin);
});

test("the trusted server gets payout history only", () => {
  const bot = { origin: "", ip: "203.0.113.7", trustedIps: "198.51.100.1, 203.0.113.7" };
  for (let i = 0; i < BURST * 3; i++) assert.equal(refuse(call("getTransaction"), bot, 0), null);
  assert.equal(refuse(call("getSignaturesForAddress"), bot), null);
  assert.equal(refuse(call("sendTransaction"), bot)?.status, 403);
  assert.equal(refuse(call("getTransaction"), { ...bot, ip: "203.0.113.8" })?.status, 403);
  assert.equal(refuse(call("getTransaction"), { ...bot, ip: "", trustedIps: "" })?.status, 403);
});

test("unused methods, other tokens, batches and junk are refused", () => {
  assert.equal(refuse(call("getProgramAccounts"), page())?.status, 403);
  assert.equal(refuse(call("getTokenAccountsByOwner", ["x", { mint: "other" }]), page())?.status, 403);
  for (const b of [[call("getTransaction")], null, "x"]) assert.equal(refuse(b, page())?.status, 400);
});

test("per-IP burst, refill and daily cap; other visitors are unaffected", () => {
  const who = page(), t0 = 1_000 * 86_400_000;
  for (let i = 0; i < BURST; i++) assert.equal(refuse(call("getTransaction"), who, t0), null);
  assert.equal(refuse(call("getTransaction"), who, t0)?.status, 429);
  assert.equal(refuse(call("getTransaction"), page(), t0), null);
  for (let i = 0; i < PER_SECOND; i++) assert.equal(refuse(call("getTransaction"), who, t0 + 1000), null);
  assert.equal(refuse(call("getTransaction"), who, t0 + 1000)?.status, 429);
  let ok = BURST + PER_SECOND;
  for (let i = 2; i < 4000; i++) for (let k = 0; k < PER_SECOND; k++) if (!refuse(call("getTransaction"), who, t0 + i * 1000)) ok++;
  assert.equal(ok, PER_DAY);
  assert.equal(refuse(call("getTransaction"), who, t0 + 86_400_000), null);
});
