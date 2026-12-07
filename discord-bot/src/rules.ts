// Pure rules (no Discord / network): invite validity, the leaderboard, wallet extraction and ticket abuse checks.
import { PublicKey } from "@solana/web3.js";

export const DAY_MS = 86_400_000;
export const MIN_ACCOUNT_AGE_MS = 7 * DAY_MS;

export interface Join {
  member: string;
  inviter: string | null; // null = unknown (vanity URL, widget, expired invite race)
  joinedAt: number;
  accountCreatedAt: number;
  leftAt?: number;
}
export interface State {
  joins: Record<string, Join>; // latest join per member
  alts: string[]; // members flagged as alts by mods (their joins never count)
  wallets: Record<string, { users: string[]; firstSeen: number; links: string[] }>; // wallet → users who posted it in tickets
  leaderboardMessageId?: string;
  priceMessageId?: string;
  finalPosted?: boolean;
  alerted: Record<string, number>; // de-duplication keys → time
}
export const emptyState = (): State => ({ joins: {}, alts: [], wallets: {}, alerted: {} });

export interface Event { start: number; end: number }

export type InviteVerdict = "valid" | "too-new" | "left" | "alt" | "self" | "outside-window" | "unknown-inviter";

/** Why a join does or doesn't count for its inviter right now. */
export function verdict(j: Join, s: State, ev: Event): InviteVerdict {
  if (!j.inviter) return "unknown-inviter";
  if (j.joinedAt < ev.start || j.joinedAt >= ev.end) return "outside-window";
  if (j.inviter === j.member) return "self";
  if (s.alts.includes(j.member)) return "alt";
  if (j.joinedAt - j.accountCreatedAt < MIN_ACCOUNT_AGE_MS) return "too-new";
  if (j.leftAt !== undefined) return "left";
  return "valid";
}

export interface Row { inviter: string; valid: number; notCounted: number }
/** Top inviters by valid invites (ties: whoever reached the count first, i.e. earlier last-valid join). */
export function leaderboard(s: State, ev: Event, top = 10, ineligible: Set<string> = new Set()): Row[] {
  const m = new Map<string, Row & { lastValidAt: number }>();
  for (const j of Object.values(s.joins)) {
    if (!j.inviter || j.joinedAt < ev.start || j.joinedAt >= ev.end) continue;
    if (s.alts.includes(j.inviter) || ineligible.has(j.inviter)) continue; // flagged alts and staff can't win
    const r = m.get(j.inviter) ?? { inviter: j.inviter, valid: 0, notCounted: 0, lastValidAt: 0 };
    if (verdict(j, s, ev) === "valid") { r.valid++; r.lastValidAt = Math.max(r.lastValidAt, j.joinedAt); } else r.notCounted++;
    m.set(j.inviter, r);
  }
  return [...m.values()].filter((r) => r.valid > 0).sort((a, b) => b.valid - a.valid || a.lastValidAt - b.lastValidAt).slice(0, top).map(({ lastValidAt: _, ...r }) => r);
}

/** Inviters whose recruits look farmed: several brand-new accounts or several that left. */
export function suspiciousInviters(s: State, ev: Event, threshold = 3): { inviter: string; tooNew: number; left: number }[] {
  const m = new Map<string, { inviter: string; tooNew: number; left: number }>();
  for (const j of Object.values(s.joins)) {
    if (!j.inviter) continue;
    const v = verdict(j, s, ev);
    if (v !== "too-new" && v !== "left") continue;
    const r = m.get(j.inviter) ?? { inviter: j.inviter, tooNew: 0, left: 0 };
    if (v === "too-new") r.tooNew++; else r.left++;
    m.set(j.inviter, r);
  }
  return [...m.values()].filter((r) => r.tooNew >= threshold || r.left >= threshold);
}

/** Solana wallet addresses in a message (valid base58 public keys, 32–44 chars). */
export function walletsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g)) {
    try {
      const pk = new PublicKey(m[0]);
      if (pk.toBase58() === m[0]) out.add(m[0]);
    } catch { /* not a key */ }
  }
  return [...out];
}

export type Flag =
  | { kind: "wallet-shared"; wallet: string; users: string[] }
  | { kind: "multi-wallet"; user: string; wallets: string[] }
  | { kind: "new-account"; user: string; ageDays: number };

/** Records a wallet posted in a ticket and returns any abuse flags it triggers. */
export function recordTicketWallet(s: State, user: string, wallet: string, link: string, now: number, accountCreatedAt: number): Flag[] {
  const flags: Flag[] = [];
  const w = (s.wallets[wallet] ??= { users: [], firstSeen: now, links: [] });
  if (!w.users.includes(user)) w.users.push(user);
  if (!w.links.includes(link)) w.links.push(link);
  if (w.users.length > 1) flags.push({ kind: "wallet-shared", wallet, users: [...w.users] });
  const mine = Object.entries(s.wallets).filter(([, v]) => v.users.includes(user)).map(([k]) => k);
  if (mine.length > 1) flags.push({ kind: "multi-wallet", user, wallets: mine });
  const age = now - accountCreatedAt;
  if (age < MIN_ACCOUNT_AGE_MS) flags.push({ kind: "new-account", user, ageDays: Math.floor(age / DAY_MS) });
  return flags;
}

/** True the first time a key is seen within `windowMs` (alert de-duplication). */
export function firstAlert(s: State, key: string, now: number, windowMs = DAY_MS): boolean {
  if (s.alerted[key] && now - s.alerted[key] < windowMs) return false;
  s.alerted[key] = now;
  return true;
}

export const isTicketChannel = (name: string) => /ticket|claim|support|airdrop|wallet/i.test(name);
