use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::Instruction, program::invoke_signed};
use anchor_lang::system_program;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, SyncNative, Token};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

use crate::constants::*;
use crate::error::TokenomicsError;
use crate::instructions::revenue::spendable;
use crate::math;
use crate::state::*;

// ─────────────────────────────────────────────────────────────────────────────
// execute_buyback — keeper swaps buyback SOL for the project token via the
// whitelisted router (Jupiter by default), with on-chain loss limits.
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct ExecuteBuyback<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        has_one = keeper @ TokenomicsError::Unauthorized,
        has_one = token_mint,
    )]
    pub config: Box<Account<'info, Config>>,
    pub keeper: Signer<'info>,

    #[account(mut, seeds = [BUYBACK_SEED], bump = config.bumps.buyback)]
    pub buyback_vault: SystemAccount<'info>,

    #[account(
        mut,
        associated_token::mint = wsol_mint,
        associated_token::authority = buyback_vault,
        associated_token::token_program = spl_token_program,
    )]
    pub buyback_wsol: Box<InterfaceAccount<'info, TokenAccount>>,

    #[account(
        mut,
        associated_token::mint = token_mint,
        associated_token::authority = buyback_vault,
        associated_token::token_program = token_program,
    )]
    pub buyback_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = WSOL_MINT)]
    pub wsol_mint: Box<InterfaceAccount<'info, Mint>>,

    /// Required after graduation for the pool-reserve price guard.
    #[account(address = config.pool_base_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_base_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(address = config.pool_quote_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_quote_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,

    /// CHECK: must equal the whitelisted router.
    #[account(address = config.router_program @ TokenomicsError::Unauthorized)]
    pub router_program: UncheckedAccount<'info>,

    #[account(address = config.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub spl_token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// `router_data` is the raw router instruction data (e.g. Jupiter `route`
