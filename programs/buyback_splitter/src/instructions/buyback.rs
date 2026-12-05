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
    #[account(mut)]
    pub keeper: Signer<'info>,
    #[account(init_if_needed, payer = keeper, space = 8 + OpsState::INIT_SPACE, seeds = [OPS_SEED], bump)]
    pub ops: Box<Account<'info, OpsState>>,
    /// CHECK: instructions sysvar (address-checked).
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,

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

    /// Required after graduation: 30-minute median price reference.
    #[account(seeds = [ORACLE_SEED], bump = oracle.bump)]
    pub oracle: Option<Box<Account<'info, PriceOracle>>>,
    /// Required after graduation for the price guard (PumpSwap pool: virtual quote reserves).
    /// CHECK: address pinned in config; owner checked in handler.
    #[account(address = config.pool @ TokenomicsError::InvalidPoolAccount)]
    pub pool: Option<UncheckedAccount<'info>>,
    /// Required after graduation for the pool-reserve price guard.
    #[account(address = config.pool_base_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_base_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(address = config.pool_quote_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_quote_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,

    /// CHECK: must be one of the hard-coded ALLOWED_ROUTERS.
    #[account(constraint = ALLOWED_ROUTERS.contains(&router_program.key()) @ TokenomicsError::Unauthorized)]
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
    require_sole_instruction(&ctx.accounts.instructions_sysvar.to_account_info())?;
    let now = Clock::get()?.unix_timestamp;
    ctx.accounts.ops.bump = ctx.bumps.ops;
    enforce_cooldown(&mut ctx.accounts.ops, false, now)?;
    let c = &ctx.accounts.config;
    require!(
        amount_in > 0 && min_tokens_out > 0,
        TokenomicsError::InvalidParam
    );
    require!(
        amount_in <= c.params.max_swap_lamports,
        TokenomicsError::SwapTooLarge
    );
    require!(
        c.graduated || c.params.allow_pre_graduation_buyback,
        TokenomicsError::PreGraduationBuybackDisabled
    );

    let vault_ai = ctx.accounts.buyback_vault.to_account_info();
    let bump = c.bumps.buyback;

    // ── Pre-swap pool snapshot for the price guard ──
    let reserves = if c.graduated {
        let a = &ctx.accounts;
        let (b, _q, qe) = pool_reserves(
            a.pool.as_ref().map(|p| p.to_account_info()),
            a.pool_base_vault.as_deref(),
            a.pool_quote_vault.as_deref(),
        )?;
        let oracle = a.oracle.as_ref().ok_or(TokenomicsError::OracleStale)?;
        crate::instructions::oracle::check_oracle(
            oracle,
            math::price_x64(b, qe).ok_or(TokenomicsError::InvalidPoolAccount)?,
        )?;
        require!(
            amount_in <= math::mul_div(qe, MAX_SWAP_POOL_BPS, BPS_DENOMINATOR).unwrap_or(0),
            TokenomicsError::SwapTooLarge
        );
        Some((b, qe))
    } else {
        None
    };

    let max_slippage_bps = c.params.max_slippage_bps;
    let a = &mut *ctx.accounts;
    let r = guarded_router_swap(
        &vault_ai,
        BUYBACK_SEED,
        bump,
        &mut a.buyback_wsol,
        &mut a.buyback_token,
        &a.router_program.to_account_info(),
        ctx.remaining_accounts,
        amount_in,
        min_tokens_out,
        router_data,
        reserves,
        max_slippage_bps,
    )?;
    let (sol_spent, tokens_out) = (r.sol_spent, r.tokens_out);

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

