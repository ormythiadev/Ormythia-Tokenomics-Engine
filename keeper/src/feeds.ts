// Signed activity feeds: how the game backend and the game website hand data to the publisher.
//
// Every feed is one JSON "envelope" for one epoch, signed with Ed25519 by its SOURCE's own key:
//   { v: 1, source: "game" | "connects", epochStart, epochEnd, generatedAt,
//     records: [{ wallet, points }]   (game, weekly → token rewards)
//              [{ wallet, streakDays }] (connects, daily),
//     signer: <base58 public key>, sig: <base58 signature over canonical(payload)> }
// The publisher pins each source's public key (GAME_FEED_SIGNER, CONNECTS_FEED_SIGNER) and refuses anything else, so a feed can't be forged or edited in transit,
// and anyone can re-verify the feeds published inside each distribution file.
//
// Wallet linking: a feed may only contain wallets the player proved they own. linkMessage() /
// verifyWalletLink() are the reference for the game site / bot: the player signs a short message
// with their wallet (Phantom/Solflare `signMessage`), the backend verifies it, then stores the link.
import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { base58Decode, base58DecodeBytes, base58Encode } from "./base58.ts";

export type FeedSource = "game" | "connects";
export type PointsRecord = { wallet: string; points: number };
export type ConnectRecord = { wallet: string; streakDays: number };
export interface FeedPayload {
  v: 1;
  source: FeedSource;
  epochStart: number;
  epochEnd: number;
  generatedAt: string;
  records: (PointsRecord | ConnectRecord)[];
}
export interface FeedEnvelope extends FeedPayload {
  signer: string;
  sig: string;
}

export const MAX_RECORDS = 78_000; // on-chain leaf limit per distribution
export const MAX_POINTS = 1_000_000_000;
export const MAX_STREAK_DAYS = 3_650;

// ── Ed25519 with Node's built-in crypto (no dependencies) ──
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
function pubKeyObject(pub32: Uint8Array) {
  if (pub32.length !== 32) throw new Error("public key must be 32 bytes");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b64u(pub32) }, format: "jwk" });
}
/** secretKey = Solana-style 64 bytes (32 seed + 32 public). */
function privKeyObject(secret64: Uint8Array) {
  if (secret64.length !== 64) throw new Error("secret key must be 64 bytes (Solana keypair format)");
  return createPrivateKey({ key: { kty: "OKP", crv: "Ed25519", d: b64u(secret64.subarray(0, 32)), x: b64u(secret64.subarray(32)) }, format: "jwk" });
}
export function ed25519Sign(message: Uint8Array, secret64: Uint8Array): Uint8Array {
  return new Uint8Array(edSign(null, message, privKeyObject(secret64)));
}
export function ed25519Verify(message: Uint8Array, signature: Uint8Array, pub32: Uint8Array): boolean {
  try {
    return signature.length === 64 && edVerify(null, message, pubKeyObject(pub32), signature);
  } catch {
    return false;
  }
}

/** Exactly the fields that are signed for one record of `source` (nothing else is ever used). */
const signedRecord = (source: FeedSource, r: any) =>
  source === "game" ? { wallet: r.wallet, points: r.points } : { wallet: r.wallet, streakDays: r.streakDays };

/** Deterministic bytes that get signed: fixed key order, records sorted by wallet. The record
 * shape is chosen by the feed's SOURCE (not by which keys a record happens to carry). */
export function canonical(p: FeedPayload): string {
  const recs = [...p.records]
    .sort((a, b) => (a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0))
    .map((r) => signedRecord(p.source, r));
  return JSON.stringify({ v: p.v, source: p.source, epochStart: p.epochStart, epochEnd: p.epochEnd, generatedAt: p.generatedAt, records: recs });
}
export const feedDigest = (p: FeedPayload) => createHash("sha256").update(canonical(p)).digest("hex");

