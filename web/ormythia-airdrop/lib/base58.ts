// Tiny dependency-free base58 (Bitcoin alphabet) so pure modules stay testable with `node --test`.
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MAP = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

/** Decodes a 32-byte public key (throws on any other length). */
export function base58Decode(s: string): Uint8Array {
  const out = base58DecodeBytes(s);
  if (out.length !== 32) throw new Error(`expected a 32-byte pubkey, got ${out.length} bytes`);
  return out;
}

/** Decodes base58 of any length (e.g. 64-byte signatures). */
export function base58DecodeBytes(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const v = MAP.get(c);
    if (v === undefined) throw new Error(`invalid base58 char '${c}'`);
    n = n * 58n + v;
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

export function base58Encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = ALPHABET[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
