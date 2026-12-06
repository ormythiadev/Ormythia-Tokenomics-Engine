// Server only. Ed25519 + the signed "connects" feed, byte-identical to keeper/src/feeds.ts
// (the publisher rejects anything else).
import "server-only";
import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
import { base58Encode } from "../base58";

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");

export function ed25519Verify(message: Uint8Array, signature: Uint8Array, pub32: Uint8Array): boolean {
  try {
    if (pub32.length !== 32 || signature.length !== 64) return false;
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: b64u(pub32) }, format: "jwk" });
    return edVerify(null, message, key, signature);
  } catch {
    return false;
  }
}

/** The feed signing key: CONNECTS_FEED_SECRET_KEY = the JSON array from `feed.ts keygen` (64 numbers). */
function feedKey(): Uint8Array {
  const raw = process.env.CONNECTS_FEED_SECRET_KEY;
  if (!raw) throw new Error("CONNECTS_FEED_SECRET_KEY is not set");
  const k = Uint8Array.from(JSON.parse(raw));
  if (k.length !== 64) throw new Error("CONNECTS_FEED_SECRET_KEY must be the 64-number array from feed.ts keygen");
  return k;
}

export interface ConnectRecord {
  wallet: string;
  streakDays: number;
}

export function signConnectsFeed(epochStart: number, epochEnd: number, records: ConnectRecord[]) {
  const secret = feedKey();
  const payload = {
    v: 1,
    source: "connects" as const,
    epochStart,
    epochEnd,
    generatedAt: new Date().toISOString(),
    records: [...records]
      .sort((a, b) => (a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0))
      .map((r) => ({ wallet: r.wallet, streakDays: r.streakDays })),
  };
  const canonical = JSON.stringify({
    v: payload.v,
    source: payload.source,
    epochStart: payload.epochStart,
    epochEnd: payload.epochEnd,
    generatedAt: payload.generatedAt,
    records: payload.records,
  });
  const key = createPrivateKey({ key: { kty: "OKP", crv: "Ed25519", d: b64u(secret.subarray(0, 32)), x: b64u(secret.subarray(32)) }, format: "jwk" });
  const sig = new Uint8Array(edSign(null, Buffer.from(canonical), key));
  return { ...payload, signer: base58Encode(secret.subarray(32)), sig: base58Encode(sig) };
}
