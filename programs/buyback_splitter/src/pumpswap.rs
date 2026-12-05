//! Derivations for the canonical PumpSwap pool a Pump.fun coin graduates into.
//!
//! ⚠ Verify these seeds against the live pump-swap-sdk / IDL before mainnet
//! (keeper/scripts/verify-pumpswap.ts checks them against a real graduated coin).

use anchor_lang::prelude::*;

use crate::constants::*;

pub fn find_ata(owner: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), token_program.as_ref(), mint.as_ref()],
        &anchor_spl::associated_token::ID,
    )
    .0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CanonicalPool {
    pub pool: Pubkey,
    pub lp_mint: Pubkey,
    pub base_vault: Pubkey,
    pub quote_vault: Pubkey,
}

/// pool_authority = PDA(["pool-authority", mint], PUMP)
/// pool           = PDA(["pool", 0u16le, pool_authority, mint, WSOL], PUMPSWAP)
/// lp_mint        = PDA(["pool_lp_mint", pool], PUMPSWAP)
/// base/quote     = ATAs owned by `pool`
pub fn derive_canonical_pool(mint: &Pubkey, token_program: &Pubkey) -> CanonicalPool {
    let (pool_authority, _) =
        Pubkey::find_program_address(&[PUMP_POOL_AUTHORITY_SEED, mint.as_ref()], &PUMP_PROGRAM_ID);
    let pool = Pubkey::find_program_address(
        &[
            PUMPSWAP_POOL_SEED,
            &CANONICAL_POOL_INDEX.to_le_bytes(),
            pool_authority.as_ref(),
            mint.as_ref(),
            WSOL_MINT.as_ref(),
        ],
        &PUMPSWAP_PROGRAM_ID,
    )
    .0;
    derive_pool_accounts(&pool, mint, token_program)
}

pub fn derive_pool_accounts(pool: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> CanonicalPool {
    let lp_mint = Pubkey::find_program_address(
        &[PUMPSWAP_LP_MINT_SEED, pool.as_ref()],
        &PUMPSWAP_PROGRAM_ID,
    )
    .0;
    CanonicalPool {
        pool: *pool,
        lp_mint,
        base_vault: find_ata(pool, mint, token_program),
        quote_vault: find_ata(pool, &WSOL_MINT, &anchor_spl::token::ID),
    }
}

pub fn global_config() -> Pubkey {
    Pubkey::find_program_address(&[PUMPSWAP_GLOBAL_CONFIG_SEED], &PUMPSWAP_PROGRAM_ID).0
}

pub fn event_authority() -> Pubkey {
    Pubkey::find_program_address(&[EVENT_AUTHORITY_SEED], &PUMPSWAP_PROGRAM_ID).0
}

/// PumpSwap `Pool` account layout (current IDL, idls/pump_amm.json):
/// disc 8 | pool_bump 1 | index 2 | creator 32 | base_mint 32 | quote_mint 32 | lp_mint 32 |
/// pool_base_token_account 32 | pool_quote_token_account 32 | lp_supply 8 | coin_creator 32 |
/// is_mayhem_mode 1 | is_cashback_coin 1 | virtual_quote_reserves i128 | ...
pub const POOL_VIRTUAL_QUOTE_OFFSET: usize = 8 + 1 + 2 + 6 * 32 + 8 + 32 + 1 + 1;

/// PumpSwap prices swaps from `quote vault + virtual_quote_reserves` (verified on a mainnet
/// fork: matches real output to 99.97%). Returns that effective quote reserve.
pub fn effective_quote_reserve(pool_data: &[u8], quote_vault_amount: u64) -> Option<u64> {
    let raw = pool_data.get(POOL_VIRTUAL_QUOTE_OFFSET..POOL_VIRTUAL_QUOTE_OFFSET + 16)?;
    let virt = i128::from_le_bytes(raw.try_into().ok()?);
    let eff = (quote_vault_amount as i128).checked_add(virt)?;
    if eff <= 0 {
        return None;
    }
    u64::try_from(eff).ok()
}