/// Blocks same-transaction manipulation: the calling instruction must be top-level (not a
/// CPI) and the transaction may contain nothing else except compute-budget instructions —
/// so a keeper can't move the pool price before/after our swap or deposit in the same tx.
pub fn require_sole_instruction(ix_sysvar: &AccountInfo) -> Result<()> {
    use solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
    require!(
        anchor_lang::solana_program::instruction::get_stack_height() == 1,
        TokenomicsError::NotSoleInstruction
    );
    let current = load_current_index_checked(ix_sysvar)? as usize;
    let mut i = 0usize;
    while let Ok(ix) = load_instruction_at_checked(i, ix_sysvar) {
        let ok = if i == current {
            ix.program_id == crate::ID
        } else {
            ix.program_id == COMPUTE_BUDGET_PROGRAM_ID
        };
        require!(ok, TokenomicsError::NotSoleInstruction);
        i += 1;
    }
    Ok(())
}

/// Enforces SWAP_COOLDOWN_SECS across BOTH swap kinds (buyback and LP rebalance share one
/// slot per minute, so their combined price impact is one ≤1%-of-pool swap per minute), then
/// stamps the slot of the swap being made with `now`.
pub fn enforce_cooldown(ops: &mut OpsState, rebalance: bool, now: i64) -> Result<()> {
    let last = ops.last_buyback_ts.max(ops.last_rebalance_ts);
    require!(
        now >= last.saturating_add(SWAP_COOLDOWN_SECS),
        TokenomicsError::Cooldown
    );
    if rebalance {
        ops.last_rebalance_ts = now;
    } else {
        ops.last_buyback_ts = now;
    }
    Ok(())
}

/// Base reserve, real quote reserve, and PumpSwap's effective quote reserve
/// (vault + virtual_quote_reserves) from the pinned pool accounts.
pub fn pool_reserves(
    pool: Option<AccountInfo>,
    base: Option<&InterfaceAccount<TokenAccount>>,
    quote: Option<&InterfaceAccount<TokenAccount>>,
) -> Result<(u64, u64, u64)> {
    let pool = pool.ok_or(TokenomicsError::InvalidPoolAccount)?;
    let base = base.ok_or(TokenomicsError::InvalidPoolAccount)?;
    let quote = quote.ok_or(TokenomicsError::InvalidPoolAccount)?;
    require_keys_eq!(
        *pool.owner,
        PUMPSWAP_PROGRAM_ID,
        TokenomicsError::InvalidPoolAccount
    );
    let eff = crate::pumpswap::effective_quote_reserve(&pool.try_borrow_data()?, quote.amount)
        .ok_or(TokenomicsError::InvalidPoolAccount)?;
    Ok((base.amount, quote.amount, eff))
}

pub struct SwapResult {
    pub sol_spent: u64,
    pub tokens_out: u64,
}

