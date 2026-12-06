// Shared (browser + server): the airdrop "day", the check-in message, and the payout time.
//
// The sign-in day runs 19:30 → 19:30 UTC. At 19:35 UTC the publisher announces that day's airdrop;
// the on-chain 4-hour veto window ends at 23:35 UTC, and at 00:00 UTC the tokens are sent to wallets.
export const DAY_END_UTC_SECS = 19 * 3600 + 30 * 60; // 19:30 UTC
export const DAY_SECS = 86_400;
export const MIN_HOLDING_ORM = 1_000; // the publisher ignores wallets holding less
export const ORM_MINT = "KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN";
export const MAX_MESSAGE_AGE_SECS = 10 * 60;

const nowSecs = () => Math.floor(Date.now() / 1000);

/** Index of the airdrop day containing unix time `t` (seconds). */
export const dayIndex = (t = nowSecs()) => Math.floor((t - DAY_END_UTC_SECS) / DAY_SECS);

/** Unix start/end (seconds) of airdrop day `i`. */
export const dayBounds = (i: number) => {
  const start = i * DAY_SECS + DAY_END_UTC_SECS;
  return { start, end: start + DAY_SECS };
};

/** When the airdrop for day `i` is sent: the first 00:00 UTC after the day ends. */
export const payoutTime = (i: number) => Math.ceil(dayBounds(i).end / DAY_SECS) * DAY_SECS;

/** The exact text a player signs to check in (no transaction, no fee). */
export const checkInMessage = (wallet: string, issuedAt: string) =>
  `ormythia.fun daily check-in\n${wallet}\n\nThis only proves you own this wallet. It costs nothing and moves no funds.\n\nIssued At: ${issuedAt}`;

/** Pulls the wallet and Issued At back out of a check-in message (null if it isn't one). */
export function parseCheckInMessage(msg: string): { wallet: string; issuedAt: string } | null {
  const m = /^ormythia\.fun daily check-in\n([1-9A-HJ-NP-Za-km-z]{32,44})\n\n[^\n]*\n\nIssued At: (\S+)$/.exec(msg);
  if (!m || checkInMessage(m[1], m[2]) !== msg) return null;
  return { wallet: m[1], issuedAt: m[2] };
}
