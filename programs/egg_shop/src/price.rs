//! What $5 is in ORM right now, read from Solana itself.
//!
//!   ORM / SOL  the Pump bonding curve; after graduation the coin's canonical PumpSwap pool
//!   SOL / USD  Pyth's sponsored feed: fully verified, at most 120 s old, confidence within 2%
//!
//! The live ORM price alone could be pushed up for one transaction (buy ORM, buy cheap eggs, sell the
//! ORM again). So the keeper records it every few minutes and a sale counts a live
//! price at most 10% above the last hour's median: a push can win no more than that. Too few recent records, or a bad SOL
//! price: no sale (fail closed), never a guess.

use anchor_lang::prelude::*;

use crate::EggError;

/// The price of an egg, in whole US dollars. A constant: only an upgrade through the multisig
/// (2 approvals, 48 hours) can change it.
pub const EGG_USD: u64 = 5;

pub const PUMP: Pubkey = pubkey!("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
pub const PUMPSWAP: Pubkey = pubkey!("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
pub const WSOL: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
const CURVE_DISC: [u8; 8] = [23, 183, 248, 55, 96, 216, 172, 96];
const POOL_DISC: [u8; 8] = [241, 154, 109, 4, 17, 177, 109, 188];
/// PumpSwap `Pool`: disc 8 | bump 1 | index 2 | 6 pubkeys | lp_supply 8 | coin_creator 32 | 2 flags
const POOL_VIRTUAL_QUOTE: usize = 8 + 1 + 2 + 6 * 32 + 8 + 32 + 2;

pub const PYTH_RECEIVER: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
pub const PYTH_SOL_USD: Pubkey = pubkey!("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
/// ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d
pub const PYTH_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
    0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
];
const PYTH_MAX_AGE: i64 = 120;
const PYTH_MAX_FUTURE: i64 = 30;
const PYTH_MAX_CONF_BPS: u128 = 200;

pub const SLOTS: usize = 16;
/// The keeper records every 5 minutes; anything faster than this is refused.
pub const MIN_INTERVAL: i64 = 240;
pub const WINDOW: i64 = 3600;
pub const MIN_RECORDS: usize = 6;
pub const BAND_BPS: u128 = 1_000;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default, Debug, PartialEq)]
pub struct Record {
    pub ts: i64,
    /// Lamports per raw ORM, Q64.64.
    pub price_x64: u128,
}

/// The last ORM/SOL prices the keeper recorded (ring buffer).
#[account]
#[derive(InitSpace)]
pub struct PriceFeed {
    pub records: [Record; SLOTS],
    pub head: u8,
    pub count: u8,
    pub bump: u8,
}

impl PriceFeed {
    pub fn last_ts(&self) -> i64 {
        if self.count == 0 {
            return 0;
        }
        self.records[(self.head as usize + SLOTS - 1) % SLOTS].ts
    }

    pub fn push(&mut self, ts: i64, price_x64: u128) {
        self.records[self.head as usize] = Record { ts, price_x64 };
        self.head = ((self.head as usize + 1) % SLOTS) as u8;
        self.count = (self.count as usize + 1).min(SLOTS) as u8;
    }

    /// Median of the last hour; None with fewer than MIN_RECORDS. With an even number it is the lower
    /// of the two middle prices (more ORM per egg, never fewer).
    pub fn median(&self, now: i64) -> Option<u128> {
        let mut v = [0u128; SLOTS];
        let mut n = 0;
        for r in &self.records[..self.count as usize] {
            if r.ts <= now && now - r.ts <= WINDOW {
                v[n] = r.price_x64;
                n += 1;
            }
        }
        if n < MIN_RECORDS {
            return None;
        }
        // insertion sort: at most 16 numbers
        for i in 1..n {
            let mut k = i;
            while k > 0 && v[k - 1] > v[k] {
                v.swap(k - 1, k);
                k -= 1;
            }
        }
        Some(v[(n - 1) / 2])
    }
}

/// The live price, but never more than BAND_BPS above the median. A price that falls counts at once:
/// an egg is always worth the full $5 at the live price.
pub fn guarded(spot: u128, median: u128) -> Option<u128> {
    let cap = median.checked_add(median.checked_mul(BAND_BPS)? / 10_000)?;
    Some(spot.min(cap))
}

