//! Pure, side-effect-free math shared by the instructions. Unit-tested below and
//! mirrored byte-for-byte by the off-chain keeper (keeper/src/merkle.ts).

use anchor_lang::prelude::Pubkey;
use solana_sha256_hasher::hashv;

use crate::constants::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RevenueSplit {
    pub to_rewards: u64,
    pub to_nft_reserve: u64,
    pub to_lp_sol: u64,
    pub to_swap: u64,
    pub to_treasury: u64,
    pub to_dev: u64,
}

/// Splits distributable revenue lamports:
///   50% rewards  (of which 10% → NFT reserve)
///   40% buyback  (1/3 → LP SOL, 2/3 → swap) — also absorbs rounding dust
///    5% governance treasury
///    5% dev (monthly release)
/// The six outputs always sum exactly to `amount`.
pub fn split_revenue(amount: u64) -> Option<RevenueSplit> {
    let rewards_side = mul_div(amount, REWARDS_BPS, BPS_DENOMINATOR)?;
    let to_treasury = mul_div(amount, TREASURY_BPS, BPS_DENOMINATOR)?;
    let to_dev = mul_div(amount, DEV_BPS, BPS_DENOMINATOR)?;
    let buyback_side = amount
        .checked_sub(rewards_side)?
        .checked_sub(to_treasury)?
        .checked_sub(to_dev)?;
    let to_nft_reserve = mul_div(rewards_side, NFT_RESERVE_BPS, BPS_DENOMINATOR)?;
    let to_rewards = rewards_side.checked_sub(to_nft_reserve)?;
    let to_lp_sol = mul_div(buyback_side, LP_SOL_NUMERATOR, LP_SOL_DENOMINATOR)?;
    let to_swap = buyback_side.checked_sub(to_lp_sol)?;
    Some(RevenueSplit {
        to_rewards,
        to_nft_reserve,
        to_lp_sol,
        to_swap,
        to_treasury,
        to_dev,
    })
}