/// Wraps SOL from a vault PDA into its wSOL ATA, CPIs the whitelisted router signed by
/// that PDA, then verifies: min-out, no authority/delegate tampering, bounded lamport
/// spend, and (if `reserves` given) the price guard against PumpSwap's effective reserves.
#[allow(clippy::too_many_arguments)]
pub fn guarded_router_swap<'info>(
    vault_ai: &AccountInfo<'info>,
    seed: &[u8],
    bump: u8,
    wsol_acc: &mut Box<InterfaceAccount<'info, TokenAccount>>,
    tok_acc: &mut Box<InterfaceAccount<'info, TokenAccount>>,
    router: &AccountInfo<'info>,
    remaining: &'info [AccountInfo<'info>],
    amount_in: u64,
    min_tokens_out: u64,
    router_data: Vec<u8>,
    reserves: Option<(u64, u64)>,
    max_slippage_bps: u16,
) -> Result<SwapResult> {
    let signer: &[&[&[u8]]] = &[&[seed, &[bump]]];
    // ── Wrap SOL into the vault's wSOL ATA (tops it up to `amount_in`) ──
    let wrap = amount_in.saturating_sub(wsol_acc.amount);
    if wrap > 0 {
        require!(
            spendable(vault_ai)? >= wrap,
            TokenomicsError::InsufficientFunds
        );
        system_program::transfer(
            CpiContext::new_with_signer(
                system_program::ID,
                system_program::Transfer {
                    from: vault_ai.clone(),
                    to: wsol_acc.to_account_info(),
                },
                signer,
            ),
            wrap,
        )?;
        token::sync_native(CpiContext::new(
            token::ID,
            SyncNative {
                account: wsol_acc.to_account_info(),
            },
        ))?;
        wsol_acc.reload()?;
    }

    let pre_wsol = wsol_acc.amount;
    let pre_tokens = tok_acc.amount;
    let pre_lamports = vault_ai.lamports();

    // ── CPI into the router; only the vault PDA is signed for ──
    let vault_key = vault_ai.key();
    let metas: Vec<AccountMeta> = remaining
        .iter()
        .map(|a| AccountMeta {
            pubkey: a.key(),
            is_signer: a.key() == vault_key || a.is_signer,
            is_writable: a.is_writable,
        })
        .collect();
    let mut infos: Vec<AccountInfo<'info>> = remaining.to_vec();
    infos.push(router.clone());
    invoke_signed(
        &Instruction {
            program_id: router.key(),
            accounts: metas,
            data: router_data,
        },
        &infos,
        signer,
    )?;

    // ── Post-swap verification ──
    wsol_acc.reload()?;
    tok_acc.reload()?;
    for ta in [wsol_acc.as_ref(), tok_acc.as_ref()] {
        require_keys_eq!(ta.owner, vault_key, TokenomicsError::RouterMisbehaved);
        require!(ta.delegate.is_none(), TokenomicsError::RouterMisbehaved);
        require!(
            ta.close_authority.is_none(),
            TokenomicsError::RouterMisbehaved
        );
    }
    require!(
        vault_ai.lamports() + MAX_ROUTER_LAMPORT_SPEND >= pre_lamports,
        TokenomicsError::RouterMisbehaved
    );
    // and never below rent-exemption (a deallocated vault would make later splits fail)
    require!(
        vault_ai.lamports() >= Rent::get()?.minimum_balance(vault_ai.data_len()),
        TokenomicsError::RouterMisbehaved
    );
    // and still a plain system account (the router got the vault's signature: it must not have
    // assigned or allocated it)
    require!(
        *vault_ai.owner == anchor_lang::system_program::ID && vault_ai.data_len() == 0,
        TokenomicsError::RouterMisbehaved
    );
    let sol_spent = pre_wsol
        .checked_sub(wsol_acc.amount)
        .ok_or(TokenomicsError::RouterMisbehaved)?;
    require!(
        sol_spent > 0 && sol_spent <= amount_in,
        TokenomicsError::RouterMisbehaved
    );
    let tokens_out = tok_acc
        .amount
        .checked_sub(pre_tokens)
        .ok_or(TokenomicsError::RouterMisbehaved)?;
    require!(
        tokens_out >= min_tokens_out,
        TokenomicsError::SlippageExceeded
    );
    if let Some((base_reserve, quote_reserve)) = reserves {
        let expected = math::cp_quote(base_reserve, quote_reserve, sol_spent)
            .ok_or(TokenomicsError::MathOverflow)?;
        require!(
            math::within_slippage(tokens_out, expected, max_slippage_bps),
            TokenomicsError::PriceGuardTripped
        );
    }
    Ok(SwapResult {
        sol_spent,
        tokens_out,
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// rebalance_lp — after graduation, swap ONLY the LP vault's surplus SOL into
// tokens so its SOL and tokens pair exactly at the pool's deposit ratio.
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Accounts)]
pub struct RebalanceLp<'info> {
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bumps.config,
        has_one = keeper @ TokenomicsError::Unauthorized,
        has_one = token_mint,
        has_one = pool @ TokenomicsError::InvalidPoolAccount,
        constraint = config.graduated @ TokenomicsError::NotGraduated,
    )]
    pub config: Box<Account<'info, Config>>,
    #[account(mut)]
    pub keeper: Signer<'info>,
    #[account(init_if_needed, payer = keeper, space = 8 + OpsState::INIT_SPACE, seeds = [OPS_SEED], bump)]
    pub ops: Box<Account<'info, OpsState>>,
    /// CHECK: instructions sysvar (address-checked).
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,

    #[account(mut, seeds = [LP_SEED], bump = config.bumps.lp)]
    pub lp_vault: SystemAccount<'info>,
    #[account(
        mut,
        associated_token::mint = wsol_mint,
        associated_token::authority = lp_vault,
        associated_token::token_program = spl_token_program,
    )]
    pub lp_wsol: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(
        mut,
        associated_token::mint = token_mint,
        associated_token::authority = lp_vault,
        associated_token::token_program = token_program,
    )]
    pub lp_token: Box<InterfaceAccount<'info, TokenAccount>>,

    pub token_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = WSOL_MINT)]
    pub wsol_mint: Box<InterfaceAccount<'info, Mint>>,

    #[account(seeds = [ORACLE_SEED], bump = oracle.bump)]
    pub oracle: Box<Account<'info, PriceOracle>>,
    /// CHECK: pinned in config; owner checked in handler.
    pub pool: UncheckedAccount<'info>,
    #[account(address = config.pool_base_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_base_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = config.pool_quote_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_quote_vault: Box<InterfaceAccount<'info, TokenAccount>>,

    /// CHECK: must be one of the hard-coded ALLOWED_ROUTERS.
    #[account(constraint = ALLOWED_ROUTERS.contains(&router_program.key()) @ TokenomicsError::Unauthorized)]
    pub router_program: UncheckedAccount<'info>,
    #[account(address = config.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub spl_token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn rebalance_lp<'info>(
    ctx: Context<'info, RebalanceLp<'info>>,
    amount_in: u64,
    min_tokens_out: u64,
    router_data: Vec<u8>,
) -> Result<()> {
    require_sole_instruction(&ctx.accounts.instructions_sysvar.to_account_info())?;
    let now = Clock::get()?.unix_timestamp;
    ctx.accounts.ops.bump = ctx.bumps.ops;
    enforce_cooldown(&mut ctx.accounts.ops, true, now)?;
    let c = &ctx.accounts.config;
    require!(
        amount_in > 0 && min_tokens_out > 0,
        TokenomicsError::InvalidParam
    );
    require!(
        amount_in <= c.params.max_swap_lamports,
        TokenomicsError::SwapTooLarge
    );

    let a = &ctx.accounts;
    let (base, quote, eff_quote) = pool_reserves(
        Some(a.pool.to_account_info()),
        Some(&a.pool_base_vault),
        Some(&a.pool_quote_vault),
    )?;
    crate::instructions::oracle::check_oracle(
        &a.oracle,
        math::price_x64(base, eff_quote).ok_or(TokenomicsError::InvalidPoolAccount)?,
    )?;
    let vault_ai = a.lp_vault.to_account_info();
    let lp_sol = spendable(&vault_ai)?.saturating_add(a.lp_wsol.amount);
    let cap = math::lp_rebalance_max_sol(lp_sol, a.lp_token.amount, base, quote, eff_quote)
        .ok_or(TokenomicsError::MathOverflow)?;
    require!(amount_in <= cap, TokenomicsError::RebalanceTooLarge);
    require!(
        amount_in <= math::mul_div(eff_quote, MAX_SWAP_POOL_BPS, BPS_DENOMINATOR).unwrap_or(0),
        TokenomicsError::SwapTooLarge
    );

    let bump = c.bumps.lp;
    let max_slippage_bps = c.params.max_slippage_bps;
    let a = &mut *ctx.accounts;
    let r = guarded_router_swap(
        &vault_ai,
        LP_SEED,
        bump,
        &mut a.lp_wsol,
        &mut a.lp_token,
        &a.router_program.to_account_info(),
        ctx.remaining_accounts,
        amount_in,
        min_tokens_out,
        router_data,
        Some((base, eff_quote)),
        max_slippage_bps,
    )?;
    emit!(LpRebalanced {
        sol_spent: r.sol_spent,
        tokens_out: r.tokens_out,
        cap,
    });
    Ok(())
}

