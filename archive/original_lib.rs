use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::Instruction, program::invoke_signed};
use anchor_lang::system_program;
use anchor_spl::token::{self, Burn, CloseAccount, SyncNative, Token};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

declare_id!("3YNZBJpZyJuaGqneEpibEyftFFvQV2yJ6iYDFYLd2GjT");

/// PumpSwap AMM Program ID (Mainnet & Devnet)
pub const PUMPSWAP_PROGRAM_ID: Pubkey = pubkey!("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");

/// PumpSwap `deposit` 8-byte Anchor discriminator
pub const PUMPSWAP_DEPOSIT_DISCRIMINATOR: [u8; 8] = [242, 35, 198, 137, 82, 225, 242, 182];

#[program]
pub mod buyback_splitter {
    use super::*;

    /// 1. Initialize the Buyback Engine and register destination PDAs/Vaults
    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.authority = ctx.accounts.authority.key();
        config.token_mint = ctx.accounts.token_mint.key();
        config.lp_treasury_sol_vault = ctx.accounts.lp_treasury_sol_vault.key();
        config.lp_treasury_token_vault = ctx.accounts.lp_treasury_token_vault.key();
        config.weekly_rewards_vault = ctx.accounts.weekly_rewards_vault.key();
        config.daily_airdrop_vault = ctx.accounts.daily_airdrop_vault.key();
        config.buyback_vault_bump = ctx.bumps.buyback_vault;
        config.swap_vault_bump = ctx.bumps.swap_vault;
        config.lp_treasury_bump = ctx.bumps.lp_treasury_sol_vault;
        config.is_graduated = false;