export function signFeed(p: FeedPayload, secret64: Uint8Array): FeedEnvelope {
  const sig = ed25519Sign(Buffer.from(canonical(p)), secret64);
  return { ...p, signer: base58Encode(secret64.subarray(32)), sig: base58Encode(sig) };
}

function isWallet(w: unknown): w is string {
  if (typeof w !== "string" || w.length < 32 || w.length > 44) return false;
  try {
    return base58Decode(w).length === 32;
  } catch {
    return false;
  }
}

export interface VerifyOpts {
  source: FeedSource;
  expectedSigner: string; // pinned base58 public key of that source
  epochStart?: number; // expected window (weekly); checked within toleranceSecs
  epochEnd?: number;
  toleranceSecs?: number; // default 6h
  maxAgeSecs?: number; // feed must have ended within this long before now (default 3 days)
  now?: number;
}

/** Verifies signature, signer, source, window and every record. Throws with a clear reason. */
export function verifyFeed(env: unknown, o: VerifyOpts): { payload: FeedPayload; digest: string } {
  const e = env as FeedEnvelope;
  if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error("feed is not a signed envelope (expected {v, source, records, signer, sig})");
  if (e.v !== 1) throw new Error(`unsupported feed version ${e.v}`);
  if (e.source !== o.source) throw new Error(`feed source is "${e.source}", expected "${o.source}"`);
  if (e.signer !== o.expectedSigner) throw new Error(`feed signed by ${e.signer}, but the pinned ${o.source} signer is ${o.expectedSigner}`);
  const payload: FeedPayload = { v: 1, source: e.source, epochStart: e.epochStart, epochEnd: e.epochEnd, generatedAt: e.generatedAt, records: e.records };
  if (!Array.isArray(e.records)) throw new Error("records must be an array");
  if (!ed25519Verify(Buffer.from(canonical(payload)), base58DecodeBytes(String(e.sig)), base58Decode(e.signer))) throw new Error("BAD SIGNATURE — feed was modified or not signed by the pinned key");
  if (!Number.isInteger(e.epochStart) || !Number.isInteger(e.epochEnd) || e.epochEnd <= e.epochStart) throw new Error("bad epochStart/epochEnd");
  const tol = o.toleranceSecs ?? 6 * 3600;
  if (o.epochStart !== undefined && Math.abs(e.epochStart - o.epochStart) > tol) throw new Error(`feed starts ${new Date(e.epochStart * 1000).toISOString()}, epoch starts ${new Date(o.epochStart * 1000).toISOString()}`);
  if (o.epochEnd !== undefined && Math.abs(e.epochEnd - o.epochEnd) > tol) throw new Error(`feed ends ${new Date(e.epochEnd * 1000).toISOString()}, epoch ends ${new Date(o.epochEnd * 1000).toISOString()}`);
  const now = o.now ?? Math.floor(Date.now() / 1000);
  if (e.epochEnd > now + 600) throw new Error("feed epoch ends in the future");
  if (now - e.epochEnd > (o.maxAgeSecs ?? 3 * 86_400)) throw new Error(`feed is stale (ended ${new Date(e.epochEnd * 1000).toISOString()})`);
  if (e.records.length > MAX_RECORDS) throw new Error(`too many records (${e.records.length} > ${MAX_RECORDS})`);
  const seen = new Set<string>();
  const allowed = o.source === "game" ? ["wallet", "points"] : ["wallet", "streakDays"];
  for (const [i, r] of e.records.entries()) {
    if (!r || typeof r !== "object" || Object.keys(r).some((k) => !allowed.includes(k)))
      throw new Error(`record ${i}: unexpected fields (a ${o.source} record is exactly {${allowed.join(", ")}}) — extra fields are not covered by the signature`);
    if (!isWallet((r as any)?.wallet)) throw new Error(`record ${i}: invalid wallet ${(r as any)?.wallet}`);
    if (seen.has(r.wallet)) throw new Error(`record ${i}: duplicate wallet ${r.wallet}`);
    seen.add(r.wallet);
    if (o.source === "connects") {
      const s = (r as ConnectRecord).streakDays;
      if (!Number.isInteger(s) || s < 0 || s > MAX_STREAK_DAYS) throw new Error(`record ${i}: streakDays must be an integer 0…${MAX_STREAK_DAYS}`);
    } else {
      const p = (r as PointsRecord).points;
      if (!Number.isInteger(p) || p < 0 || p > MAX_POINTS) throw new Error(`record ${i}: points must be an integer 0…${MAX_POINTS}`);
    }
  }
  // hand back only the signed fields
  const clean: FeedPayload = { ...payload, records: e.records.map((r) => signedRecord(o.source, r)) };
  return { payload: clean, digest: feedDigest(clean) };
}

