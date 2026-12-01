//! Calendar math for "release on the 1st of every month (00:00 UTC)".
//! Uses Howard Hinnant's days↔civil algorithms (proleptic Gregorian, exact).

pub const SECONDS_PER_DAY: i64 = 86_400;

/// Days since 1970-01-01 → (year, month 1..=12, day 1..=31).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097); // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// (year, month, day) → days since 1970-01-01.
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = m as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Absolute month counter: year*12 + (month-1).
pub fn month_index_of_ts(ts: i64) -> i64 {
    let (y, m, _) = civil_from_days(ts.div_euclid(SECONDS_PER_DAY));
    y * 12 + (m as i64 - 1)
}

pub fn month_index(year: u16, month: u8) -> i64 {
    year as i64 * 12 + (month as i64 - 1)
}

/// Unix timestamp of 00:00 UTC on the 1st of the given absolute month index.
pub fn first_of_month_ts(month_idx: i64) -> i64 {
    let y = month_idx.div_euclid(12);
    let m = month_idx.rem_euclid(12) as u32 + 1;
    days_from_civil(y, m, 1) * SECONDS_PER_DAY
}

/// How many monthly tranches have unlocked at `now`, for a schedule whose first
/// tranche unlocks on the 1st of `start_month_idx` and that has `num_months` tranches.
pub fn unlocked_tranches(now: i64, start_month_idx: i64, num_months: u16) -> u16 {
    let elapsed = month_index_of_ts(now) - start_month_idx + 1;
    elapsed.clamp(0, num_months as i64) as u16
}

/// Cumulative vested amount after `k` of `n` tranches (last tranche absorbs rounding).
pub fn vested_amount(total: u64, k: u16, n: u16) -> u64 {
    if n == 0 || k >= n {
        return total;
    }
    ((total as u128 * k as u128) / n as u128) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        // 2026-12-01 00:00:00 UTC = 1796083200
        assert_eq!(civil_from_days(1_796_083_200 / SECONDS_PER_DAY), (2026, 12, 1));
        assert_eq!(first_of_month_ts(month_index(2026, 12)), 1_796_083_200);
        // leap day
        let d = days_from_civil(2028, 2, 29);
        assert_eq!(civil_from_days(d), (2028, 2, 29));
        assert_eq!(civil_from_days(d + 1), (2028, 3, 1));
    }

    #[test]
    fn roundtrip_many_days() {
        for z in -50_000..200_000i64 {
            let (y, m, d) = civil_from_days(z);
            assert_eq!(days_from_civil(y, m, d), z);
        }
    }

    #[test]
    fn tranches_unlock_exactly_on_the_first() {
        let start = month_index(2027, 1); // first release 2027-01-01
        let jan1 = first_of_month_ts(start);
        assert_eq!(unlocked_tranches(jan1 - 1, start, 12), 0);
        assert_eq!(unlocked_tranches(jan1, start, 12), 1);
        assert_eq!(unlocked_tranches(first_of_month_ts(start + 1) - 1, start, 12), 1);
        assert_eq!(unlocked_tranches(first_of_month_ts(start + 1), start, 12), 2);
        // Feb (28 days) → Mar boundary
        assert_eq!(unlocked_tranches(first_of_month_ts(start + 2), start, 12), 3);
        assert_eq!(unlocked_tranches(first_of_month_ts(start + 40), start, 12), 12);
    }

    #[test]
    fn vested_amounts_sum_to_total() {
        assert_eq!(vested_amount(1_000, 0, 3), 0);
        assert_eq!(vested_amount(1_000, 1, 3), 333);
        assert_eq!(vested_amount(1_000, 2, 3), 666);
        assert_eq!(vested_amount(1_000, 3, 3), 1_000);
        assert_eq!(vested_amount(u64::MAX, 7, 24), ((u64::MAX as u128 * 7) / 24) as u64);
    }
}