#[event]
pub struct LpRebalanced {
    pub sol_spent: u64,
    pub tokens_out: u64,
    pub cap: u64,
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

    /// LP vault wSOL — always required (created here if missing): its SOL counts toward what the
    /// LP tokens must match, so leaving it out can't skew the split.
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = wsol_mint,
        associated_token::authority = lp_vault,
        associated_token::token_program = spl_token_program,
    )]
    pub lp_wsol: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = WSOL_MINT)]
    pub wsol_mint: Box<InterfaceAccount<'info, Mint>>,
    pub spl_token_program: Program<'info, Token>,
    /// After graduation: the oracle (the live ratio must be within 5% of the 30-min median, so the
    /// LP / rewards / airdrop split can't be skewed by moving the pool price between transactions).
    #[account(seeds = [ORACLE_SEED], bump = oracle.bump)]
    pub oracle: Option<Box<Account<'info, PriceOracle>>>,
    /// CHECK: after graduation, the pinned PumpSwap pool (owner checked in pool_reserves).
    #[account(address = config.pool @ TokenomicsError::InvalidPoolAccount)]
    pub pool: Option<UncheckedAccount<'info>>,
    /// After graduation: pool reserves give the live deposit ratio.
    #[account(address = config.pool_base_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_base_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(address = config.pool_quote_vault @ TokenomicsError::InvalidPoolAccount)]
    pub pool_quote_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,

    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: instructions sysvar (address-checked).
    #[account(address = solana_instructions_sysvar::ID)]
    pub instructions_sysvar: UncheckedAccount<'info>,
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
    // Reads live pool reserves after graduation → no same-tx reserve manipulation.
    require_sole_instruction(&ctx.accounts.instructions_sysvar.to_account_info())?;
    let total = ctx.accounts.buyback_token.amount;
    require!(total > 0, TokenomicsError::NoTokensToRoute);

    let to_lp = if ctx.accounts.config.graduated {
        let a = &ctx.accounts;
        let (base, quote, eff_quote) = pool_reserves(
            a.pool.as_ref().map(|p| p.to_account_info()),
            a.pool_base_vault.as_deref(),
            a.pool_quote_vault.as_deref(),
        )?;
        let oracle = a.oracle.as_ref().ok_or(TokenomicsError::OracleStale)?;
        crate::instructions::oracle::check_oracle(
            oracle,
            math::price_x64(base, eff_quote).ok_or(TokenomicsError::InvalidPoolAccount)?,
        )?;
        let wsol = a.lp_wsol.amount;
        let lp_sol = spendable(&a.lp_vault.to_account_info())?.saturating_add(wsol);
        // PumpSwap deposits pair at the REAL vault ratio (base : quote), so match against that.
        math::matched_lp_tokens(total, a.lp_token.amount, lp_sol, base, quote)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buyback_and_rebalance_share_one_swap_per_five_minutes() {
        let mut ops = OpsState {
            last_buyback_ts: 0,
            last_rebalance_ts: 0,
            bump: 0,
        };
        let t = 1_000_000;
        enforce_cooldown(&mut ops, false, t).unwrap(); // buyback
        assert!(enforce_cooldown(&mut ops, true, t + 60).is_err()); // rebalance a minute later
        assert!(enforce_cooldown(&mut ops, false, t + 294).is_err()); // buyback again too soon
        enforce_cooldown(&mut ops, true, t + 295).unwrap(); // rebalance in the next 5-minute slot
        assert!(enforce_cooldown(&mut ops, false, t + 500).is_err()); // buyback blocked by the rebalance
        enforce_cooldown(&mut ops, false, t + 590).unwrap();
        assert_eq!(
            (ops.last_buyback_ts, ops.last_rebalance_ts),
            (t + 590, t + 295)
        );
    }
}