/// built with `userPublicKey = buyback_vault`, `wrapAndUnwrapSol = false`).
/// Router accounts are passed as `remaining_accounts` in the router's order.
pub fn execute_buyback<'info>(
    ctx: Context<'info, ExecuteBuyback<'info>>,
    amount_in: u64,
    min_tokens_out: u64,
    router_data: Vec<u8>,
) -> Result<()> {
    let c = &ctx.accounts.config;
    require!(!c.paused, TokenomicsError::Paused);
    require!(amount_in > 0 && min_tokens_out > 0, TokenomicsError::InvalidParam);
    require!(amount_in <= c.params.max_swap_lamports, TokenomicsError::SwapTooLarge);
    require!(
        c.graduated || c.params.allow_pre_graduation_buyback,
        TokenomicsError::PreGraduationBuybackDisabled
    );

    let vault_ai = ctx.accounts.buyback_vault.to_account_info();
    let bump = c.bumps.buyback;
    let signer: &[&[&[u8]]] = &[&[BUYBACK_SEED, &[bump]]];

    // ── Pre-swap pool snapshot for the price guard ──
    let reserves = if c.graduated {
        let base = ctx
            .accounts
            .pool_base_vault
            .as_ref()
            .ok_or(TokenomicsError::InvalidPoolAccount)?;
        let quote = ctx
            .accounts
            .pool_quote_vault
            .as_ref()
            .ok_or(TokenomicsError::InvalidPoolAccount)?;
        Some((base.amount, quote.amount))
    } else {
        None
    };

    // ── Wrap SOL into the buyback wSOL ATA (tops it up to `amount_in`) ──
    let wsol_have = ctx.accounts.buyback_wsol.amount;
    let wrap = amount_in.saturating_sub(wsol_have);
    if wrap > 0 {
        require!(spendable(&vault_ai)? >= wrap, TokenomicsError::InsufficientFunds);
        system_program::transfer(
            CpiContext::new_with_signer(
                system_program::ID,
                system_program::Transfer {
                    from: vault_ai.clone(),
                    to: ctx.accounts.buyback_wsol.to_account_info(),
                },
                signer,
            ),
            wrap,
        )?;
        token::sync_native(CpiContext::new(
            token::ID,
            SyncNative {
                account: ctx.accounts.buyback_wsol.to_account_info(),
            },
        ))?;
        ctx.accounts.buyback_wsol.reload()?;
    }

    let pre_wsol = ctx.accounts.buyback_wsol.amount;
    let pre_tokens = ctx.accounts.buyback_token.amount;
    let pre_lamports = vault_ai.lamports();

    // ── CPI into the router; only `buyback_vault` is signed for ──
    let vault_key = vault_ai.key();
    let metas: Vec<AccountMeta> = ctx
        .remaining_accounts
        .iter()
        .map(|a| AccountMeta {
            pubkey: a.key(),
            is_signer: a.key() == vault_key || a.is_signer,
            is_writable: a.is_writable,
        })
        .collect();
    let mut infos: Vec<AccountInfo<'info>> = ctx.remaining_accounts.to_vec();
    infos.push(ctx.accounts.router_program.to_account_info());
    invoke_signed(
        &Instruction {
            program_id: ctx.accounts.router_program.key(),
            accounts: metas,
            data: router_data,
        },
        &infos,
        signer,
    )?;

    // ── Post-swap verification ──
    ctx.accounts.buyback_wsol.reload()?;
    ctx.accounts.buyback_token.reload()?;
    let wsol = &ctx.accounts.buyback_wsol;
    let tok = &ctx.accounts.buyback_token;

    // Router must not have re-pointed authority/delegates on our accounts.
    for ta in [wsol.as_ref(), tok.as_ref()] {
        require_keys_eq!(ta.owner, vault_key, TokenomicsError::RouterMisbehaved);
        require!(ta.delegate.is_none(), TokenomicsError::RouterMisbehaved);
        require!(ta.close_authority.is_none(), TokenomicsError::RouterMisbehaved);
    }
    require!(
        vault_ai.lamports() + MAX_ROUTER_LAMPORT_SPEND >= pre_lamports,
        TokenomicsError::RouterMisbehaved
    );

    let sol_spent = pre_wsol
        .checked_sub(wsol.amount)
        .ok_or(TokenomicsError::RouterMisbehaved)?;
    require!(sol_spent > 0 && sol_spent <= amount_in, TokenomicsError::RouterMisbehaved);
    let tokens_out = tok
        .amount
        .checked_sub(pre_tokens)
        .ok_or(TokenomicsError::RouterMisbehaved)?;
    require!(tokens_out >= min_tokens_out, TokenomicsError::SlippageExceeded);

    if let Some((base_reserve, quote_reserve)) = reserves {
        let expected =
            math::cp_quote(base_reserve, quote_reserve, sol_spent).ok_or(TokenomicsError::MathOverflow)?;
        require!(
            math::within_slippage(tokens_out, expected, c.params.max_slippage_bps),
            TokenomicsError::PriceGuardTripped
        );
    }

    let c = &mut ctx.accounts.config;
    c.total_sol_swapped = c.total_sol_swapped.saturating_add(sol_spent);
    c.total_tokens_bought = c.total_tokens_bought.saturating_add(tokens_out);

    emit!(BuybackExecuted {
        sol_spent,
        tokens_out,
        graduated: c.graduated,
    });
    Ok(())
}

