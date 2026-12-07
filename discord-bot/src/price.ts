// $ORM live price feed (DexScreener, free & keyless) → one embed in the tracker channel, edited every minute.
export const MILESTONES = [
  { mc: 100_000, label: "First Alpha info deck" },
  { mc: 500_000, label: "Full Alpha event details" },
  { mc: 50_000_000, label: "Alpha rewards target" },
];

export interface Quote {
  priceUsd: number;
  priceSol: number;
  marketCap: number;
  volume24h: number;
  liquidityUsd: number | null;
  change: { m5?: number; h1?: number; h6?: number; h24?: number };
  buys24h: number;
  sells24h: number;
  dex: string;
  url: string;
}

/** Best (most liquid / highest volume) $ORM pair from DexScreener. */
export async function fetchQuote(mint: string): Promise<Quote | null> {
  const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) return null;
  const j: any = await r.json();
  const pairs: any[] = (j.pairs ?? []).filter((p: any) => p.baseToken?.address === mint);
  if (!pairs.length) return null;
  const p = pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0) || (b.volume?.h24 ?? 0) - (a.volume?.h24 ?? 0))[0];
  return {
    priceUsd: Number(p.priceUsd), priceSol: Number(p.priceNative),
    marketCap: Number(p.marketCap ?? p.fdv ?? 0), volume24h: Number(p.volume?.h24 ?? 0),
    liquidityUsd: p.liquidity?.usd ?? null, change: p.priceChange ?? {},
    buys24h: p.txns?.h24?.buys ?? 0, sells24h: p.txns?.h24?.sells ?? 0,
    dex: p.dexId, url: p.url,
  };
}

const SUB = "₀₁₂₃₄₅₆₇₈₉";
/** Tiny prices in the usual crypto shorthand: 0.000002329 → $0.0₅2329. */
export function fmtPrice(v: number, unit = "$"): string {
  if (!Number.isFinite(v) || v <= 0) return `${unit}—`;
  if (v >= 1) return `${unit}${v.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
  const zeros = Math.floor(-Math.log10(v));
  const digits = (v * 10 ** (zeros + 4)).toFixed(0).replace(/0+$/, "") || "0";
  if (zeros < 4) return `${unit}${v.toFixed(zeros + 4).replace(/0+$/, "")}`;
  return `${unit}0.0${String(zeros).split("").map((d) => SUB[+d]).join("")}${digits}`;
}
export const fmtUsd = (v: number) =>
  v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(0)}`;
export const fmtPct = (v?: number) => (v === undefined || v === null ? "—" : `${v > 0 ? "🟢 +" : v < 0 ? "🔴 " : "⚪ "}${v.toFixed(1)}%`);

/** Next milestone and a 12-segment progress bar toward it. */
export function milestone(mc: number): { next: (typeof MILESTONES)[number] | null; bar: string; pct: number } {
  const next = MILESTONES.find((m) => mc < m.mc) ?? null;
  if (!next) return { next: null, bar: "█".repeat(12), pct: 100 };
  const pct = Math.max(0, Math.min(100, (mc / next.mc) * 100));
  const filled = Math.round((pct / 100) * 12);
  return { next, bar: "█".repeat(filled) + "░".repeat(12 - filled), pct };
}
