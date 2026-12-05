use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::Instruction, program::invoke_signed};
use anchor_lang::system_program;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, SyncNative, Token};
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface::{self, Burn, Mint, TokenAccount, TokenInterface};

use crate::constants::*;
use crate::error::TokenomicsError;
use crate::instructions::revenue::spendable;
use crate::pumpswap;
use crate::state::*;

/// Post-graduation: pair LP-vault SOL + tokens into the canonical PumpSwap pool,
/// then burn 100% of the LP tokens received so the liquidity is locked forever.
#[derive(Accounts)]
pub struct DepositLpAndBurn<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        has_one = keeper @ TokenomicsError::Unauthorized,
        has_one = token_mint,
        has_one = pool @ TokenomicsError::InvalidPoolAccount,
        has_one = lp_mint @ TokenomicsError::InvalidPoolAccount,
        constraint = config.graduated @ TokenomicsError::NotGraduated,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub keeper: Signer<'info>,
    /// CHECK: instructions sysvar (address-checked).
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,

    #[account(mut, seeds = [LP_SEED], bump = config.bumps.lp)]
    pub lp_vault: SystemAccount<'info>,

    #[account(
        mut,
        associated_token::mint = token_mint,
        associated_token::authority = lp_vault,
        associated_token::token_program = token_program,
    )]
    pub lp_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init_if_needed,
        payer = keeper,
        associated_token::mint = wsol_mint,
        associated_token::authority = lp_vault,
        associated_token::token_program = spl_token_program,
    )]
    pub lp_wsol: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        init_if_needed,
        payer = keeper,
        associated_token::mint = lp_mint,
        associated_token::authority = lp_vault,
        associated_token::token_program = lp_token_program,
    )]
    pub lp_pool_tokens: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(seeds = [ORACLE_SEED], bump = oracle.bump)]
    pub oracle: Box<Account<'info, PriceOracle>>,
    /// CHECK: canonical pool, pinned in config at graduation.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: PumpSwap global config PDA, verified in handler.
    pub global_config: UncheckedAccount<'info>,
    pub token_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = WSOL_MINT)]
    pub wsol_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, mint::token_program = lp_token_program)]
    pub lp_mint: Box<InterfaceAccount<'info, Mint>>,
    /// CHECK: pinned in config.
    #[account(mut, address = config.pool_base_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_base_vault: UncheckedAccount<'info>,
    /// CHECK: pinned in config.
    #[account(mut, address = config.pool_quote_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_quote_vault: UncheckedAccount<'info>,
    /// CHECK: PumpSwap event authority PDA, verified in handler.
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: address-checked.
    #[account(address = PUMPSWAP_PROGRAM_ID)]
    pub pumpswap_program: UncheckedAccount<'info>,

    #[account(address = config.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub spl_token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
    /// Program owning the PumpSwap LP mint (Token-2022 today; kept generic).
    pub lp_token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn deposit_lp_and_burn<'info>(
    ctx: Context<'info, DepositLpAndBurn<'info>>,
    lp_token_amount_out: u64,
    max_base_amount_in: u64,
    max_quote_amount_in: u64,
) -> Result<()> {
    crate::instructions::buyback::require_sole_instruction(
        &ctx.accounts.instructions_sysvar.to_account_info(),
    )?;
    let a = &mut *ctx.accounts;
    require!(lp_token_amount_out > 0, TokenomicsError::InvalidParam);
    require_keys_eq!(
        a.global_config.key(),
        pumpswap::global_config(),
        TokenomicsError::InvalidPoolAccount
    );
    require_keys_eq!(
        a.event_authority.key(),
        pumpswap::event_authority(),
        TokenomicsError::InvalidPoolAccount
    );

    // Oracle guard: deposit only when the pool price is near its 30-minute median.
    {
        let amount_of = |ai: &AccountInfo| -> Result<u64> {
            let d = ai.try_borrow_data()?;
            require!(d.len() >= 72, TokenomicsError::InvalidPoolAccount);
            Ok(u64::from_le_bytes(d[64..72].try_into().unwrap()))
        };
        require_keys_eq!(
            *a.pool.owner,
            PUMPSWAP_PROGRAM_ID,
            TokenomicsError::InvalidPoolAccount
        );
        let base = amount_of(&a.pool_base_vault.to_account_info())?;
        let quote = amount_of(&a.pool_quote_vault.to_account_info())?;
        let eff = pumpswap::effective_quote_reserve(&a.pool.try_borrow_data()?, quote)
            .ok_or(TokenomicsError::InvalidPoolAccount)?;
        crate::instructions::oracle::check_oracle(
            &a.oracle,
            crate::math::price_x64(base, eff).ok_or(TokenomicsError::InvalidPoolAccount)?,
        )?;
    }
    let bump = a.config.bumps.lp;
    let signer: &[&[&[u8]]] = &[&[LP_SEED, &[bump]]];
    let vault_ai = a.lp_vault.to_account_info();

    // ── Top up the wSOL ATA to `max_quote_amount_in` from vault SOL ──
    let wrap = max_quote_amount_in
        .saturating_sub(a.lp_wsol.amount)
        .min(spendable(&vault_ai)?);
    if wrap > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                system_program::ID,
                system_program::Transfer {
                    from: vault_ai.clone(),
                    to: a.lp_wsol.to_account_info(),
                },
                signer,
            ),
            wrap,
        )?;
        token::sync_native(CpiContext::new(
            token::ID,
            SyncNative {
                account: a.lp_wsol.to_account_info(),
            },
        ))?;
        a.lp_wsol.reload()?;
    }
    let max_quote = max_quote_amount_in.min(a.lp_wsol.amount);
    let max_base = max_base_amount_in.min(a.lp_token.amount);
    require!(
        max_quote > 0 && max_base > 0,
        TokenomicsError::InsufficientFunds
    );

    let pre_base = a.lp_token.amount;
    let pre_quote = a.lp_wsol.amount;
    let pre_lp = a.lp_pool_tokens.amount;
    let pre_lamports = vault_ai.lamports();

    // ── PumpSwap `deposit` CPI ──
    // data: [disc:8][lp_token_amount_out:u64][max_base_amount_in:u64][max_quote_amount_in:u64]
    // ⚠ Account order follows the PumpSwap IDL as of this writing. Re-check with
    //   `anchor idl fetch pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA` before mainnet.
    let mut data = Vec::with_capacity(32);
    data.extend_from_slice(&PUMPSWAP_DEPOSIT_DISCRIMINATOR);
    data.extend_from_slice(&lp_token_amount_out.to_le_bytes());
    data.extend_from_slice(&max_base.to_le_bytes());
    data.extend_from_slice(&max_quote.to_le_bytes());

    // Accounts PumpSwap may require beyond its published IDL (it has added trailing accounts
    // before) are passed through from `remaining_accounts`, so a PumpSwap upgrade can't strand the
    // LP vault once this program is frozen. They are never signers: only the LP vault signs.
    let extra: Vec<AccountInfo<'info>> = ctx.remaining_accounts.to_vec();
    let mut infos: Vec<AccountInfo<'info>> = vec![
        a.pool.to_account_info(),
        a.global_config.to_account_info(),
        vault_ai.clone(),
        a.token_mint.to_account_info(),
        a.wsol_mint.to_account_info(),
        a.lp_mint.to_account_info(),
        a.lp_token.to_account_info(),
        a.lp_wsol.to_account_info(),
        a.lp_pool_tokens.to_account_info(),
        a.pool_base_vault.to_account_info(),
        a.pool_quote_vault.to_account_info(),
        a.spl_token_program.to_account_info(),
        a.token_2022_program.to_account_info(),
        a.event_authority.to_account_info(),
        a.pumpswap_program.to_account_info(),
    ];
    let writable = [
        true, false, true, false, false, true, true, true, true, true, true, false, false, false,
        false,
    ];
    let mut metas: Vec<AccountMeta> = infos
        .iter()
        .zip(writable)
        .map(|(ai, w)| AccountMeta {
            pubkey: ai.key(),
            is_signer: ai.key() == vault_ai.key(),
            is_writable: w,
        })
        .collect();
    for ai in extra {
        metas.push(AccountMeta {
            pubkey: ai.key(),
            is_signer: false,
            is_writable: ai.is_writable,
        });
        infos.push(ai);
    }
    invoke_signed(
        &Instruction {
            program_id: PUMPSWAP_PROGRAM_ID,
            accounts: metas,
            data,
        },
        &infos,
        signer,
    )?;

    a.lp_token.reload()?;
    a.lp_wsol.reload()?;
    a.lp_pool_tokens.reload()?;
    // Same post-CPI guarantees as the router swap path: the vault's token accounts stay the
    // vault's (no owner change, delegate or close authority), it spends at most the stated
    // maxima, and its own SOL balance can't be drained through accounts the keeper appended.
    for ta in [
        a.lp_token.as_ref(),
        a.lp_wsol.as_ref(),
        a.lp_pool_tokens.as_ref(),
    ] {
        require_keys_eq!(ta.owner, vault_ai.key(), TokenomicsError::RouterMisbehaved);
        require!(ta.delegate.is_none(), TokenomicsError::RouterMisbehaved);
        require!(
            ta.close_authority.is_none(),
            TokenomicsError::RouterMisbehaved
        );
    }
    require!(
        vault_ai.lamports().saturating_add(MAX_ROUTER_LAMPORT_SPEND) >= pre_lamports,
        TokenomicsError::RouterMisbehaved
    );
    require!(
        vault_ai.lamports() >= Rent::get()?.minimum_balance(vault_ai.data_len()),
        TokenomicsError::RouterMisbehaved
    );
    require!(
        *vault_ai.owner == anchor_lang::system_program::ID && vault_ai.data_len() == 0,
        TokenomicsError::RouterMisbehaved
    );
    let base_spent = pre_base.saturating_sub(a.lp_token.amount);
    let quote_spent = pre_quote.saturating_sub(a.lp_wsol.amount);
    require!(
        base_spent <= max_base && quote_spent <= max_quote,
        TokenomicsError::RouterMisbehaved
    );
    let lp_minted = a.lp_pool_tokens.amount.saturating_sub(pre_lp);
    require!(lp_minted > 0, TokenomicsError::NoLpTokensMinted);

    // ── Burn every LP token the vault holds ──
    let to_burn = a.lp_pool_tokens.amount;
    token_interface::burn(
        CpiContext::new_with_signer(
            a.lp_token_program.key(),
            Burn {
                mint: a.lp_mint.to_account_info(),
                from: a.lp_pool_tokens.to_account_info(),
                authority: vault_ai.clone(),
            },
            signer,
        ),
        to_burn,
    )?;

    a.config.total_lp_burned = a.config.total_lp_burned.saturating_add(to_burn);
    emit!(LiquidityAddedAndBurned {
        pool: a.pool.key(),
        base_spent,
        quote_spent,
        lp_burned: to_burn,
    });
    Ok(())
}

#[event]
pub struct LiquidityAddedAndBurned {
    pub pool: Pubkey,
    pub base_spent: u64,
    pub quote_spent: u64,
    pub lp_burned: u64,
}
