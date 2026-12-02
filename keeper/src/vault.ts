// Encrypted secrets vault (Helius keys, webhook URLs, bot/deploy keypairs, …).
//
// One file, ~/.config/ormythia/vault.enc (0600), outside the repo. Contents: a JSON object of
// NAME → string value, encrypted with AES-256-GCM under a key derived from your passphrase with
// scrypt (N=2^17, r=8, p=1 → ~128 MiB, ~0.5 s per unlock: slow to brute-force). GCM authenticates
// the file, so a wrong passphrase or any tampering is detected. Node's built-in crypto only — no
// dependencies. The passphrase is never stored; lose it and the vault is unrecoverable (keep
// offline backups of the underlying secrets/keypairs).
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

export type Secrets = Record<string, string>;
export type VaultFile = {
  v: 1;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  cipher: "aes-256-gcm";
  iv: string;
  tag: string;
  ct: string;
};

const KDF = { N: 2 ** 17, r: 8, p: 1 };

function deriveKey(passphrase: string, salt: Buffer, k: { N: number; r: number; p: number }): Buffer {
  return scryptSync(passphrase.normalize("NFKC"), salt, 32, { N: k.N, r: k.r, p: k.p, maxmem: 256 * 1024 * 1024 });
}

export function seal(secrets: Secrets, passphrase: string, kdf = KDF): VaultFile {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt, kdf);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(secrets), "utf8"), c.final()]);
  key.fill(0);
  return {
    v: 1,
    kdf: { name: "scrypt", ...kdf, salt: salt.toString("base64") },
    cipher: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: c.getAuthTag().toString("base64"),
    ct: ct.toString("base64"),
  };
}

export function open(file: VaultFile, passphrase: string): Secrets {
  if (file.v !== 1 || file.cipher !== "aes-256-gcm" || file.kdf.name !== "scrypt") throw new Error("unknown vault format");
  const key = deriveKey(passphrase, Buffer.from(file.kdf.salt, "base64"), file.kdf);
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(file.iv, "base64"));
  d.setAuthTag(Buffer.from(file.tag, "base64"));
  try {
    const pt = Buffer.concat([d.update(Buffer.from(file.ct, "base64")), d.final()]);
    return JSON.parse(pt.toString("utf8"));
  } catch {
    throw new Error("wrong passphrase (or the vault file was modified)");
  } finally {
    key.fill(0);
  }
}

/** Show enough to recognise a value, never enough to use it. */
export function mask(v: string): string {
  if (/^\[\s*\d/.test(v)) return "<keypair>";
  if (v.length <= 8) return "•".repeat(v.length);
  return `${"•".repeat(Math.min(12, v.length - 4))}${v.slice(-4)}`;
}

/** Hide secrets inside text (URLs with api-key=, webhook tokens, raw values). */
export function redact(text: string, secrets: Secrets): string {
  let out = text.replace(/api-key=[^&\s"']+/g, "api-key=***");
  for (const v of Object.values(secrets)) if (v && v.length >= 8) out = out.split(v).join("***");
  return out;
}
