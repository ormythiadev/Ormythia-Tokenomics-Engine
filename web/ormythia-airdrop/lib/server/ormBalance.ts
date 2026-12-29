// Server-side ORM balance: every token account the wallet owns for the mint, not only the ATA.
import "server-only";
import { MIN_HOLDING_RAW, ORM_MINT } from "../airdropDay";

export async function ormBalanceRaw(wallet: string): Promise<bigint> {
  const rpc = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
  const r = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTokenAccountsByOwner",
      params: [wallet, { mint: ORM_MINT }, { encoding: "jsonParsed", commitment: "confirmed" }],
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error("could not read the $ORM balance");
  let sum = 0n;
  for (const acc of j.result?.value ?? []) {
    const raw = acc?.account?.data?.parsed?.info?.tokenAmount?.amount;
    if (typeof raw === "string" && /^\d+$/.test(raw)) sum += BigInt(raw);
  }
  return sum;
}

export const holdsMinimum = (raw: bigint) => raw >= MIN_HOLDING_RAW;
