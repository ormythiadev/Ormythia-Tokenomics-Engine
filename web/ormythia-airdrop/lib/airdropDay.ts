// Shared (browser + server): the airdrop "day", the check-in message, and the payout time.
//
// The sign-in day runs 19:30 → 19:30 UTC. At 19:35 UTC the publisher announces that day's airdrop;
// the on-chain 4-hour veto window ends at 23:35 UTC, and at 00:00 UTC the tokens are sent to wallets.
export const DAY_END_UTC_SECS = 19 * 3600 + 30 * 60; // 19:30 UTC
export const DAY_SECS = 86_400;
export const MIN_HOLDING_ORM = 1_000; // whole tokens; the check-in API and the publisher both enforce this
export const ORM_DECIMALS = 6;
export const MIN_HOLDING_RAW = 1_000_000_000n; // 1,000 ORM with 6 decimals
export const ORM_MINT = "KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN";
export const MAX_MESSAGE_AGE_SECS = 10 * 60;
export const CHECKIN_DOMAIN = "airdrop.ormythia.fun";
export const CHECKIN_CHAIN = "solana:mainnet";
/** Legacy check-in text stays accepted through this instant so cached pages can still sign in. */
export const LEGACY_CHECKIN_UNTIL = Date.parse("2027-01-12T00:00:00.000Z") / 1000;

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
export const checkInMessage = (wallet: string, issuedAt: string, nonce: string) =>
  `${CHECKIN_DOMAIN} daily check-in\n${wallet}\n\nURI: https://${CHECKIN_DOMAIN}\nChain: ${CHECKIN_CHAIN}\nNonce: ${nonce}\nIssued At: ${issuedAt}`;

/** Pre-nonce message. Accepted only during the rollout window. */
export const legacyCheckInMessage = (wallet: string, issuedAt: string) =>
  `ormythia.fun daily check-in\n${wallet}\n\nThis only proves you own this wallet. It costs nothing and moves no funds.\n\nIssued At: ${issuedAt}`;

export type ParsedCheckIn = { wallet: string; issuedAt: string; nonce: string | null; legacy: boolean };

/** Pulls the wallet, nonce and Issued At back out of a check-in message (null if it isn't one). */
export function parseCheckInMessage(msg: string, now = nowSecs()): ParsedCheckIn | null {
  const fresh = /^airdrop\.ormythia\.fun daily check-in\n([1-9A-HJ-NP-Za-km-z]{32,44})\n\nURI: https:\/\/airdrop\.ormythia\.fun\nChain: solana:mainnet\nNonce: ([A-Za-z0-9_-]{16,128})\nIssued At: (\S+)$/.exec(msg);
  if (fresh && checkInMessage(fresh[1], fresh[3], fresh[2]) === msg) return { wallet: fresh[1], issuedAt: fresh[3], nonce: fresh[2], legacy: false };
  if (now > LEGACY_CHECKIN_UNTIL) return null;
  const old = /^ormythia\.fun daily check-in\n([1-9A-HJ-NP-Za-km-z]{32,44})\n\n[^\n]*\n\nIssued At: (\S+)$/.exec(msg);
  if (!old || legacyCheckInMessage(old[1], old[2]) !== msg) return null;
  return { wallet: old[1], issuedAt: old[2], nonce: null, legacy: true };
}

/** Whole-token decimal string → raw units. Rejects floats that are not a plain decimal. */
export function rawFromDecimal(amount: string, decimals = ORM_DECIMALS): bigint | null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(amount)) return null;
  const [whole, frac = ""] = amount.split(".");
  if (frac.length > decimals) return null;
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}