/// Raw ORM for one egg, rounded up. `sol` × 10^`expo` is USD per SOL.
pub fn egg_price(orm_x64: u128, sol: i64, expo: i32) -> Option<u64> {
    if sol <= 0 || !(-9..=0).contains(&expo) {
        return None;
    }
    let den = (sol as u128).checked_mul(orm_x64)?;
    if den == 0 {
        return None;
    }
    let num = (EGG_USD as u128 * 1_000_000_000)
        .checked_mul(10u128.pow((-expo) as u32))?
        .checked_mul(1u128 << 64)?;
    u64::try_from(num.div_ceil(den)).ok()
}

fn u64_at(d: &[u8], o: usize) -> Option<u64> {
    Some(u64::from_le_bytes(d.get(o..o + 8)?.try_into().ok()?))
}

/// (Q64.64 lamports per raw ORM, curve complete) from a Pump `BondingCurve`.
pub fn curve_price(d: &[u8]) -> Option<(u128, bool)> {
    if d.get(..8)? != CURVE_DISC {
        return None;
    }
    let (tokens, quote, complete) = (u64_at(d, 8)?, u64_at(d, 16)?, *d.get(48)? != 0);
    if complete {
        return Some((0, true));
    }
    if tokens == 0 || quote == 0 {
        return None;
    }
    Some((((quote as u128) << 64) / tokens as u128, false))
}

/// PumpSwap prices swaps from quote vault + virtual_quote_reserves over base vault.
pub fn pool_price(pool: &[u8], base: u64, quote: u64) -> Option<u128> {
    if pool.get(..8)? != POOL_DISC {
        return None;
    }
    let raw = pool.get(POOL_VIRTUAL_QUOTE..POOL_VIRTUAL_QUOTE + 16)?;
    let eff = (quote as i128).checked_add(i128::from_le_bytes(raw.try_into().ok()?))?;
    let eff = u64::try_from(eff).ok()?;
    if base == 0 || eff == 0 {
        return None;
    }
    Some(((eff as u128) << 64) / base as u128)
}

pub fn find_ata(owner: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), token_program.as_ref(), mint.as_ref()],
        &anchor_spl::associated_token::ID,
    )
    .0
}

pub fn curve_address(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"bonding-curve", mint.as_ref()], &PUMP).0
}

/// The one pool the coin graduates into (index 0, created by Pump's pool authority).
pub fn pool_address(mint: &Pubkey) -> Pubkey {
    let authority = Pubkey::find_program_address(&[b"pool-authority", mint.as_ref()], &PUMP).0;
    Pubkey::find_program_address(
        &[
            b"pool",
            &0u16.to_le_bytes(),
            authority.as_ref(),
            mint.as_ref(),
            WSOL.as_ref(),
        ],
        &PUMPSWAP,
    )
    .0
}

fn token_amount(ai: &AccountInfo, owner_program: &Pubkey) -> Option<u64> {
    if ai.owner != owner_program {
        return None;
    }
    u64_at(&ai.try_borrow_data().ok()?, 64)
}

/// ORM/SOL right now. Every address is derived here from the shop's mint: none is taken on trust.
pub fn spot(
    mint: &Pubkey,
    token_program: &Pubkey,
    curve: &AccountInfo,
    pool: &AccountInfo,
    pool_base: &AccountInfo,
    pool_quote: &AccountInfo,
) -> Result<u128> {
    require_keys_eq!(*curve.key, curve_address(mint), EggError::WrongPriceAccount);
    require_keys_eq!(*curve.owner, PUMP, EggError::WrongPriceAccount);
    let (price, complete) =
        curve_price(&curve.try_borrow_data()?).ok_or(EggError::PriceUnavailable)?;
    if !complete {
        return Ok(price);
    }
    require_keys_eq!(*pool.key, pool_address(mint), EggError::WrongPriceAccount);
    require_keys_eq!(*pool.owner, PUMPSWAP, EggError::PriceUnavailable);
    require_keys_eq!(
        *pool_base.key,
        find_ata(pool.key, mint, token_program),
        EggError::WrongPriceAccount
    );
    require_keys_eq!(
        *pool_quote.key,
        find_ata(pool.key, &WSOL, &anchor_spl::token::ID),
        EggError::WrongPriceAccount
    );
    let base = token_amount(pool_base, token_program).ok_or(EggError::PriceUnavailable)?;
    let quote =
        token_amount(pool_quote, &anchor_spl::token::ID).ok_or(EggError::PriceUnavailable)?;
    let price = pool_price(&pool.try_borrow_data()?, base, quote);
    Ok(price.ok_or(EggError::PriceUnavailable)?)
}