/** Reads a feed from a file path or an https:// URL (FEED_HTTP_TOKEN → Bearer auth, if set). */
export const MAX_FEED_BYTES = 64 * 1024 * 1024;
export async function loadFeed(locator: string, bearerToken?: string): Promise<unknown> {
  if (/^https:\/\//.test(locator)) {
    const r = await fetch(locator, { headers: bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}, signal: AbortSignal.timeout(30_000), redirect: "error" });
    if (!r.ok) throw new Error(`feed ${locator}: HTTP ${r.status}`);
    if (Number(r.headers.get("content-length") ?? 0) > MAX_FEED_BYTES) throw new Error(`feed ${locator}: larger than ${MAX_FEED_BYTES} bytes`);
    if (!r.body) throw new Error(`feed ${locator}: empty body`);
    const chunks: Uint8Array[] = [];
    let n = 0;
    for await (const c of r.body as any) {
      n += c.length;
      if (n > MAX_FEED_BYTES) throw new Error(`feed ${locator}: larger than ${MAX_FEED_BYTES} bytes`);
      chunks.push(c);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  if (/^http:\/\//.test(locator)) throw new Error("feeds must use https://");
  return JSON.parse(readFileSync(locator, "utf8"));
}

// ── Wallet linking (used by the game site, mirrored here as the reference) ──
export interface LinkFields { domain: string; wallet: string; account: string; nonce: string; issuedAt: string }

/** The exact text a player signs to link `wallet` to their game/Discord `account`. */
export function linkMessage(f: LinkFields): string {
  return `${f.domain} wants you to link your Solana wallet:\n${f.wallet}\n\nLink to account: ${f.account}\n\nNonce: ${f.nonce}\nIssued At: ${f.issuedAt}`;
}

/** Verifies a signed link message. The backend must also check the nonce was issued by it and is
 * unused, and enforce one wallet per account and one account per wallet. */
export function verifyWalletLink(message: string, signatureBase58: string, expected: { domain: string; wallet: string; maxAgeSecs?: number; now?: number }): LinkFields {
  const m = message.match(/^(.+) wants you to link your Solana wallet:\n(\S+)\n\nLink to account: (.+)\n\nNonce: (\S+)\nIssued At: (\S+)$/);
  if (!m) throw new Error("not a wallet-link message");
  const f: LinkFields = { domain: m[1], wallet: m[2], account: m[3], nonce: m[4], issuedAt: m[5] };
  if (f.domain !== expected.domain) throw new Error(`message is for ${f.domain}, not ${expected.domain}`);
  if (f.wallet !== expected.wallet || !isWallet(f.wallet)) throw new Error("wallet in message doesn't match");
  const t = Date.parse(f.issuedAt) / 1000;
  const now = expected.now ?? Date.now() / 1000;
  if (!Number.isFinite(t) || t > now + 60 || now - t > (expected.maxAgeSecs ?? 600)) throw new Error("link message expired or from the future");
  if (!ed25519Verify(Buffer.from(message, "utf8"), base58DecodeBytes(signatureBase58), base58Decode(f.wallet))) throw new Error("bad wallet signature");
  return f;
}
