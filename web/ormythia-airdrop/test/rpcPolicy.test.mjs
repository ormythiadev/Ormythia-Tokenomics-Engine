import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
registerHooks({ resolve: (s, c, next) => { try { return next(s, c); } catch (e) { if (s.startsWith(".")) return next(`${s}.ts`, c); throw e; } } });
const { refuse } = await import("../lib/server/rpcPolicy.ts");
const { ORM_MINT, parseCheckInMessage, checkInMessage, legacyCheckInMessage, rawFromDecimal } = await import("../lib/airdropDay.ts");

const SITE = "https://airdrop.ormythia.fun";
const call = (method, params = []) => ({ jsonrpc: "2.0", id: 1, method, params });
const page = (over = {}) => ({ origin: SITE, ip: "10.0.0.1", sessionOk: true, botSecretOk: false, ...over });

test("a session cookie lets the page call its methods", () => {
  for (const m of ["getTokenAccountBalance", "getSignaturesForAddress", "getTransaction", "getLatestBlockhash", "sendTransaction"])
    assert.equal(refuse(call(m), page()), null, m);
  assert.equal(refuse(call("getTokenAccountsByOwner", ["x", { mint: ORM_MINT }]), page()), null);
});

test("origin alone is not enough", () => {
  assert.equal(refuse(call("getTransaction"), page({ sessionOk: false }))?.status, 403);
  assert.equal(refuse(call("getTransaction"), page({ origin: "https://evil.com" }))?.status, 403);
});

test("the trusted server needs its secret and gets payout history only", () => {
  const bot = { origin: "", ip: "203.0.113.7", trustedIps: "203.0.113.7", sessionOk: false, botSecretOk: true };
  assert.equal(refuse(call("getTransaction"), bot), null);
  assert.equal(refuse(call("sendTransaction"), bot)?.status, 403);
  assert.equal(refuse(call("getTransaction"), { ...bot, botSecretOk: false })?.status, 403);
  assert.equal(refuse(call("getTransaction"), { ...bot, ip: "203.0.113.8" })?.status, 403);
});

test("unused methods, other tokens, batches and junk are refused", () => {
  assert.equal(refuse(call("getProgramAccounts"), page())?.status, 403);
  assert.equal(refuse(call("getTokenAccountsByOwner", ["x", { mint: "other" }]), page())?.status, 403);
  for (const b of [[call("getTransaction")], null, "x"]) assert.equal(refuse(b, page())?.status, 400);
});

test("check-in messages bind domain, chain and nonce; legacy text expires", () => {
  const wallet = "CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR";
  const msg = checkInMessage(wallet, "2026-12-29T00:00:00.000Z", "abcdabcdabcdabcd");
  assert.equal(parseCheckInMessage(msg)?.nonce, "abcdabcdabcdabcd");
  assert.equal(parseCheckInMessage(legacyCheckInMessage(wallet, "2026-12-29T00:00:00.000Z"), Date.parse("2026-12-29T00:00:00Z") / 1000)?.legacy, true);
  assert.equal(parseCheckInMessage(legacyCheckInMessage(wallet, "2026-12-29T00:00:00.000Z"), Date.parse("2027-02-01T00:00:00Z") / 1000), null);
});

test("batch amounts parse as integers", () => {
  assert.equal(rawFromDecimal("1.5"), 1_500_000n);
  assert.equal(rawFromDecimal("1.1234567"), null);
  assert.equal(rawFromDecimal("1e6"), null);
});