/// Pyth `PriceUpdateV2`: disc 8 | write_authority 32 | level 1 (1 = Full) | feed_id 32 | price i64 |
/// conf u64 | expo i32 | publish_time i64. The account's address is pinned by the caller.
pub fn sol_usd(ai: &AccountInfo, now: i64) -> Result<(i64, i32)> {
    require_keys_eq!(*ai.owner, PYTH_RECEIVER, EggError::WrongPriceAccount);
    Ok(read_pyth(&ai.try_borrow_data()?, now).ok_or(EggError::PriceUnavailable)?)
}

pub fn read_pyth(d: &[u8], now: i64) -> Option<(i64, i32)> {
    if d.len() < 101 || d[40] != 1 || d[41..73] != PYTH_FEED_ID {
        return None;
    }
    let price = u64_at(d, 73)? as i64;
    let conf = u64_at(d, 81)? as u128;
    let expo = i32::from_le_bytes(d[89..93].try_into().ok()?);
    let at = u64_at(d, 93)? as i64;
    let fresh = at <= now.checked_add(PYTH_MAX_FUTURE)? && now.checked_sub(at)? <= PYTH_MAX_AGE;
    if price <= 0 || !fresh || conf * 10_000 > price as u128 * PYTH_MAX_CONF_BPS {
        return None;
    }
    Some((price, expo))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn five_dollars_on_the_real_curve() {
        // mainnet, Dec 27 2026: 32.634813385 SOL / 986,369,975.595936 ORM virtual, SOL $61.05929609
        let x64 = (32_634_813_385u128 << 64) / 986_369_975_595_936;
        let raw = egg_price(x64, 6_105_929_609, -8).unwrap();
        assert!(
            (2_475_009_000_000..2_475_011_000_000).contains(&raw),
            "{raw}"
        );
        let usd = raw as f64 / 1e9 * (x64 as f64 / 2f64.powi(64)) * 61.05929609;
        assert!((usd - 5.0).abs() < 1e-6, "{usd}");
    }

    #[test]
    fn bad_numbers_give_no_price() {
        let x = 1u128 << 64;
        for (p, s, e) in [(0, 1, -8), (x, 0, -8), (x, -5, -8), (x, 1, 1), (x, 1, -10)] {
            assert_eq!(egg_price(p, s, e), None);
        }
        // $5 at the extremes: overflow refuses instead of wrapping
        assert_eq!(egg_price(1, 1, -9), None);
        assert_eq!(egg_price(u128::MAX, i64::MAX, -8), None);
        assert_eq!(egg_price(x, 100 * 100_000_000, -8), Some(50_000_000));
    }

    #[test]
    fn a_jump_counts_for_ten_percent_a_fall_in_full() {
        let m = 1_000_000u128;
        assert_eq!(guarded(1_050_000, m), Some(1_050_000));
        assert_eq!(guarded(5_000_000, m), Some(1_100_000));
        assert_eq!(guarded(1, m), Some(1));
    }

    #[test]
    fn median_needs_six_records_of_the_last_hour() {
        let mut f = PriceFeed {
            records: [Record::default(); SLOTS],
            head: 0,
            count: 0,
            bump: 0,
        };
        let t0 = 1_000_000;
        assert_eq!((f.median(t0), f.last_ts()), (None, 0));
        for i in 0..5 {
            f.push(t0 + i * 300, 100 + i as u128);
        }
        assert_eq!(f.median(t0 + 1200), None);
        f.push(t0 + 1500, 9_999); // one wild record moves nothing
        assert_eq!(f.median(t0 + 1500), Some(102));
        assert_eq!(f.last_ts(), t0 + 1500);
        assert_eq!(f.median(t0 + 1500 + 3600), None); // all but one too old
        assert_eq!(f.median(t0), None); // records from the future don't count
        for i in 0..40 {
            f.push(t0 + 10_000 + i * 300, 500);
        }
        assert_eq!((f.count, f.median(t0 + 10_000 + 39 * 300)), (16, Some(500)));
    }

    #[test]
    fn pinned_addresses_are_the_real_ones() {
        let (pda, _) = Pubkey::find_program_address(
            &[&0u16.to_le_bytes(), &PYTH_FEED_ID],
            &pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT"),
        );
        assert_eq!(pda, PYTH_SOL_USD);
        assert_eq!(
            curve_address(&pubkey!("KE2Yu2gjNPRh5637F1KicXZZD8wm49a38CYtKErVSNN")),
            pubkey!("B3QxrC5KiQNxpcTQvijRiHoLevL88i6dNCsWiL71Rmgb")
        );
        let (engine, _) = Pubkey::find_program_address(&[b"config"], &crate::ENGINE);
        assert_eq!(engine, crate::ENGINE_CONFIG);
    }
}