// ─────────────────────────────────────────────────────────────────────────────
// route_bought_tokens — permissionless split of bought tokens (LP value-matched).
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct RouteBoughtTokens<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bumps.config, has_one = token_mint)]
    pub config: Box<Account<'info, Config>>,

    #[account(seeds = [BUYBACK_SEED], bump = config.bumps.buyback)]
    pub buyback_vault: SystemAccount<'info>,
    #[account(
        mut,
        associated_token::mint = token_mint,
        associated_token::authority = buyback_vault,
        associated_token::token_program = token_program,
    )]
    pub buyback_token: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: PDA token authority, seeds-checked.
    #[account(seeds = [LP_SEED], bump = config.bumps.lp)]
    pub lp_vault: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = token_mint,
        associated_token::authority = lp_vault,
        associated_token::token_program = token_program,
    )]
    pub lp_token: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: PDA token authority, seeds-checked.
    #[account(seeds = [REWARDS_SEED], bump = config.bumps.rewards)]
    pub rewards_vault: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = token_mint,
        associated_token::authority = rewards_vault,
        associated_token::token_program = token_program,
    )]
    pub rewards_token: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: PDA token authority, seeds-checked.
    #[account(seeds = [AIRDROP_SEED], bump = config.bumps.airdrop)]
    pub airdrop_vault: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = token_mint,
        associated_token::authority = airdrop_vault,
        associated_token::token_program = token_program,
    )]
    pub airdrop_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_mint: Box<InterfaceAccount<'info, Mint>>,

    /// After graduation: LP vault wSOL (its SOL counts toward what the tokens must match).
    #[account(
        associated_token::mint = WSOL_MINT,
        associated_token::authority = lp_vault,
        associated_token::token_program = anchor_spl::token::ID,
    )]
    pub lp_wsol: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    /// After graduation: pool reserves give the live deposit ratio.
    #[account(address = config.pool_base_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_base_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(address = config.pool_quote_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_quote_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,

    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(address = config.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

/// LP vault gets the project tokens that MATCH its SOL at the pool's deposit ratio
/// (spec: "1/3 SOL and its matching project token value"); the remainder is split
/// 50/50 → daily airdrops / weekly rewards. Before graduation (no pool price yet)
/// the LP share is a fixed 50%.
pub fn route_bought_tokens(ctx: Context<RouteBoughtTokens>) -> Result<()> {
    let total = ctx.accounts.buyback_token.amount;
    require!(total > 0, TokenomicsError::NoTokensToRoute);

    let to_lp = if ctx.accounts.config.graduated {
        let a = &ctx.accounts;
        let base = a.pool_base_vault.as_ref().ok_or(TokenomicsError::InvalidPoolAccount)?;
        let quote = a.pool_quote_vault.as_ref().ok_or(TokenomicsError::InvalidPoolAccount)?;
        let wsol = a.lp_wsol.as_ref().map(|w| w.amount).unwrap_or(0);
        let lp_sol = spendable(&a.lp_vault.to_account_info())?.saturating_add(wsol);
        math::matched_lp_tokens(total, a.lp_token.amount, lp_sol, base.amount, quote.amount)
            .ok_or(TokenomicsError::MathOverflow)?
    } else {
        math::mul_div(total, LP_TOKEN_BPS, BPS_DENOMINATOR).ok_or(TokenomicsError::MathOverflow)?
    };
    let s = math::split_tokens_with_lp(total, to_lp).ok_or(TokenomicsError::MathOverflow)?;

    let bump = ctx.accounts.config.bumps.buyback;
    let signer: &[&[&[u8]]] = &[&[BUYBACK_SEED, &[bump]]];
    let decimals = ctx.accounts.token_mint.decimals;
    let a = &ctx.accounts;

    for (to, amount) in [
        (a.lp_token.to_account_info(), s.to_lp),
        (a.rewards_token.to_account_info(), s.to_rewards),
        (a.airdrop_token.to_account_info(), s.to_airdrop),
    ] {
        if amount == 0 {
            continue;
        }
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                a.token_program.key(),
                TransferChecked {
                    from: a.buyback_token.to_account_info(),
                    mint: a.token_mint.to_account_info(),
                    to,
                    authority: a.buyback_vault.to_account_info(),
                },
                signer,
            ),
            amount,
            decimals,
        )?;
    }

    emit!(TokensRouted {
        total,
        to_lp: s.to_lp,
        to_rewards: s.to_rewards,
        to_airdrop: s.to_airdrop,
    });
    Ok(())
}

#[event]
pub struct BuybackExecuted {
    pub sol_spent: u64,
    pub tokens_out: u64,
    pub graduated: bool,
}

#[event]
pub struct TokensRouted {
    pub total: u64,
    pub to_lp: u64,
    pub to_rewards: u64,
    pub to_airdrop: u64,
}
