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
  claims: Record<string, Claim>; // user → their $ORM claim
  prompted: string[]; // claim threads already asked for a wallet
  blockedSynced?: string[]; // claim wallets already pushed to the airdrop block list
}
export interface Claim {
  user: string;
  wallet: string;
  thread: string;
  link: string;
  at: number;
  accountCreatedAt: number;
  status: "pending" | "compiled" | "closed" | "paid";
  compiledAt?: number;
  paidAt?: number;
}
export const emptyState = (): State => ({ joins: {}, alts: [], wallets: {}, alerted: {}, claims: {}, prompted: [] });

export interface Event { start: number; end: number }

export type InviteVerdict = "valid" | "too-new" | "left" | "alt" | "self" | "outside-window" | "unknown-inviter" | "bulk-accounts";
/** Live facts from Discord itself (never from stored state alone): who is in the server right now, and recruits flagged as bulk-made accounts. */
export interface Live { members?: Set<string>; bulk?: Set<string> }

/** Why a join does or doesn't count for its inviter right now. */
export function verdict(j: Join, s: State, ev: Event, live: Live = {}): InviteVerdict {
  if (!j.inviter) return "unknown-inviter";
  if (j.joinedAt < ev.start || j.joinedAt >= ev.end) return "outside-window";
  if (j.inviter === j.member) return "self";
  if (s.alts.includes(j.member)) return "alt";
  if (j.joinedAt - j.accountCreatedAt < MIN_ACCOUNT_AGE_MS) return "too-new";
  if (j.leftAt !== undefined || (live.members && !live.members.has(j.member))) return "left";
  if (live.bulk?.has(j.member)) return "bulk-accounts";
  return "valid";
}

export interface Row { inviter: string; valid: number; notCounted: number }
/** Top inviters by valid invites (ties: whoever reached the count first, i.e. earlier last-valid join). */
export function leaderboard(s: State, ev: Event, top = 10, ineligible: Set<string> = new Set(), live: Live = {}): Row[] {
  const m = new Map<string, Row & { lastValidAt: number }>();
  for (const j of Object.values(s.joins)) {
    if (!j.inviter || j.joinedAt < ev.start || j.joinedAt >= ev.end) continue;
    if (s.alts.includes(j.inviter) || ineligible.has(j.inviter)) continue; // flagged alts and staff can't win
    if (live.members && !live.members.has(j.inviter)) continue; // inviters must still be in the server
    const r = m.get(j.inviter) ?? { inviter: j.inviter, valid: 0, notCounted: 0, lastValidAt: 0 };
    if (verdict(j, s, ev, live) === "valid") { r.valid++; r.lastValidAt = Math.max(r.lastValidAt, j.joinedAt); } else r.notCounted++;
    m.set(j.inviter, r);
  }
  return [...m.values()].filter((r) => r.valid > 0).sort((a, b) => b.valid - a.valid || a.lastValidAt - b.lastValidAt).slice(0, top).map(({ lastValidAt: _, ...r }) => r);
}

/**
 * Recruits that look like a batch of bought / bulk-made accounts: at least `min` of one inviter's recruits whose
 * Discord accounts were all created within `windowMs` of each other. Real friends almost never share a sign-up week.
 */
export function bulkRecruits(s: State, ev: Event, min = 3, windowMs = 3 * DAY_MS): { bulk: Set<string>; byInviter: Map<string, string[]> } {
  const bulk = new Set<string>(), byInviter = new Map<string, string[]>();
  const per = new Map<string, Join[]>();
  for (const j of Object.values(s.joins)) {
    if (!j.inviter || j.joinedAt < ev.start || j.joinedAt >= ev.end) continue;
    per.set(j.inviter, [...(per.get(j.inviter) ?? []), j]);
  }
  for (const [inv, js] of per) {
    const sorted = js.sort((a, b) => a.accountCreatedAt - b.accountCreatedAt);
    const hit = new Set<string>();
    for (let i = 0, k = 0; k < sorted.length; k++) {
      while (sorted[k].accountCreatedAt - sorted[i].accountCreatedAt > windowMs) i++;
      if (k - i + 1 >= min) for (let x = i; x <= k; x++) hit.add(sorted[x].member);
    }
    if (hit.size) { byInviter.set(inv, [...hit]); hit.forEach((m) => bulk.add(m)); }
  }
  return { bulk, byInviter };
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

export type ClaimProblem = "alt" | "closed" | "new-account" | "wallet-shared" | "blocked" | "linked" | "staff" | "not-in-server" | "bulk-account";
/** Whether a claim may be paid. Anything not clear-cut goes to review rather than into the payout list. */
export function claimProblems(c: Claim, s: State, opts: { blocked: Set<string>; linked: Map<string, string[]>; staff: Set<string>; members?: Set<string>; bulk?: Set<string> }): ClaimProblem[] {
  const p: ClaimProblem[] = [];
  if (opts.bulk?.has(c.user)) p.push("bulk-account");
  if (opts.members && !opts.members.has(c.user)) p.push("not-in-server");
  if (c.status === "closed") p.push("closed");
  if (s.alts.includes(c.user)) p.push("alt");
  if (opts.staff.has(c.user)) p.push("staff");
  if (c.at - c.accountCreatedAt < MIN_ACCOUNT_AGE_MS) p.push("new-account");
  if ((s.wallets[c.wallet]?.users.length ?? 1) > 1) p.push("wallet-shared");
  if (opts.blocked.has(c.wallet)) p.push("blocked");
  if ((opts.linked.get(c.wallet)?.length ?? 0) > 0) p.push("linked");
  return p;
}

/** The payout list: one row per eligible pending claim (or every eligible claim if `includeCompiled`). */
/** `paid`: wallets that already received $ORM on-chain from the payout wallets — never listed again, whatever the claim status. */
export function compileClaims(s: State, amount: number, opts: { blocked: Set<string>; linked: Map<string, string[]>; staff: Set<string>; paid: Map<string, number>; members?: Set<string>; bulk?: Set<string>; includeCompiled?: boolean }) {
  const pay: Claim[] = [], review: { claim: Claim; problems: ClaimProblem[] }[] = [];
  const seenWallets = new Set<string>(opts.paid.keys());
  const nowPaid: Claim[] = [];
  for (const c of Object.values(s.claims).sort((a, b) => a.at - b.at)) {
    if (c.status === "paid") continue;
    if (opts.paid.has(c.wallet)) { nowPaid.push(c); continue; }
    if (c.status === "compiled" && !opts.includeCompiled) continue;
    const problems = claimProblems(c, s, opts);
    if (seenWallets.has(c.wallet)) problems.push("wallet-shared");
    if (problems.length) { if (c.status !== "closed") review.push({ claim: c, problems }); continue; }
    seenWallets.add(c.wallet);
    pay.push(c);
  }
  const csv = pay.map((c) => `${c.wallet}, ${amount}`).join("\n") + (pay.length ? "\n" : "");
  return { pay, review, csv, total: pay.length * amount, nowPaid };
}

export const isClaimThread = (name: string, parentName: string) => /claim/i.test(name) || /orm-requests|claim/i.test(parentName);