        Ok(())
    }

    /// 2. Permissionlessly split incoming buyback SOL:
    ///    - 12.5% (1,250 bps) -> LP Treasury SOL Vault (for post-graduation PumpSwap LP)
    ///    - 87.5% (8,750 bps) -> Swap Vault (to buy the project token)
    pub fn allocate_sol(ctx: Context<AllocateSol>) -> Result<()> {
        let vault_lamports = ctx.accounts.buyback_vault.lamports();
        let rent = Rent::get()?;
        let min_rent = rent.minimum_balance(0);

        require!(vault_lamports > min_rent, BuybackError::InsufficientFunds);

        let distributable = vault_lamports.checked_sub(min_rent).unwrap();

        let lp_sol_amount = (distributable as u128)
            .checked_mul(1_250)
            .unwrap()
            .checked_div(10_000)
            .unwrap() as u64;

        let swap_sol_amount = distributable.checked_sub(lp_sol_amount).unwrap();

        let bump = ctx.accounts.config.buyback_vault_bump;
        let signer_seeds: &[&[&[u8]]] = &[&[b"buyback_vault", &[bump]]];

        if lp_sol_amount > 0 {
            system_program::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.key(),
                    system_program::Transfer {
                        from: ctx.accounts.buyback_vault.to_account_info(),
                        to: ctx.accounts.lp_treasury_sol_vault.to_account_info(),
                    },
                    signer_seeds,
                ),
                lp_sol_amount,
            )?;
        }

        if swap_sol_amount > 0 {
            system_program::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.key(),
                    system_program::Transfer {
                        from: ctx.accounts.buyback_vault.to_account_info(),
                        to: ctx.accounts.swap_vault.to_account_info(),
                    },
                    signer_seeds,
                ),
                swap_sol_amount,
            )?;
        }

        emit!(SolAllocated {
            total_sol: distributable,
            lp_sol_amount,
            swap_sol_amount,
        });

        Ok(())
    }

    /// 3. Route purchased project tokens held in `swap_token_account`:
    ///    - 1/7th (~14.2857%) -> LP Treasury Token Vault
    ///    - 50% of remainder (3/7ths) -> Weekly Rewards PDA Vault
    ///    - 50% of remainder (3/7ths) -> Daily Website Player Airdrop Vault
    pub fn route_bought_tokens(ctx: Context<RouteBoughtTokens>) -> Result<()> {
        let total_tokens = ctx.accounts.swap_token_account.amount;
        require!(total_tokens > 0, BuybackError::NoTokensToRoute);

        let decimals = ctx.accounts.token_mint.decimals;

        let lp_token_amount = total_tokens.checked_div(7).unwrap();
        let remaining_tokens = total_tokens.checked_sub(lp_token_amount).unwrap();

        let weekly_rewards_amount = remaining_tokens.checked_div(2).unwrap();
        let daily_airdrop_amount = remaining_tokens
            .checked_sub(weekly_rewards_amount)
            .unwrap();

        let bump = ctx.accounts.config.swap_vault_bump;
        let signer_seeds: &[&[&[u8]]] = &[&[b"swap_vault", &[bump]]];

        if lp_token_amount > 0 {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    TransferChecked {
                        from: ctx.accounts.swap_token_account.to_account_info(),
                        mint: ctx.accounts.token_mint.to_account_info(),
                        to: ctx.accounts.lp_treasury_token_vault.to_account_info(),
                        authority: ctx.accounts.swap_vault.to_account_info(),
                    },
                    signer_seeds,
                ),
                lp_token_amount,
                decimals,
            )?;
        }

        if weekly_rewards_amount > 0 {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    TransferChecked {
                        from: ctx.accounts.swap_token_account.to_account_info(),
                        mint: ctx.accounts.token_mint.to_account_info(),
                        to: ctx.accounts.weekly_rewards_vault.to_account_info(),
                        authority: ctx.accounts.swap_vault.to_account_info(),
                    },
                    signer_seeds,
                ),
                weekly_rewards_amount,
                decimals,
            )?;
        }

        if daily_airdrop_amount > 0 {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    TransferChecked {
                        from: ctx.accounts.swap_token_account.to_account_info(),
                        mint: ctx.accounts.token_mint.to_account_info(),
                        to: ctx.accounts.daily_airdrop_vault.to_account_info(),
                        authority: ctx.accounts.swap_vault.to_account_info(),
                    },
                    signer_seeds,
                ),
                daily_airdrop_amount,
                decimals,
            )?;
        }

        emit!(TokensRouted {
            total_tokens,
            lp_token_amount,
            weekly_rewards_amount,
            daily_airdrop_amount,
        });

        Ok(())
    }

    /// 4. Mark token as graduated once migrated from Pump.fun bonding curve to PumpSwap
    pub fn mark_graduated(ctx: Context<AdminOnly>) -> Result<()> {
        ctx.accounts.config.is_graduated = true;
        Ok(())
    }

    /// 5. Post-Graduation: Wrap LP Treasury SOL -> Deposit 50/50 into PumpSwap -> Burn LP Tokens
    pub fn deposit_and_burn_pumpswap_lp(
        ctx: Context<DepositAndBurnPumpSwapLp>,
        lp_token_amount_out: u64,
        max_base_amount_in: u64,
        max_quote_amount_in: u64,
    ) -> Result<()> {
        require!(
            ctx.accounts.config.is_graduated,
            BuybackError::TokenNotGraduated
        );
        require_keys_eq!(
            ctx.accounts.pumpswap_program.key(),
            PUMPSWAP_PROGRAM_ID,
            BuybackError::InvalidPumpSwapProgram
        );

        let rent = Rent::get()?;
        let min_rent = rent.minimum_balance(0);
        let available_sol = ctx
            .accounts
            .lp_treasury_sol_vault
            .lamports()
            .saturating_sub(min_rent);

        let sol_to_wrap = available_sol.min(max_quote_amount_in);
        require!(sol_to_wrap > 0, BuybackError::InsufficientFunds);
        require!(
            ctx.accounts.lp_treasury_token_vault.amount > 0,
            BuybackError::NoTokensToRoute
        );

        let bump = ctx.accounts.config.lp_treasury_bump;
        let signer_seeds: &[&[&[u8]]] = &[&[b"lp_treasury_sol", &[bump]]];

        // A. Transfer native SOL from lp_treasury_sol_vault into its wSOL token account & sync
        system_program::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.key(),
                system_program::Transfer {
                    from: ctx.accounts.lp_treasury_sol_vault.to_account_info(),
                    to: ctx.accounts.treasury_wsol_account.to_account_info(),
                },
                signer_seeds,
            ),
            sol_to_wrap,
        )?;

        token::sync_native(CpiContext::new(
            ctx.accounts.token_program.key(),
            SyncNative {
                account: ctx.accounts.treasury_wsol_account.to_account_info(),
            },
        ))?;

        // B. Build PumpSwap `deposit` CPI instruction data:
        //    [8-byte discriminator][lp_token_amount_out: u64][max_base_amount_in: u64][max_quote_amount_in: u64]
        let mut ix_data = Vec::with_capacity(32);
        ix_data.extend_from_slice(&PUMPSWAP_DEPOSIT_DISCRIMINATOR);
        ix_data.extend_from_slice(&lp_token_amount_out.to_le_bytes());
        ix_data.extend_from_slice(&max_base_amount_in.to_le_bytes());
        ix_data.extend_from_slice(&sol_to_wrap.to_le_bytes());

        let account_metas = vec![
            AccountMeta::new(ctx.accounts.pool.key(), false),
            AccountMeta::new_readonly(ctx.accounts.global_config.key(), false),AccountMeta::new(ctx.accounts.lp_treasury_sol_vault.key(), true), // user signer
AccountMeta::new_readonly(ctx.accounts.token_mint.key(), false), // base_mint
AccountMeta::new_readonly(ctx.accounts.wsol_mint.key(), false),  // quote_mint
AccountMeta::new(ctx.accounts.lp_mint.key(), false),
AccountMeta::new(ctx.accounts.lp_treasury_token_vault.key(), false), // user_base_token_account
AccountMeta::new(ctx.accounts.treasury_wsol_account.key(), false),   // user_quote_token_account
AccountMeta::new(ctx.accounts.treasury_lp_token_account.key(), false), // user_pool_token_account
AccountMeta::new(ctx.accounts.pool_base_token_account.key(), false),
AccountMeta::new(ctx.accounts.pool_quote_token_account.key(), false),
AccountMeta::new_readonly(ctx.accounts.token_program.key(), false),
AccountMeta::new_readonly(ctx.accounts.token_2022_program.key(), false),
AccountMeta::new_readonly(ctx.accounts.event_authority.key(), false),
AccountMeta::new_readonly(ctx.accounts.pumpswap_program.key(), false),
];
let deposit_ix = Instruction {
program_id: PUMPSWAP_PROGRAM_ID,
accounts: account_metas,
data: ix_data,
};
invoke_signed(
&deposit_ix,
&[
ctx.accounts.pool.to_account_info(),
ctx.accounts.global_config.to_account_info(),
ctx.accounts.lp_treasury_sol_vault.to_account_info(),
ctx.accounts.token_mint.to_account_info(),
ctx.accounts.wsol_mint.to_account_info(),
ctx.accounts.lp_mint.to_account_info(),
ctx.accounts.lp_treasury_token_vault.to_account_info(),
ctx.accounts.treasury_wsol_account.to_account_info(),
ctx.accounts.treasury_lp_token_account.to_account_info(),
ctx.accounts.pool_base_token_account.to_account_info(),
ctx.accounts.pool_quote_token_account.to_account_info(),
ctx.accounts.token_program.to_account_info(),
ctx.accounts.token_2022_program.to_account_info(),
ctx.accounts.event_authority.to_account_info(),
ctx.accounts.pumpswap_program.to_account_info(),
],
signer_seeds,
)?;
// C. Reload LP token account and permanently BURN 100% of minted LP tokens
ctx.accounts.treasury_lp_token_account.reload()?;
let lp_tokens_minted = ctx.accounts.treasury_lp_token_account.amount;
require!(lp_tokens_minted > 0, BuybackError::NoLpTokensMinted);
token::burn(
CpiContext::new_with_signer(
ctx.accounts.token_program.key(),
Burn {
mint: ctx.accounts.lp_mint.to_account_info(),
from: ctx.accounts.treasury_lp_token_account.to_account_info(),
authority: ctx.accounts.lp_treasury_sol_vault.to_account_info(),
},
signer_seeds,
),
lp_tokens_minted,
)?;
// D. Close wSOL ATA to return any unspent dust SOL back to lp_treasury_sol_vault
token::close_account(CpiContext::new_with_signer(
ctx.accounts.token_program.key(),
CloseAccount {
account: ctx.accounts.treasury_wsol_account.to_account_info(),
destination: ctx.accounts.lp_treasury_sol_vault.to_account_info(),
authority: ctx.accounts.lp_treasury_sol_vault.to_account_info(),
},
signer_seeds,
))?;
emit!(LiquidityAddedAndBurned {
pool: ctx.accounts.pool.key(),
lp_tokens_burned: lp_tokens_minted,
});
Ok(())
}
}
#[derive(Accounts)]
pub struct Initialize<'info> {
#[account(
init,
payer = authority,
space = 8 + BuybackConfig::INIT_SPACE,
seeds = [b"buyback_config"],
bump
)]
pub config: Account<'info, BuybackConfig>,
/// CHECK: Receives incoming SOL allocated to the buyback engine
#[account(
mut,
seeds = [b"buyback_vault"],
bump
)]
pub buyback_vault: SystemAccount<'info>,
/// CHECK: Holds 87.5% SOL earmarked for token buybacks
#[account(
mut,
seeds = [b"swap_vault"],
bump
)]
pub swap_vault: SystemAccount<'info>,
/// CHECK: Holds 12.5% SOL reserved for post-graduation PumpSwap LP
#[account(
mut,
seeds = [b"lp_treasury_sol"],
bump
)]
pub lp_treasury_sol_vault: SystemAccount<'info>,
pub token_mint: InterfaceAccount<'info, Mint>,
/// Token account owned by lp_treasury_sol_vault PDA holding paired tokens for PumpSwap LP
#[account(
mut,
token::mint = token_mint,
token::authority = lp_treasury_sol_vault,
)]
pub lp_treasury_token_vault: InterfaceAccount<'info, TokenAccount>,
/// Token account owned by your Weekly Rewards PDA contract
#[account(mut)]
pub weekly_rewards_vault: InterfaceAccount<'info, TokenAccount>,
/// Token account holding tokens for Daily Website Player Airdrops
#[account(mut)]
pub daily_airdrop_vault: InterfaceAccount<'info, TokenAccount>,
#[account(mut)]
pub authority: Signer<'info>,
pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct AllocateSol<'info> {
#[account(
seeds = [b"buyback_config"],
bump,
has_one = lp_treasury_sol_vault,
)]
pub config: Account<'info, BuybackConfig>,
/// CHECK: Incoming buyback SOL vault
#[account(
mut,
seeds = [b"buyback_vault"],
bump = config.buyback_vault_bump
)]
pub buyback_vault: SystemAccount<'info>,
/// CHECK: 87.5% SOL destination
#[account(
mut,
seeds = [b"swap_vault"],
bump = config.swap_vault_bump
)]
pub swap_vault: SystemAccount<'info>,
/// CHECK: 12.5% SOL destination for PumpSwap LP
#[account(mut)]
pub lp_treasury_sol_vault: SystemAccount<'info>,
pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct RouteBoughtTokens<'info> {
#[account(
seeds = [b"buyback_config"],
bump,
has_one = token_mint,
has_one = lp_treasury_token_vault,
has_one = weekly_rewards_vault,
has_one = daily_airdrop_vault,
)]
pub config: Account<'info, BuybackConfig>,
/// CHECK: PDA authority over swap_token_account
#[account(
seeds = [b"swap_vault"],
bump = config.swap_vault_bump
)]
pub swap_vault: SystemAccount<'info>,
pub token_mint: InterfaceAccount<'info, Mint>,
/// ATA owned by swap_vault where bought project tokens land
#[account(
mut,
token::mint = token_mint,
token::authority = swap_vault,
)]
pub swap_token_account: InterfaceAccount<'info, TokenAccount>,
#[account(mut)]
pub lp_treasury_token_vault: InterfaceAccount<'info, TokenAccount>,
#[account(mut)]
pub weekly_rewards_vault: InterfaceAccount<'info, TokenAccount>,
#[account(mut)]
pub daily_airdrop_vault: InterfaceAccount<'info, TokenAccount>,
pub token_program: Interface<'info, TokenInterface>,
}
#[derive(Accounts)]
pub struct AdminOnly<'info> {
#[account(
mut,
seeds = [b"buyback_config"],
bump,
has_one = authority,
)]
pub config: Account<'info, BuybackConfig>,
pub authority: Signer<'info>,
}
#[derive(Accounts)]
pub struct DepositAndBurnPumpSwapLp<'info> {
#[account(
seeds = [b"buyback_config"],
bump,
has_one = token_mint,
has_one = lp_treasury_sol_vault,
has_one = lp_treasury_token_vault,
)]
pub config: Account<'info, BuybackConfig>,
/// CHECK: LP Treasury PDA acting as PumpSwap LP depositor & LP token burner
#[account(
mut,
seeds = [b"lp_treasury_sol"],
bump = config.lp_treasury_bump
)]
pub lp_treasury_sol_vault: SystemAccount<'info>,
pub token_mint: InterfaceAccount<'info, Mint>,
pub wsol_mint: InterfaceAccount<'info, Mint>,
/// CHECK: PumpSwap Pool account
#[account(mut)]
pub pool: UncheckedAccount<'info>,
/// CHECK: PumpSwap GlobalConfig PDA
pub global_config: UncheckedAccount<'info>,
/// CHECK: PumpSwap Pool LP Mint
#[account(mut)]
pub lp_mint: UncheckedAccount<'info>,
/// Project token ATA owned by lp_treasury_sol_vault
#[account(
mut,
token::mint = token_mint,
token::authority = lp_treasury_sol_vault,
)]
pub lp_treasury_token_vault: InterfaceAccount<'info, TokenAccount>,
/// wSOL ATA owned by lp_treasury_sol_vault (created/funded per deposit, closed after)
#[account(
mut,
token::mint = wsol_mint,
token::authority = lp_treasury_sol_vault,
)]
pub treasury_wsol_account: InterfaceAccount<'info, TokenAccount>,
/// LP token ATA owned by lp_treasury_sol_vault (receives LP tokens, then burned)
#[account(
mut,
token::mint = lp_mint,
token::authority = lp_treasury_sol_vault,
)]
pub treasury_lp_token_account: InterfaceAccount<'info, TokenAccount>,
/// CHECK: PumpSwap Pool base token vault
#[account(mut)]
pub pool_base_token_account: UncheckedAccount<'info>,
/// CHECK: PumpSwap Pool quote (wSOL) token vault
#[account(mut)]
pub pool_quote_token_account: UncheckedAccount<'info>,
/// CHECK: PumpSwap Event Authority PDA
pub event_authority: UncheckedAccount<'info>,
/// CHECK: PumpSwap AMM Program (pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA)
pub pumpswap_program: UncheckedAccount<'info>,
pub token_program: Program<'info, Token>,
/// CHECK: Token-2022 program required by PumpSwap deposit account layout
pub token_2022_program: UncheckedAccount<'info>,
pub system_program: Program<'info, System>,
}
#[account]
#[derive(InitSpace)]
pub struct BuybackConfig {
pub authority: Pubkey,
pub token_mint: Pubkey,
pub lp_treasury_sol_vault: Pubkey,
pub lp_treasury_token_vault: Pubkey,
pub weekly_rewards_vault: Pubkey,
pub daily_airdrop_vault: Pubkey,
pub buyback_vault_bump: u8,
pub swap_vault_bump: u8,
pub lp_treasury_bump: u8,
pub is_graduated: bool,
}
#[event]
pub struct SolAllocated {
pub total_sol: u64,
pub lp_sol_amount: u64,
pub swap_sol_amount: u64,
}
#[event]
pub struct TokensRouted {
pub total_tokens: u64,
pub lp_token_amount: u64,
pub weekly_rewards_amount: u64,
pub daily_airdrop_amount: u64,
}
#[event]
pub struct LiquidityAddedAndBurned {
pub pool: Pubkey,
pub lp_tokens_burned: u64,
}
#[error_code]
pub enum BuybackError {
#[msg("Insufficient SOL above rent-exempt minimum.")]
InsufficientFunds,
#[msg("No purchased tokens found in swap token account.")]
NoTokensToRoute,
#[msg("Token has not graduated to PumpSwap yet.")]
TokenNotGraduated,
#[msg("Invalid PumpSwap program ID.")]
InvalidPumpSwapProgram,
#[msg("No LP tokens were minted to burn.")]
NoLpTokensMinted,
}
