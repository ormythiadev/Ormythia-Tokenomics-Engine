// Who has already received $ORM from the team's payout wallets — read straight from the chain, so nothing
// (deleted tickets, manual sends, a page that mislabelled a send as failed) can make the bot list them again.
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
export const PAYOUT_WALLETS = (process.env.PAYOUT_WALLETS || "CQDLE11rXt4XGFrzT4SnUsW8K3fg9gDEfXmUbsE4VQfR").split(",").map((s) => s.trim()).filter(Boolean);

async function rpc(method: string, params: unknown[]): Promise<any> {
  for (let k = 0; k < 6; k++) {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) }).catch(() => null);
    const t = r ? await r.text().catch(() => "") : "";
    if (r && r.status !== 429 && r.status < 500 && t) { const j = JSON.parse(t); if (!j.error) return j.result; }
    await new Promise((res) => setTimeout(res, 600 * (k + 1)));
  }
  throw new Error(`RPC ${method} failed`);
}

/** wallet → total $ORM received from any payout wallet (last 2,000 txs of each). Throws if anything can't be read (fail safe). */
export async function paidOnChain(mint: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const from of PAYOUT_WALLETS) {
    const sigs: any[] = [];
    let before: string | undefined;
    for (let page = 0; page < 2; page++) {
      const p: any[] = await rpc("getSignaturesForAddress", [from, { limit: 1000, ...(before ? { before } : {}) }]);
      sigs.push(...p.filter((x) => !x.err));
      if (p.length < 1000) break;
      before = p[p.length - 1].signature;
    }
    for (let i = 0; i < sigs.length; i += 4) {
      const txs = await Promise.all(sigs.slice(i, i + 4).map((x) => rpc("getTransaction", [x.signature, { maxSupportedTransactionVersion: 1, encoding: "jsonParsed" }])));
      for (const tx of txs) {
        if (!tx?.meta) throw new Error("a payout transaction couldn't be read");
        const pre = new Map<string, number>((tx.meta.preTokenBalances ?? []).filter((b: any) => b.mint === mint).map((b: any) => [b.owner, Number(b.uiTokenAmount.uiAmountString)]));
        for (const b of (tx.meta.postTokenBalances ?? []).filter((b: any) => b.mint === mint && !PAYOUT_WALLETS.includes(b.owner))) {
          const d = Number(b.uiTokenAmount.uiAmountString) - (pre.get(b.owner) ?? 0);
          if (d > 0) out.set(b.owner, (out.get(b.owner) ?? 0) + d);
        }
      }
    }
  }
  return out;
}