/// Calendar month counter (year*12 + month-1) in UTC — Hinnant's civil-from-days.
pub fn month_index_of_ts(ts: i64) -> i64 {
    let z = ts.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    y * 12 + (m - 1)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenSplit {
    pub to_lp: u64,
    pub to_rewards: u64,
    pub to_airdrop: u64,
}

/// Bought tokens: 50% → LP, then the remainder 50/50 → daily airdrop / weekly rewards.
pub fn split_tokens(amount: u64) -> Option<TokenSplit> {
    let to_lp = mul_div(amount, LP_TOKEN_BPS, BPS_DENOMINATOR)?;
    let rest = amount.checked_sub(to_lp)?;
    let to_airdrop = mul_div(rest, AIRDROP_TOKEN_BPS, BPS_DENOMINATOR)?;
    let to_rewards = rest.checked_sub(to_airdrop)?;
    Some(TokenSplit {
        to_lp,
        to_rewards,
        to_airdrop,
    })
}

/// Tokens the LP vault still needs so that its SOL (`lp_sol`) and tokens (`lp_have`)
/// pair exactly at the pool ratio base_reserve / quote_reserve. Capped at `total`.
/// Zero if the vault already holds enough tokens.
pub fn matched_lp_tokens(
    total: u64,
    lp_have: u64,
    lp_sol: u64,
    base_reserve: u64,
    quote_reserve: u64,
) -> Option<u64> {
    if quote_reserve == 0 {
        return None;
    }
    let needed = ((lp_sol as u128) * (base_reserve as u128)).div_ceil(quote_reserve as u128);
    let deficit = needed.saturating_sub(lp_have as u128);
    Some(deficit.min(total as u128) as u64)
}

/// Max SOL the LP vault may swap so that, at swap price B/Qe (PumpSwap's effective
/// reserves) and deposit ratio B/Q (real vaults), the rest of its SOL and all its
/// tokens pair exactly:  T + x·B/Qe = (S − x)·B/Q  ⇒  x = (S − T·Q/B) · Qe / (Q + Qe).
/// Computed in lamports so no intermediate can overflow (found by property fuzzing:
/// the earlier B·S·Qe form overflowed u128 for large pools). Zero if not SOL-heavy.
pub fn lp_rebalance_max_sol(
    lp_sol: u64,
    lp_tokens: u64,
    base: u64,
    quote: u64,
    eff_quote: u64,
) -> Option<u64> {
    if base == 0 {
        return Some(0);
    }
    // SOL needed to pair with the tokens already held, at the deposit ratio (rounded up).
    let sol_for_tokens = ((lp_tokens as u128) * (quote as u128)).div_ceil(base as u128);
    if sol_for_tokens >= lp_sol as u128 {
        return Some(0);
    }
    let surplus = lp_sol as u128 - sol_for_tokens; // ≤ u64::MAX
    let den = (quote as u128).checked_add(eff_quote as u128)?;
    if den == 0 {
        return Some(0);
    }
    u64::try_from(surplus * eff_quote as u128 / den).ok()
}

/// `to_lp` to the LP vault, the remainder 50/50 → daily airdrop / weekly rewards.
pub fn split_tokens_with_lp(total: u64, to_lp: u64) -> Option<TokenSplit> {
    let rest = total.checked_sub(to_lp)?;
    let to_airdrop = mul_div(rest, AIRDROP_TOKEN_BPS, BPS_DENOMINATOR)?;
    let to_rewards = rest.checked_sub(to_airdrop)?;
    Some(TokenSplit {
        to_lp,
        to_rewards,
        to_airdrop,
    })
}

pub fn mul_div(a: u64, b: u64, c: u64) -> Option<u64> {
    if c == 0 {
        return None;
    }
    let r = (a as u128).checked_mul(b as u128)? / (c as u128);
    u64::try_from(r).ok()
}

/// Fee-less constant-product quote: base tokens out for `quote_in` lamports.
pub fn cp_quote(base_reserve: u64, quote_reserve: u64, quote_in: u64) -> Option<u64> {
    let num = (base_reserve as u128).checked_mul(quote_in as u128)?;
    let den = (quote_reserve as u128).checked_add(quote_in as u128)?;
    if den == 0 {
        return None;
    }
    u64::try_from(num / den).ok()
}

/// Price as Q64.64 quote-per-base.
pub fn price_x64(base: u64, quote: u64) -> Option<u128> {
    if base == 0 {
        return None;
    }
    ((quote as u128) << 64).checked_div(base as u128)
}

/// Median of `v` (sorted in place); None if fewer than `min_len` values.
pub fn median(v: &mut [u128], min_len: usize) -> Option<u128> {
    if v.len() < min_len || v.is_empty() {
        return None;
    }
    v.sort_unstable();
    Some(v[v.len() / 2])
}

/// True if `spot` is within `max_bps` of `reference`.
pub fn within_deviation(spot: u128, reference: u128, max_bps: u64) -> bool {
    let diff = spot.abs_diff(reference);
    // diff / reference <= max_bps / 10_000, without overflow: compare diff*10_000 vs reference*max_bps
    match (
        diff.checked_mul(BPS_DENOMINATOR as u128),
        reference.checked_mul(max_bps as u128),
    ) {
        (Some(l), Some(r)) => l <= r,
        _ => false,
    }
}

/// True if `actual` is no worse than `expected` minus `slippage_bps`.
pub fn within_slippage(actual: u64, expected: u64, slippage_bps: u16) -> bool {
    let lhs = (actual as u128) * (BPS_DENOMINATOR as u128);
    let rhs = (expected as u128) * ((BPS_DENOMINATOR - slippage_bps as u64) as u128);
    lhs >= rhs
}

// ─────────────────────────────────────────────────────────────────────────────
// Merkle tree (sha256, sorted pairs, domain-separated leaves/nodes)
// ─────────────────────────────────────────────────────────────────────────────

const LEAF_PREFIX: &[u8] = &[0x00];
const NODE_PREFIX: &[u8] = &[0x01];

/// leaf = sha256(0x00 ‖ kind:u8 ‖ epoch:u64le ‖ index:u32le ‖ claimant:32 ‖ sol:u64le ‖ tokens:u64le)
pub fn leaf_hash(
    kind: u8,
    epoch: u64,
    index: u32,
    claimant: &Pubkey,
    sol_amount: u64,
    token_amount: u64,
) -> [u8; 32] {
    hashv(&[
        LEAF_PREFIX,
        &[kind],
        &epoch.to_le_bytes(),
        &index.to_le_bytes(),
        claimant.as_ref(),
        &sol_amount.to_le_bytes(),
        &token_amount.to_le_bytes(),
    ])
    .to_bytes()
}

pub fn node_hash(a: &[u8; 32], b: &[u8; 32]) -> [u8; 32] {
    let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
    hashv(&[NODE_PREFIX, lo, hi]).to_bytes()
}

pub fn verify_proof(proof: &[[u8; 32]], root: &[u8; 32], leaf: [u8; 32]) -> bool {
    let computed = proof.iter().fold(leaf, |acc, p| node_hash(&acc, p));
    &computed == root
}

// ─────────────────────────────────────────────────────────────────────────────
// Claim bitmap
// ─────────────────────────────────────────────────────────────────────────────

pub fn bit_is_set(bitmap: &[u8], index: u32) -> bool {
    bitmap[(index / 8) as usize] & (1u8 << (index % 8)) != 0
}

pub fn set_bit(bitmap: &mut [u8], index: u32) {
    bitmap[(index / 8) as usize] |= 1u8 << (index % 8);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn revenue_split_matches_spec_and_conserves() {
        // 50 / 40 / 5 / 5 on 30 SOL
        let s = split_revenue(30_000_000_000).unwrap();
        assert_eq!(s.to_rewards, 13_500_000_000); // 90% of 15 SOL
        assert_eq!(s.to_nft_reserve, 1_500_000_000); // 10% of 15 SOL
        assert_eq!(s.to_swap, 8_000_000_000); // 2/3 of 12 SOL
        assert_eq!(s.to_lp_sol, 4_000_000_000); // 1/3 of 12 SOL
        assert_eq!(s.to_treasury, 1_500_000_000); // 5%
        assert_eq!(s.to_dev, 1_500_000_000); // 5%
        for amt in [0u64, 1, 2, 3, 7, 19, 999, 1_234_567_891, u64::MAX / 3] {
            let s = split_revenue(amt).unwrap();
            assert_eq!(
                s.to_rewards as u128
                    + s.to_nft_reserve as u128
                    + s.to_lp_sol as u128
                    + s.to_swap as u128
                    + s.to_treasury as u128
                    + s.to_dev as u128,
                amt as u128
            );
        }
    }

    #[test]
    fn month_index() {
        assert_eq!(month_index_of_ts(0), 1970 * 12);
        assert_eq!(month_index_of_ts(1_796_083_200), 2026 * 12 + 11); // 2026-12-01 00:00
        assert_eq!(month_index_of_ts(1_796_083_199), 2026 * 12 + 10); // 2026-11-30 23:59:59
        assert_eq!(month_index_of_ts(1_798_761_600), 2027 * 12); // 2027-01-01
    }

    #[test]
    fn nft_share_is_point_two_percent_each() {
        let s = split_revenue(20_000_000_000).unwrap();
        let rewards_sol = s.to_rewards + s.to_nft_reserve;
        let per_nft = s.to_nft_reserve / NFT_COUNT as u64;
        assert_eq!(per_nft * 1000, rewards_sol * 2); // 0.2%
    }

    #[test]
    fn token_split_matches_spec_and_conserves() {
        let t = split_tokens(1_000).unwrap();
        assert_eq!((t.to_lp, t.to_airdrop, t.to_rewards), (500, 250, 250));
        for amt in [0u64, 1, 3, 1_000_001, u64::MAX] {
            let t = split_tokens(amt).unwrap();
            assert_eq!(
                t.to_lp as u128 + t.to_airdrop as u128 + t.to_rewards as u128,
                amt as u128
            );
        }
    }

    #[test]
    fn lp_tokens_match_lp_sol_at_pool_ratio() {
        // Pool: 1_000_000 tokens / 100 SOL-units → 10_000 tokens per unit.
        // LP vault holds 3 units of SOL and no tokens → needs 30_000 tokens.
        assert_eq!(
            matched_lp_tokens(100_000, 0, 3, 1_000_000, 100),
            Some(30_000)
        );
        // Already holds 10_000 → needs 20_000 more.
        assert_eq!(
            matched_lp_tokens(100_000, 10_000, 3, 1_000_000, 100),
            Some(20_000)
        );
        // Holds more than enough → 0 to LP, everything to airdrop/rewards.
        assert_eq!(
            matched_lp_tokens(100_000, 50_000, 3, 1_000_000, 100),
            Some(0)
        );
        // Not enough bought → everything goes to LP.
        assert_eq!(matched_lp_tokens(5_000, 0, 3, 1_000_000, 100), Some(5_000));
        let s = split_tokens_with_lp(100_000, 30_000).unwrap();
        assert_eq!(
            (s.to_lp, s.to_airdrop, s.to_rewards),
            (30_000, 35_000, 35_000)
        );
    }

    #[test]
    fn cp_quote_and_slippage() {
        // 1_000_000 tokens / 100 SOL pool, buy with 1 SOL → ~9_900 tokens
        let out = cp_quote(1_000_000, 100, 1).unwrap();
        assert_eq!(out, 9_900);
        assert!(within_slippage(9_900, 9_900, 100));
        assert!(within_slippage(9_801, 9_900, 100));
        assert!(!within_slippage(9_800, 9_900, 100));
    }

    #[test]
    fn merkle_roundtrip() {
        let a = Pubkey::new_from_array([1; 32]);
        let b = Pubkey::new_from_array([2; 32]);
        let c = Pubkey::new_from_array([3; 32]);
        let l0 = leaf_hash(0, 1, 0, &a, 10, 20);
        let l1 = leaf_hash(0, 1, 1, &b, 30, 40);
        let l2 = leaf_hash(0, 1, 2, &c, 50, 60);
        let n01 = node_hash(&l0, &l1);
        let root = node_hash(&n01, &l2); // odd leaf promoted
        assert!(verify_proof(&[l1, l2], &root, l0));
        assert!(verify_proof(&[l0, l2], &root, l1));
        assert!(verify_proof(&[n01], &root, l2));
        assert!(!verify_proof(
            &[l1, l2],
            &root,
            leaf_hash(0, 1, 0, &a, 11, 20)
        ));
        // Different epoch must not verify (domain separation)
        assert!(!verify_proof(
            &[l1, l2],
            &root,
            leaf_hash(0, 2, 0, &a, 10, 20)
        ));
    }

    /// Cross-language vector — keeper/src/merkle.test.ts asserts the same hex.
    #[test]
    fn merkle_cross_language_vector() {
        let a = Pubkey::new_from_array([7; 32]);
        let leaf = leaf_hash(KIND_WEEKLY, 42, 3, &a, 1_000_000_000, 5_000_000);
        assert_eq!(
            hex(&leaf),
            "1688af14d0deee910276de5a05fd93e5ad5793187c21f1da6c4324c2fd19f7ad"
        );
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{:02x}", x)).collect()
    }

    #[test]
    fn distribution_bitmap_offset_matches_keeper() {
        // keeper/scripts/push-claims.ts hard-codes this offset.
        assert_eq!(crate::state::Distribution::BITMAP_OFFSET, 242);
    }

    #[test]
    fn treasury_lock_address_is_the_canonical_pda() {
        let (pda, _) = Pubkey::find_program_address(
            &[
                b"timelock",
                TREASURY_CREATOR.as_ref(),
                &TREASURY_LOCK_SEED.to_le_bytes(),
            ],
            &TOKEN_LOCKS_PROGRAM_ID,
        );
        assert_eq!(pda, TREASURY_LOCK_ADDRESS);
    }

    #[test]
    fn pumpswap_effective_quote_reserve() {
        use crate::pumpswap::{effective_quote_reserve, POOL_VIRTUAL_QUOTE_OFFSET};
        assert_eq!(POOL_VIRTUAL_QUOTE_OFFSET, 245);
        let mut data = vec![0u8; 300];
        data[245..261].copy_from_slice(&17_556_949_833i128.to_le_bytes());
        assert_eq!(
            effective_quote_reserve(&data, 7_280_293_485),
            Some(24_837_243_318)
        );
        data[245..261].copy_from_slice(&(-8_000_000_000i128).to_le_bytes());
        assert_eq!(effective_quote_reserve(&data, 7_280_293_485), None);
        assert_eq!(effective_quote_reserve(&data[..250], 1), None);
    }

    #[test]
    fn lp_rebalance_pairs_exactly() {
        // Pool: 1e9 tokens, 10 SOL real, 34 SOL effective (virtual 24): swaps are pricier than deposits.
        let (b, q, qe) = (1_000_000_000u64, 10_000_000_000u64, 34_000_000_000u64);
        let (s, t) = (1_333_333_333u64, 10_000_000u64);
        let x = lp_rebalance_max_sol(s, t, b, q, qe).unwrap();
        let tokens_after = t as f64 + x as f64 * b as f64 / qe as f64;
        let tokens_needed = (s - x) as f64 * b as f64 / q as f64;
        assert!((tokens_after - tokens_needed).abs() / tokens_needed < 1e-6);
        // Token-heavy vault → nothing to swap
        assert_eq!(
            lp_rebalance_max_sol(1_000, 1_000_000_000, b, q, qe),
            Some(0)
        );
    }

    #[test]
    fn oracle_math() {
        let p = price_x64(1_000_000, 50).unwrap();
        assert_eq!(p, (50u128 << 64) / 1_000_000);
        let mut v = vec![5u128, 1, 9, 3, 7];
        assert_eq!(median(&mut v, 5), Some(5));
        assert_eq!(median(&mut [1u128, 2], 3), None);
        assert!(within_deviation(105, 100, 500));
        assert!(!within_deviation(106, 100, 500));
        assert!(within_deviation(95, 100, 500));
        assert!(!within_deviation(94, 100, 500));
    }

    #[test]
    fn bitmap() {
        let mut bm = vec![0u8; 3];
        assert!(!bit_is_set(&bm, 17));
        set_bit(&mut bm, 17);
        assert!(bit_is_set(&bm, 17));
        assert!(!bit_is_set(&bm, 16));
    }
}
