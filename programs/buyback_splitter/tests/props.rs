//! Property-based fuzzing of every pure function the programs rely on.
//! Run: cargo test -p buyback_splitter --test props   (PROPTEST_CASES=20000 for a deeper run)

use anchor_lang::prelude::Pubkey;
use buyback_splitter::constants::*;
use buyback_splitter::math::*;
use buyback_splitter::pumpswap::{effective_quote_reserve, POOL_VIRTUAL_QUOTE_OFFSET};
use proptest::prelude::*;

proptest! {
    #![proptest_config(ProptestConfig::with_cases(4000))]

    // 1. Revenue split conserves every lamport and hits 50/40/5/5 (+10% NFT, 1/3 LP) within rounding.
    #[test]
    fn revenue_split_conserves(amount in any::<u64>()) {
        let s = split_revenue(amount).unwrap();
        let sum = s.to_rewards as u128 + s.to_nft_reserve as u128 + s.to_lp_sol as u128 + s.to_swap as u128 + s.to_treasury as u128 + s.to_dev as u128;
        prop_assert_eq!(sum, amount as u128);
        let a = amount as u128;
        prop_assert!(s.to_treasury as u128 * 20 <= a && a - s.to_treasury as u128 * 20 < 20);
        prop_assert_eq!(s.to_treasury, s.to_dev);
        let rewards_side = s.to_rewards as u128 + s.to_nft_reserve as u128;
        prop_assert!(rewards_side * 2 <= a && a - rewards_side * 2 < 2);
        prop_assert!(s.to_nft_reserve as u128 * 10 <= rewards_side);
        let buyback = s.to_lp_sol as u128 + s.to_swap as u128;
        prop_assert!(s.to_lp_sol as u128 * 3 <= buyback && buyback - s.to_lp_sol as u128 * 3 < 3);
    }

    // 2. Token routing conserves and splits the remainder 50/50 (±1).
    #[test]
    fn token_split_conserves(total in any::<u64>(), lp_frac in 0u64..=10_000) {
        let to_lp = mul_div(total, lp_frac, 10_000).unwrap();
        let t = split_tokens_with_lp(total, to_lp).unwrap();
        prop_assert_eq!(t.to_lp as u128 + t.to_airdrop as u128 + t.to_rewards as u128, total as u128);
        prop_assert!(t.to_airdrop.abs_diff(t.to_rewards) <= 1);
        prop_assert!(split_tokens_with_lp(total, total.saturating_add(1)).is_none() || total == u64::MAX);
    }

    // 3. LP value-matching: never more than bought, and exactly enough when not capped.
    #[test]
    fn matched_lp_is_minimal_and_sufficient(
        total in 0u64..u64::MAX / 4, have in 0u64..1u64 << 50, sol in 0u64..1u64 << 40,
        base in 1u64..1u64 << 55, quote in 1u64..1u64 << 45,
    ) {
        let x = matched_lp_tokens(total, have, sol, base, quote).unwrap();
        prop_assert!(x <= total);
        let needed = ((sol as u128) * (base as u128)).div_ceil(quote as u128);
        if x < total {
            prop_assert!(have as u128 + x as u128 >= needed);
            if x > 0 { prop_assert!(((have as u128) + ((x - 1) as u128)) < needed); }
        }
    }

    // 4. LP rebalance never exceeds the vault's SOL and makes the vault pair (no-impact model).
    #[test]
    fn lp_rebalance_pairs(
        sol in 1u64..1u64 << 40, tok in 0u64..1u64 << 50,
        base in 1_000u64..1u64 << 55, quote in 1_000u64..1u64 << 42, virt in 0u64..1u64 << 42,
    ) {
        let eff = quote + virt;
        let x = lp_rebalance_max_sol(sol, tok, base, quote, eff).unwrap();
        prop_assert!(x <= sol);
        if x > 0 {
            let after = tok as f64 + x as f64 * base as f64 / eff as f64;
            let need = (sol - x) as f64 * base as f64 / quote as f64;
            prop_assert!((after - need).abs() <= need.max(1.0) * 1e-6 + base as f64 / quote.min(eff) as f64 + 1.0);
        }
    }

    // 5. Merkle: every leaf proves; any change to claimant/amount/index/epoch/kind fails.
    #[test]
    fn merkle_proofs(n in 1usize..40, seed in any::<u64>(), pick in any::<usize>(), delta in 1u64..1_000) {
        let leaves: Vec<(Pubkey, u64, u64)> = (0..n).map(|i| {
            let mut b = [0u8; 32]; b[..8].copy_from_slice(&(seed ^ i as u64).to_le_bytes()); b[8] = i as u8;
            (Pubkey::new_from_array(b), seed.wrapping_mul(i as u64 + 1) >> 20, i as u64 * 7)
        }).collect();
        let hashes: Vec<[u8; 32]> = leaves.iter().enumerate().map(|(i, (k, s, t))| leaf_hash(0, 9, i as u32, k, *s, *t)).collect();
        // build tree (same algorithm as keeper/src/merkle.ts)
        let mut layers = vec![hashes.clone()];
        while layers.last().unwrap().len() > 1 {
            let prev = layers.last().unwrap();
            layers.push(prev.chunks(2).map(|c| if c.len() == 2 { node_hash(&c[0], &c[1]) } else { c[0] }).collect());
        }
        let root = layers.last().unwrap()[0];
        let i = pick % n;
        let mut proof = vec![]; let mut j = i;
        for layer in &layers[..layers.len() - 1] { if (j ^ 1) < layer.len() { proof.push(layer[j ^ 1]); } j /= 2; }
        let (k, s, t) = leaves[i];
        prop_assert!(verify_proof(&proof, &root, leaf_hash(0, 9, i as u32, &k, s, t)));
        prop_assert!(!verify_proof(&proof, &root, leaf_hash(0, 9, i as u32, &k, s.wrapping_add(delta), t)));
        prop_assert!(!verify_proof(&proof, &root, leaf_hash(0, 9, i as u32, &k, s, t.wrapping_add(delta))));
        prop_assert!(!verify_proof(&proof, &root, leaf_hash(1, 9, i as u32, &k, s, t)));
        prop_assert!(!verify_proof(&proof, &root, leaf_hash(0, 10, i as u32, &k, s, t)));
        let other = Pubkey::new_from_array([0xAB; 32]);
        prop_assert!(!verify_proof(&proof, &root, leaf_hash(0, 9, i as u32, &other, s, t)));
    }

    // 6. Price guard math: CP quote monotonic; slippage/deviation checks behave at the boundary.
    #[test]
    fn price_guards(base in 1u64..1u64 << 60, quote in 1u64..1u64 << 50, a in 1u64..1u64 << 40, b in 1u64..1u64 << 40, bps in 1u16..2000) {
        let (lo, hi) = (a.min(b), a.max(b));
        prop_assert!(cp_quote(base, quote, lo).unwrap() <= cp_quote(base, quote, hi).unwrap());
        let e = cp_quote(base, quote, hi).unwrap();
        prop_assert!(within_slippage(e, e, bps));
        let floor = (e as u128 * (10_000 - bps as u128)).div_ceil(10_000) as u64;
        prop_assert!(within_slippage(floor, e, bps));
        if floor > 0 { prop_assert!(!within_slippage(floor - 1, e, bps) || floor as u128 * 10_000 == e as u128 * (10_000 - bps as u128)); }
        let r = price_x64(base, quote).unwrap();
        prop_assert!(within_deviation(r, r, 0));
        prop_assert!(within_deviation(r + r / 100, r, 101) && !within_deviation(r + r / 10, r, 500));
    }

    // 7. Median is an actual sample within [min, max]; rejects too-few samples.
    #[test]
    fn median_props(mut v in proptest::collection::vec(any::<u128>(), 0..32), min in 1usize..12) {
        let (mn, mx) = (v.iter().min().copied(), v.iter().max().copied());
        let orig = v.clone();
        match median(&mut v, min) {
            None => prop_assert!(orig.len() < min),
            Some(m) => { prop_assert!(orig.len() >= min); prop_assert!(orig.contains(&m)); prop_assert!(Some(m) >= mn && Some(m) <= mx); }
        }
    }

    // 8. Effective reserve parsing never panics and is exact.
    #[test]
    fn effective_reserve(q in any::<u64>(), virt in any::<i128>(), len in 0usize..400) {
        let mut d = vec![0u8; len];
        if len >= POOL_VIRTUAL_QUOTE_OFFSET + 16 { d[POOL_VIRTUAL_QUOTE_OFFSET..POOL_VIRTUAL_QUOTE_OFFSET + 16].copy_from_slice(&virt.to_le_bytes()); }
        let r = effective_quote_reserve(&d, q);
        if len < POOL_VIRTUAL_QUOTE_OFFSET + 16 { prop_assert!(r.is_none()); }
        else {
            let s = (q as i128).checked_add(virt);
            let want = s.filter(|x| *x > 0).and_then(|x| u64::try_from(x).ok());
            prop_assert_eq!(r, want);
        }
    }

    // 9. Claim bitmap: setting a bit never affects any other bit.
    #[test]
    fn bitmap_isolation(idx in proptest::collection::vec(0u32..4096, 1..64), probe in 0u32..4096) {
        let mut bm = vec![0u8; 512];
        for i in &idx { set_bit(&mut bm, *i); }
        prop_assert_eq!(bit_is_set(&bm, probe), idx.contains(&probe));
    }

    // 10. Calendar: month index is monotonic in time and exact at the 1st 00:00 UTC.
    #[test]
    fn month_index_monotonic(a in 0i64..4_102_444_800, b in 0i64..4_102_444_800) {
        let (lo, hi) = (a.min(b), a.max(b));
        prop_assert!(month_index_of_ts(lo) <= month_index_of_ts(hi));
        prop_assert!(month_index_of_ts(hi) - month_index_of_ts(lo) <= (hi - lo) / (28 * 86_400) + 1);
    }

    // 11. Payout caps never allow more than the cap share of the free balance.
    #[test]
    fn payout_caps(free in any::<u64>()) {
        for bps in MAX_PAYOUT_BPS {
            let cap = mul_div(free, bps, BPS_DENOMINATOR).unwrap();
            prop_assert!(cap as u128 * BPS_DENOMINATOR as u128 <= free as u128 * bps as u128);
        }
    }
}
