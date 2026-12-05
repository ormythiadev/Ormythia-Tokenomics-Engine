//! End-to-end tests against the compiled SBF programs (run `anchor build` first).
//!
//! Covers: init access control, revenue split, token routing, merkle weekly
//! rewards + daily airdrops (funding, challenge period, double-claim, bad proofs,
//! cadence), NFT drip, treasury timelock, and 1st-of-month dev vesting.
//!
//! Not covered here (needs a mainnet fork, e.g. surfpool): `execute_buyback`
//! through Jupiter and `deposit_lp_and_burn` into a real PumpSwap pool.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::solana_program::system_instruction;
use anchor_lang::{
    AccountDeserialize, AccountSerialize, Discriminator, InstructionData, ToAccountMetas,
};
use anchor_spl::associated_token::{
    get_associated_token_address_with_program_id as ata, spl_associated_token_account,
};
use anchor_spl::token::spl_token;
use buyback_splitter::constants::*;
use buyback_splitter::math;
use buyback_splitter::state::{Config, NftRegistry, Params};
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;

const SOL: u64 = 1_000_000_000;
const DAY: i64 = 86_400;
const T0: i64 = 1_796_083_200; // 2026-12-01 00:00:00 UTC

fn pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &buyback_splitter::ID).0
}
fn locks_pda(seeds: &[&[u8]]) -> Pubkey {
    Pubkey::find_program_address(seeds, &token_locks::ID).0
}

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    keeper: Keypair,
    publisher: Keypair,
    guardian: Keypair,
    dev: Keypair,
    treasury: Pubkey,
    mint: Pubkey,
}

fn default_params() -> Params {
    Params {
        max_swap_lamports: 5 * SOL,
        max_slippage_bps: 300,
        allow_pre_graduation_buyback: false,
        min_epoch_interval: [6 * DAY, 20 * 3600, 55 * 60],
        challenge_period: [24 * 3600, 4 * 3600, 3600],
        claim_window: [90 * DAY, 30 * DAY, 3 * DAY],
    }
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(
            buyback_splitter::ID,
            "../../target/deploy/buyback_splitter.so",
        )
        .expect("run `anchor build` first");
        svm.add_program_from_file(token_locks::ID, "../../target/deploy/token_locks.so")
            .expect("run `anchor build` first");
        let admin = Keypair::new();
        let keeper = Keypair::new();
        let publisher = Keypair::new();
        let guardian = Keypair::new();
        for k in [&admin, &keeper, &publisher, &guardian] {
            svm.airdrop(&k.pubkey(), 1_000 * SOL).unwrap();
        }
        set_clock(&mut svm, T0);
        set_upgrade_authority(&mut svm, buyback_splitter::ID, Some(admin.pubkey()));

        let mut env = Env {
            svm,
            admin,
            keeper,
            publisher,
            guardian,
            dev: Keypair::new(),
            treasury: Pubkey::default(),
            mint: Pubkey::default(),
        };
        env.mint = env.create_mint(6, 1_000_000_000_000_000);
        // LiteSVM has no native-mint account (every real cluster does); add the standard one.
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint {
            decimals: 9,
            is_initialized: true,
            ..Default::default()
        }
        .pack_into_slice(&mut data);
        let lamports = env.svm.minimum_balance_for_rent_exemption(data.len());
        env.svm
            .set_account(
                WSOL_MINT,
                solana_account::Account {
                    lamports,
                    data,
                    owner: spl_token::ID,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
        env
    }

    fn send(
        &mut self,
        ixs: &[Instruction],
        signers: &[&Keypair],
    ) -> std::result::Result<(), String> {
        let payer = signers[0].pubkey();
        let tx = Transaction::new_signed_with_payer(
            ixs,
            Some(&payer),
            signers,
            self.svm.latest_blockhash(),
        );
        let r = self
            .svm
            .send_transaction(tx)
            .map(|_| ())
            .map_err(|e| format!("{:?}", e.meta.logs));
        self.svm.expire_blockhash();
        r
    }

    fn create_mint(&mut self, decimals: u8, supply_to_admin: u64) -> Pubkey {
        let mint = Keypair::new();
        let rent = self
            .svm
            .minimum_balance_for_rent_exemption(spl_token::state::Mint::LEN);
        let admin = self.admin.pubkey();
        let admin_ata = ata(&admin, &mint.pubkey(), &spl_token::ID);
        let ixs = [
            system_instruction::create_account(
                &admin,
                &mint.pubkey(),
                rent,
                spl_token::state::Mint::LEN as u64,
                &spl_token::ID,
            ),
            spl_token::instruction::initialize_mint2(
                &spl_token::ID,
                &mint.pubkey(),
                &admin,
                None,
                decimals,
            )
            .unwrap(),
            spl_associated_token_account::instruction::create_associated_token_account_idempotent(
                &admin,
                &admin,
                &mint.pubkey(),
                &spl_token::ID,
            ),
            spl_token::instruction::mint_to(
                &spl_token::ID,
                &mint.pubkey(),
                &admin_ata,
                &admin,
                &[],
                supply_to_admin,
            )
            .unwrap(),
        ];
        let admin_kp = self.admin.insecure_clone();
        self.send(&ixs, &[&admin_kp, &mint]).unwrap();
        mint.pubkey()
    }

    fn create_ata(&mut self, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
        let admin = self.admin.insecure_clone();
        let ix =
            spl_associated_token_account::instruction::create_associated_token_account_idempotent(
                &admin.pubkey(),
                owner,
                mint,
                &spl_token::ID,
            );
        self.send(&[ix], &[&admin]).unwrap();
        ata(owner, mint, &spl_token::ID)
    }

    fn give_tokens(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let mint = self.mint;
        let to = self.create_ata(owner, &mint);
        let admin = self.admin.insecure_clone();
        let from = ata(&admin.pubkey(), &mint, &spl_token::ID);
        let ix = spl_token::instruction::transfer(
            &spl_token::ID,
            &from,
            &to,
            &admin.pubkey(),
            &[],
            amount,
        )
        .unwrap();
        self.send(&[ix], &[&admin]).unwrap();
        to
    }

    fn token_balance(&self, acc: &Pubkey) -> u64 {
        let a = self.svm.get_account(acc).unwrap();
        spl_token::state::Account::unpack(&a.data).unwrap().amount
    }

    fn lamports(&self, acc: &Pubkey) -> u64 {
        self.svm.get_balance(acc).unwrap_or(0)
    }

    fn config(&self) -> Config {
        let a = self.svm.get_account(&pda(&[CONFIG_SEED])).unwrap();
        Config::try_deserialize(&mut a.data.as_slice()).unwrap()
    }

    fn registry(&self) -> NftRegistry {
        let a = self.svm.get_account(&pda(&[NFT_REGISTRY_SEED])).unwrap();
        NftRegistry::try_deserialize(&mut a.data.as_slice()).unwrap()
    }

    fn init_ix(&self, signer: &Pubkey) -> Instruction {
        Instruction {
            program_id: buyback_splitter::ID,
            accounts: buyback_splitter::accounts::Initialize {
                admin: *signer,
                config: pda(&[CONFIG_SEED]),
                nft_registry: pda(&[NFT_REGISTRY_SEED]),
                revenue_vault: pda(&[REVENUE_SEED]),
                rewards_vault: pda(&[REWARDS_SEED]),
                nft_reserve: pda(&[NFT_RESERVE_SEED]),
                buyback_vault: pda(&[BUYBACK_SEED]),
                lp_vault: pda(&[LP_SEED]),
                dev_vault: pda(&[DEV_SEED]),
                airdrop_vault: pda(&[AIRDROP_SEED]),
                token_mint: self.mint,
                token_program: spl_token::ID,
                program: buyback_splitter::ID,
                program_data: Pubkey::find_program_address(
                    &[buyback_splitter::ID.as_ref()],
                    &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
                )
                .0,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: buyback_splitter::instruction::Initialize {
                params: default_params(),
                keeper: self.keeper.pubkey(),
                publisher: self.publisher.pubkey(),
                guardian: self.guardian.pubkey(),
            }
            .data(),
        }
    }

    /// Initialize + wire the 5% treasury. The real treasury lock is created by your
    /// CLI wallet, which tests can't sign for, so we place a genuine token_locks
    /// TimeLock account at the canonical address.
    fn initialize(&mut self) {
        self.initialize_bare();
        self.put_treasury_lock(TREASURY_UNLOCK_TS);
        self.set_treasury(TREASURY_LOCK_ADDRESS).unwrap();
        self.treasury = TREASURY_LOCK_ADDRESS;
    }

    fn put_treasury_lock(&mut self, unlock_ts: i64) {
        let lock = token_locks::TimeLock {
            creator: TREASURY_CREATOR,
            authority: TREASURY_CREATOR,
            pending_authority: Pubkey::default(),
            seed: TREASURY_LOCK_SEED,
            created_ts: T0,
            unlock_ts,
            bump: 255,
            realm: Pubkey::default(),
            pending_since: 0,
        };
        let mut data = Vec::new();
        lock.try_serialize(&mut data).unwrap();
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(
                TREASURY_LOCK_ADDRESS,
                solana_account::Account {
                    lamports,
                    data,
                    owner: token_locks::ID,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
    }

    /// Tests can't sign as the real DEV_WALLET; point config at a test key instead.
    fn override_dev_beneficiary(&mut self, dev: Pubkey) {
        let key = pda(&[CONFIG_SEED]);
        let mut acc = self.svm.get_account(&key).unwrap();
        let mut c = self.config();
        c.dev_beneficiary = dev;
        let mut data = Vec::new();
        c.try_serialize(&mut data).unwrap();
        acc.data[..data.len()].copy_from_slice(&data);
        self.svm.set_account(key, acc).unwrap();
    }

    fn initialize_bare(&mut self) {
        let admin = self.admin.insecure_clone();
        let ix = self.init_ix(&admin.pubkey());
        self.send(&[ix], &[&admin]).unwrap();
    }

    fn set_treasury(&mut self, treasury: Pubkey) -> std::result::Result<(), String> {
        let admin = self.admin.insecure_clone();
        let ix = Instruction {
            program_id: buyback_splitter::ID,
            accounts: buyback_splitter::accounts::SetTreasury {
                config: pda(&[CONFIG_SEED]),
                admin: admin.pubkey(),
                treasury,
            }
            .to_account_metas(None),
            data: buyback_splitter::instruction::SetTreasury {}.data(),
        };
        self.send(&[ix], &[&admin])
    }

    fn release_dev(&mut self) -> std::result::Result<(), String> {
        let k = self.keeper.insecure_clone(); // permissionless
        let ix = Instruction {
            program_id: buyback_splitter::ID,
            accounts: buyback_splitter::accounts::ReleaseDevSol {
                config: pda(&[CONFIG_SEED]),
                dev_vault: pda(&[DEV_SEED]),
                dev_beneficiary: self.config().dev_beneficiary,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: buyback_splitter::instruction::ReleaseDevSol {}.data(),
        };
        self.send(&[ix], &[&k])
    }

    fn fund_revenue(&mut self, amount: u64) {
        let admin = self.admin.insecure_clone();
        let ix = system_instruction::transfer(&admin.pubkey(), &pda(&[REVENUE_SEED]), amount);
        self.send(&[ix], &[&admin]).unwrap();
    }

    fn split_ix(&self) -> Instruction {
        Instruction {
            program_id: buyback_splitter::ID,
            accounts: buyback_splitter::accounts::SplitRevenue {
                config: pda(&[CONFIG_SEED]),
                nft_registry: pda(&[NFT_REGISTRY_SEED]),
                revenue_vault: pda(&[REVENUE_SEED]),
                rewards_vault: pda(&[REWARDS_SEED]),
                nft_reserve: pda(&[NFT_RESERVE_SEED]),
                buyback_vault: pda(&[BUYBACK_SEED]),
                lp_vault: pda(&[LP_SEED]),
                dev_vault: pda(&[DEV_SEED]),
                treasury: self.config().treasury,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: buyback_splitter::instruction::SplitRevenue {}.data(),
        }
    }

    fn split(&mut self) -> std::result::Result<(), String> {
        let k = self.keeper.insecure_clone();
        let ix = self.split_ix();
        self.send(&[ix], &[&k])
    }

    fn route_ix(&self, payer: &Pubkey) -> Instruction {
        let m = self.mint;
        let (bb, lp, rw, ad) = (
            pda(&[BUYBACK_SEED]),
            pda(&[LP_SEED]),
            pda(&[REWARDS_SEED]),
            pda(&[AIRDROP_SEED]),
        );
        Instruction {
            program_id: buyback_splitter::ID,
            accounts: buyback_splitter::accounts::RouteBoughtTokens {
                config: pda(&[CONFIG_SEED]),
                buyback_vault: bb,
                buyback_token: ata(&bb, &m, &spl_token::ID),
                lp_vault: lp,
                lp_token: ata(&lp, &m, &spl_token::ID),
                rewards_vault: rw,
                rewards_token: ata(&rw, &m, &spl_token::ID),
                airdrop_vault: ad,
                airdrop_token: ata(&ad, &m, &spl_token::ID),
                token_mint: m,
                lp_wsol: ata(&lp, &WSOL_MINT, &spl_token::ID),
                wsol_mint: WSOL_MINT,
                spl_token_program: spl_token::ID,
                oracle: if self.config().graduated {
                    Some(pda(&[ORACLE_SEED]))
                } else {
                    None
                },
                pool: if self.config().graduated {
                    Some(self.config().pool)
                } else {
                    None
                },
                pool_base_vault: if self.config().graduated {
                    Some(self.config().pool_base_vault)
                } else {
                    None
                },
                pool_quote_vault: if self.config().graduated {
                    Some(self.config().pool_quote_vault)
                } else {
                    None
                },
                payer: *payer,
                instructions_sysvar: solana_instructions_sysvar::ID,
                token_program: spl_token::ID,
                associated_token_program: anchor_spl::associated_token::ID,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: buyback_splitter::instruction::RouteBoughtTokens {}.data(),
        }
    }

    /// Simulates a completed buyback by dropping tokens into the buyback ATA, then routes.
    fn buy_and_route(&mut self, tokens: u64) {
        self.give_tokens(&pda(&[BUYBACK_SEED]), tokens);
        self.route().unwrap();
    }

    fn route(&mut self) -> std::result::Result<(), String> {
        let k = self.keeper.insecure_clone();
        let ix = self.route_ix(&k.pubkey());
        self.send(&[ix], &[&k])
    }

    /// Keeper records `n` oracle samples one minute apart (after graduation).
    fn record_prices(&mut self, n: usize, mut t: i64) -> i64 {
        let p = buyback_splitter::pumpswap::derive_canonical_pool(&self.mint, &spl_token::ID);
        let k = self.keeper.insecure_clone();
        let ix = Instruction {
            program_id: buyback_splitter::ID,
            accounts: buyback_splitter::accounts::RecordPrice {
                config: pda(&[CONFIG_SEED]),
                oracle: pda(&[ORACLE_SEED]),
                pool: p.pool,
                pool_base_vault: p.base_vault,
                pool_quote_vault: p.quote_vault,
                payer: k.pubkey(),
                instructions_sysvar: solana_instructions_sysvar::ID,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: buyback_splitter::instruction::RecordPrice {}.data(),
        };
        for _ in 0..n {
            t += 60;
            set_clock(&mut self.svm, t);
            self.send(std::slice::from_ref(&ix), &[&k]).unwrap();
        }
        t
    }

    fn vault_for(kind: u8) -> Pubkey {
        if kind == KIND_DAILY {
            pda(&[AIRDROP_SEED])
        } else {
            pda(&[REWARDS_SEED])
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn publish(
        &mut self,
        kind: u8,
        epoch: u64,
        num_leaves: u32,
        root: [u8; 32],
        total_sol: u64,
        total_tokens: u64,
    ) -> std::result::Result<(), String> {
        let vault = Self::vault_for(kind);
        let p = self.publisher.insecure_clone();
        let ix = Instruction {
            program_id: buyback_splitter::ID,
            accounts: buyback_splitter::accounts::PublishDistribution {
                config: pda(&[CONFIG_SEED]),
                publisher: p.pubkey(),
                distribution: pda(&[DISTRIBUTION_SEED, &[kind], &epoch.to_le_bytes()]),
                vault,
                vault_token: ata(&vault, &self.mint, &spl_token::ID),
                token_mint: self.mint,
                token_program: spl_token::ID,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: buyback_splitter::instruction::PublishDistribution {
                kind,
                epoch,
                num_leaves,
                merkle_root: root,
                total_sol,
                total_tokens,
                data_uri: "ipfs://bafy-test".into(),
            }
            .data(),
        };
        self.send(&[ix], &[&p])
    }

    #[allow(clippy::too_many_arguments)]
    fn claim(
        &mut self,
        kind: u8,
        epoch: u64,
        index: u32,
        claimant: &Pubkey,
        sol: u64,
        tokens: u64,
        proof: Vec<[u8; 32]>,
    ) -> std::result::Result<(), String> {
        let vault = Self::vault_for(kind);
        let k = self.keeper.insecure_clone(); // push-claim paid by keeper
        let ix = Instruction {
            program_id: buyback_splitter::ID,
            accounts: buyback_splitter::accounts::Claim {
                config: pda(&[CONFIG_SEED]),
                distribution: pda(&[DISTRIBUTION_SEED, &[kind], &epoch.to_le_bytes()]),
                vault,
                vault_token: ata(&vault, &self.mint, &spl_token::ID),
                claimant: *claimant,
                claimant_token: ata(claimant, &self.mint, &spl_token::ID),
                payer: k.pubkey(),
                token_mint: self.mint,
                token_program: spl_token::ID,
                associated_token_program: anchor_spl::associated_token::ID,
                system_program: anchor_lang::system_program::ID,
            }
            .to_account_metas(None),
            data: buyback_splitter::instruction::Claim {
                kind,
                epoch,
                index,
                sol_amount: sol,
                token_amount: tokens,
                proof,
            }
            .data(),
        };
        self.send(&[ix], &[&k])
    }
}

fn set_clock(svm: &mut LiteSVM, ts: i64) {
    let mut c: Clock = svm.get_sysvar();
    c.unix_timestamp = ts;
    svm.set_sysvar(&c);
}

/// LiteSVM deploys with no upgrade authority; patch ProgramData so `initialize`
/// sees a real one (bincode: u32 tag=3, u64 slot, Option<Pubkey>).
fn set_upgrade_authority(svm: &mut LiteSVM, program: Pubkey, auth: Option<Pubkey>) {
    let pd = Pubkey::find_program_address(
        &[program.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
    )
    .0;
    let mut acc = svm.get_account(&pd).unwrap();
    match auth {
        Some(a) => {
            acc.data[12] = 1;
            acc.data[13..45].copy_from_slice(a.as_ref());
        }
        None => acc.data[12] = 0,
    }
    svm.set_account(pd, acc).unwrap();
}

/// Minimal merkle builder mirroring keeper/src/merkle.ts (sorted pairs, odd node promoted).
fn build_tree(leaves: &[[u8; 32]]) -> ([u8; 32], Vec<Vec<[u8; 32]>>) {
    let mut layers = vec![leaves.to_vec()];
    while layers.last().unwrap().len() > 1 {
        let prev = layers.last().unwrap();
        let next: Vec<[u8; 32]> = prev
            .chunks(2)
            .map(|c| {
                if c.len() == 2 {
                    math::node_hash(&c[0], &c[1])
                } else {
                    c[0]
                }
            })
            .collect();
        layers.push(next);
    }
    let root = layers.last().unwrap()[0];
    let proofs = (0..leaves.len())
        .map(|mut i| {
            let mut p = vec![];
            for layer in &layers[..layers.len() - 1] {
                let sib = i ^ 1;
                if sib < layer.len() {
                    p.push(layer[sib]);
                }
                i /= 2;
            }
            p
        })
        .collect();
    (root, proofs)
}

// ═════════════════════════════════════════════════════════════════════════════

#[test]
fn initialize_only_by_upgrade_authority() {
    let mut env = Env::new();
    let rando = Keypair::new();
    env.svm.airdrop(&rando.pubkey(), 10 * SOL).unwrap();
    let ix = env.init_ix(&rando.pubkey());
    assert!(
        env.send(&[ix], &[&rando]).is_err(),
        "front-run init must fail"
    );
    env.initialize();
    let c = env.config();
    assert_eq!(c.admin, env.admin.pubkey());
    assert_eq!(c.token_mint, env.mint);
    assert_eq!(c.router_program, JUPITER_V6_PROGRAM_ID);
    // re-init impossible
    let admin = env.admin.insecure_clone();
    let ix = env.init_ix(&admin.pubkey());
    assert!(env.send(&[ix], &[&admin]).is_err());
}

#[test]
fn revenue_split_50_40_5_5() {
    let mut env = Env::new();
    env.initialize();
    let treasury = env.treasury;
    let targets = [
        pda(&[REWARDS_SEED]),
        pda(&[NFT_RESERVE_SEED]),
        pda(&[BUYBACK_SEED]),
        pda(&[LP_SEED]),
        treasury,
        pda(&[DEV_SEED]),
    ];
    let before: Vec<u64> = targets.iter().map(|k| env.lamports(k)).collect();
    env.fund_revenue(10 * SOL);
    env.split().unwrap();
    let d: Vec<u64> = targets
        .iter()
        .zip(&before)
        .map(|(k, b)| env.lamports(k) - b)
        .collect();
    // rewards 50% (4.5 + 0.5 NFT) | buyback 40% (2/3 swap, 1/3 LP) | treasury 5% | dev 5%
    assert_eq!(
        d,
        vec![
            4_500_000_000,
            500_000_000,
            2_666_666_667,
            1_333_333_333,
            500_000_000,
            500_000_000
        ]
    );
    assert_eq!(d.iter().sum::<u64>(), 10 * SOL);
    assert_eq!(env.registry().total_deposited, 500_000_000);
    let c = env.config();
    assert_eq!(
        (c.total_to_treasury, c.total_to_dev, c.dev_pending),
        (500_000_000, 500_000_000, 500_000_000)
    );
    // Revenue vault drained to its rent floor; nothing left to split.
    assert!(env.split().is_err());
}

#[test]
fn treasury_and_dev_addresses_are_pinned() {
    let mut env = Env::new();
    env.initialize_bare();
    // Dev wallet is set automatically to the hard-coded address
    assert_eq!(env.config().dev_beneficiary, DEV_WALLET);
    env.fund_revenue(SOL);
    // Can't split before the treasury lock exists and is registered
    assert!(env.split().is_err());
    // Only the canonical lock address is accepted
    let admin = env.admin.insecure_clone();
    assert!(env.set_treasury(admin.pubkey()).is_err());
    // …and it must exist
    assert!(
        env.set_treasury(TREASURY_LOCK_ADDRESS).is_err(),
        "missing lock"
    );
    // Unlock must be exactly 2028-01-01 00:00 UTC
    env.put_treasury_lock(TREASURY_UNLOCK_TS - 1);
    assert!(
        env.set_treasury(TREASURY_LOCK_ADDRESS).is_err(),
        "wrong date"
    );
    env.put_treasury_lock(TREASURY_UNLOCK_TS + 1);
    assert!(
        env.set_treasury(TREASURY_LOCK_ADDRESS).is_err(),
        "wrong date"
    );
    env.put_treasury_lock(TREASURY_UNLOCK_TS);
    env.set_treasury(TREASURY_LOCK_ADDRESS).unwrap();
    assert_eq!(token_locks::TimeLock::DISCRIMINATOR, TIMELOCK_DISCRIMINATOR);
    // One-time: can't be set again
    assert!(env.set_treasury(TREASURY_LOCK_ADDRESS).is_err());
    env.treasury = TREASURY_LOCK_ADDRESS;
    let before = env.lamports(&TREASURY_LOCK_ADDRESS);
    env.split().unwrap();
    assert_eq!(env.lamports(&TREASURY_LOCK_ADDRESS) - before, SOL / 20);
}

#[test]
fn dev_sol_releases_on_the_first_of_next_month() {
    let mut env = Env::new();
    env.initialize(); // clock = 2026-12-01
    let dev_pk = env.dev.pubkey();
    env.override_dev_beneficiary(dev_pk);
    env.fund_revenue(20 * SOL);
    env.split().unwrap(); // 1 SOL to dev, December bucket
    assert!(
        env.release_dev().is_err(),
        "December SOL is locked until Jan 1"
    );

    let jan_1_2027 = 1_798_761_600;
    set_clock(&mut env.svm, jan_1_2027 - 1);
    assert!(env.release_dev().is_err(), "Dec 31 23:59:59 → still locked");
    set_clock(&mut env.svm, jan_1_2027);
    env.release_dev().unwrap();
    assert_eq!(env.lamports(&env.dev.pubkey()), SOL);

    // January revenue waits for Feb 1
    env.fund_revenue(20 * SOL);
    env.split().unwrap();
    assert!(env.release_dev().is_err());

    // Dev rotates wallet; only the dev can do it
    let new_dev = Keypair::new().pubkey();
    let dev = env.dev.insecure_clone();
    env.svm.airdrop(&dev.pubkey(), SOL).unwrap();
    let rotate = |signer: Pubkey| Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::RotateDevBeneficiary {
            config: pda(&[CONFIG_SEED]),
            dev_beneficiary: signer,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::RotateDevBeneficiary {
            new_beneficiary: new_dev,
        }
        .data(),
    };
    let admin = env.admin.insecure_clone();
    assert!(env.send(&[rotate(admin.pubkey())], &[&admin]).is_err());
    env.send(&[rotate(dev.pubkey())], &[&dev]).unwrap();

    set_clock(&mut env.svm, 1_801_440_000); // 2027-02-01 00:00 UTC
    env.release_dev().unwrap();
    assert_eq!(env.lamports(&new_dev), SOL);
    assert_eq!(env.config().total_dev_released, 2 * SOL);
}

#[test]
fn bought_tokens_route_50_25_25() {
    let mut env = Env::new();
    env.initialize();
    env.buy_and_route(1_000_000);
    let m = env.mint;
    assert_eq!(
        env.token_balance(&ata(&pda(&[LP_SEED]), &m, &spl_token::ID)),
        500_000
    );
    assert_eq!(
        env.token_balance(&ata(&pda(&[REWARDS_SEED]), &m, &spl_token::ID)),
        250_000
    );
    assert_eq!(
        env.token_balance(&ata(&pda(&[AIRDROP_SEED]), &m, &spl_token::ID)),
        250_000
    );
    assert_eq!(
        env.token_balance(&ata(&pda(&[BUYBACK_SEED]), &m, &spl_token::ID)),
        0
    );
}

#[test]
fn tokens_sent_directly_to_buyback_are_routed_like_bought_tokens() {
    // Game payment contracts send project tokens straight to the buyback PDA's token account
    // (no swap). The next routing crank splits whatever is there, exactly like bought tokens.
    let mut env = Env::new();
    env.initialize();
    let bb = pda(&[BUYBACK_SEED]);
    env.give_tokens(&bb, 300_000); // payment 1
    env.give_tokens(&bb, 100_000); // payment 2
    env.route().unwrap();
    let m = env.mint;
    assert_eq!(
        env.token_balance(&ata(&pda(&[LP_SEED]), &m, &spl_token::ID)),
        200_000
    );
    assert_eq!(
        env.token_balance(&ata(&pda(&[REWARDS_SEED]), &m, &spl_token::ID)),
        100_000
    );
    assert_eq!(
        env.token_balance(&ata(&pda(&[AIRDROP_SEED]), &m, &spl_token::ID)),
        100_000
    );
    assert_eq!(env.token_balance(&ata(&bb, &m, &spl_token::ID)), 0);
    // nothing left → routing refuses until the next payment arrives
    assert!(env.route().is_err());
}

#[test]
fn swaps_must_be_the_only_instruction_in_their_transaction() {
    let mut env = Env::new();
    env.initialize();
    let bb = pda(&[BUYBACK_SEED]);
    let m = env.mint;
    let wsol_mint = anchor_spl::token::spl_token::native_mint::ID;
    // LiteSVM has no native-mint account; add the standard one.
    let mut data = vec![0u8; spl_token::state::Mint::LEN];
    spl_token::state::Mint {
        decimals: 9,
        is_initialized: true,
        ..Default::default()
    }
    .pack_into_slice(&mut data);
    let lamports = env.svm.minimum_balance_for_rent_exemption(data.len());
    env.svm
        .set_account(
            wsol_mint,
            solana_account::Account {
                lamports,
                data,
                owner: spl_token::ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    env.create_ata(&bb, &wsol_mint);
    env.create_ata(&bb, &m);
    env.fund_revenue(10 * SOL);
    env.split().unwrap();
    let k = env.keeper.insecure_clone();
    let buyback = |data: Vec<u8>| Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::ExecuteBuyback {
            config: pda(&[CONFIG_SEED]),
            keeper: k.pubkey(),
            ops: pda(&[OPS_SEED]),
            instructions_sysvar: solana_instructions_sysvar::ID,
            buyback_vault: bb,
            buyback_wsol: ata(&bb, &wsol_mint, &spl_token::ID),
            buyback_token: ata(&bb, &m, &spl_token::ID),
            token_mint: m,
            wsol_mint,
            oracle: None,
            pool: None,
            pool_base_vault: None,
            pool_quote_vault: None,
            router_program: JUPITER_V6_PROGRAM_ID,
            token_program: spl_token::ID,
            spl_token_program: spl_token::ID,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data,
    };
    let data = buyback_splitter::instruction::ExecuteBuyback {
        amount_in: SOL,
        min_tokens_out: 1,
        router_data: vec![],
    }
    .data();
    // A keeper trying to move the price in the same transaction is refused before any swap.
    let pump_price = system_instruction::transfer(&k.pubkey(), &k.pubkey(), 1);
    let err = env
        .send(&[pump_price, buyback(data.clone())], &[&k])
        .unwrap_err();
    assert!(err.contains("NotSoleInstruction"), "{err}");
    let err = env
        .send(
            &[
                buyback(data.clone()),
                system_instruction::transfer(&k.pubkey(), &k.pubkey(), 2),
            ],
            &[&k],
        )
        .unwrap_err();
    assert!(err.contains("NotSoleInstruction"), "{err}");
    // Alone (plus compute budget) it passes the guard and reaches the router CPI
    // (which fails here only because LiteSVM has no Jupiter program).
    let err = env.send(&[buyback(data)], &[&k]).unwrap_err();
    assert!(
        !err.contains("NotSoleInstruction") && !err.contains("Cooldown"),
        "{err}"
    );
}

fn set_quote_vault(env: &mut Env, amount: u64) {
    let p = buyback_splitter::pumpswap::derive_canonical_pool(&env.mint, &spl_token::ID);
    let mut acc = env.svm.get_account(&p.quote_vault).unwrap();
    let mut ta = spl_token::state::Account::unpack(&acc.data).unwrap();
    ta.amount = amount;
    ta.pack_into_slice(&mut acc.data);
    env.svm.set_account(p.quote_vault, acc).unwrap();
}

#[test]
fn pre_graduation_buybacks_can_never_be_enabled() {
    // Audit fix: without a pool there is no oracle and no 1%-of-pool cap, so `initialize`
    // refuses allow_pre_graduation_buyback = true outright.
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let mut ix = env.init_ix(&admin.pubkey());
    let mut p = default_params();
    p.allow_pre_graduation_buyback = true;
    ix.data = buyback_splitter::instruction::Initialize {
        params: p,
        keeper: env.keeper.pubkey(),
        publisher: env.publisher.pubkey(),
        guardian: env.guardian.pubkey(),
    }
    .data();
    assert!(env
        .send(&[ix], &[&admin])
        .unwrap_err()
        .contains("InvalidParam"));
    env.initialize();
    assert!(!env.config().params.allow_pre_graduation_buyback);
}

#[test]
fn prefunded_ops_and_oracle_pdas_cannot_brick_swaps() {
    let mut env = Env::new();
    env.initialize();
    stage_graduation(&mut env, 1_000_000_000_000_000, 100_000_000_000);
    let p = buyback_splitter::pumpswap::derive_canonical_pool(&env.mint, &spl_token::ID);
    let k = env.keeper.insecure_clone();
    let record = Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::RecordPrice {
            config: pda(&[CONFIG_SEED]),
            oracle: pda(&[ORACLE_SEED]),
            pool: p.pool,
            pool_base_vault: p.base_vault,
            pool_quote_vault: p.quote_vault,
            payer: k.pubkey(),
            instructions_sysvar: solana_instructions_sysvar::ID,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::RecordPrice {}.data(),
    };
    // buyback instruction against the staged pool
    let bb = pda(&[BUYBACK_SEED]);
    let m = env.mint;
    let wsol_mint = anchor_spl::token::spl_token::native_mint::ID;
    let mut data = vec![0u8; spl_token::state::Mint::LEN];
    spl_token::state::Mint {
        decimals: 9,
        is_initialized: true,
        ..Default::default()
    }
    .pack_into_slice(&mut data);
    let lamports = env.svm.minimum_balance_for_rent_exemption(data.len());
    env.svm
        .set_account(
            wsol_mint,
            solana_account::Account {
                lamports,
                data,
                owner: spl_token::ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    env.create_ata(&bb, &wsol_mint);
    env.create_ata(&bb, &m);
    env.fund_revenue(10 * SOL);
    env.split().unwrap();
    let buyback = Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::ExecuteBuyback {
            config: pda(&[CONFIG_SEED]),
            keeper: k.pubkey(),
            ops: pda(&[OPS_SEED]),
            instructions_sysvar: solana_instructions_sysvar::ID,
            buyback_vault: bb,
            buyback_wsol: ata(&bb, &wsol_mint, &spl_token::ID),
            buyback_token: ata(&bb, &m, &spl_token::ID),
            token_mint: m,
            wsol_mint,
            oracle: Some(pda(&[ORACLE_SEED])),
            pool: Some(p.pool),
            pool_base_vault: Some(p.base_vault),
            pool_quote_vault: Some(p.quote_vault),
            router_program: PUMPSWAP_PROGRAM_ID,
            token_program: spl_token::ID,
            spl_token_program: spl_token::ID,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::ExecuteBuyback {
            amount_in: SOL,
            min_tokens_out: 1,
            router_data: vec![],
        }
        .data(),
    };

    // Audit claim: sending lamports to the deterministic ops / oracle PDAs before their first use
    // makes `init_if_needed` fail forever. Pre-fund both (system-owned, 1 lamport) and check.
    for key in [pda(&[OPS_SEED]), pda(&[ORACLE_SEED])] {
        env.svm
            .set_account(
                key,
                solana_account::Account {
                    lamports: 1,
                    data: vec![],
                    owner: anchor_lang::system_program::ID,
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
    }
    env.send(std::slice::from_ref(&record), &[&k])
        .expect("record_price must still create the pre-funded oracle");
    assert_eq!(
        env.svm.get_account(&pda(&[ORACLE_SEED])).unwrap().owner,
        buyback_splitter::ID
    );
    // buyback gets past ops creation and the cooldown, and stops at the oracle (only 1 sample)
    let err = env.send(std::slice::from_ref(&buyback), &[&k]).unwrap_err();
    assert!(
        err.contains("OracleStale") && !err.contains("AlreadyInUse"),
        "{err}"
    );
}

#[test]
fn oracle_guards_swaps_against_price_manipulation() {
    let mut env = Env::new();
    env.initialize();
    stage_graduation(&mut env, 1_000_000_000_000_000, 100_000_000_000);
    let p = buyback_splitter::pumpswap::derive_canonical_pool(&env.mint, &spl_token::ID);
    let k = env.keeper.insecure_clone();
    let record = Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::RecordPrice {
            config: pda(&[CONFIG_SEED]),
            oracle: pda(&[ORACLE_SEED]),
            pool: p.pool,
            pool_base_vault: p.base_vault,
            pool_quote_vault: p.quote_vault,
            payer: k.pubkey(),
            instructions_sysvar: solana_instructions_sysvar::ID,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::RecordPrice {}.data(),
    };
    // buyback instruction against the staged pool
    let bb = pda(&[BUYBACK_SEED]);
    let m = env.mint;
    let wsol_mint = anchor_spl::token::spl_token::native_mint::ID;
    let mut data = vec![0u8; spl_token::state::Mint::LEN];
    spl_token::state::Mint {
        decimals: 9,
        is_initialized: true,
        ..Default::default()
    }
    .pack_into_slice(&mut data);
    let lamports = env.svm.minimum_balance_for_rent_exemption(data.len());
    env.svm
        .set_account(
            wsol_mint,
            solana_account::Account {
                lamports,
                data,
                owner: spl_token::ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    env.create_ata(&bb, &wsol_mint);
    env.create_ata(&bb, &m);
    env.fund_revenue(10 * SOL);
    env.split().unwrap();
    let buyback = Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::ExecuteBuyback {
            config: pda(&[CONFIG_SEED]),
            keeper: k.pubkey(),
            ops: pda(&[OPS_SEED]),
            instructions_sysvar: solana_instructions_sysvar::ID,
            buyback_vault: bb,
            buyback_wsol: ata(&bb, &wsol_mint, &spl_token::ID),
            buyback_token: ata(&bb, &m, &spl_token::ID),
            token_mint: m,
            wsol_mint,
            oracle: Some(pda(&[ORACLE_SEED])),
            pool: Some(p.pool),
            pool_base_vault: Some(p.base_vault),
            pool_quote_vault: Some(p.quote_vault),
            router_program: PUMPSWAP_PROGRAM_ID,
            token_program: spl_token::ID,
            spl_token_program: spl_token::ID,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::ExecuteBuyback {
            amount_in: SOL,
            min_tokens_out: 1,
            router_data: vec![],
        }
        .data(),
    };

    // Only the keeper may record prices (outsiders can't poison the window).
    let outsider = Keypair::new();
    env.svm.airdrop(&outsider.pubkey(), SOL).unwrap();
    let mut rogue = record.clone();
    for m in rogue.accounts.iter_mut() {
        if m.pubkey == k.pubkey() {
            m.pubkey = outsider.pubkey();
        }
    }
    assert!(env
        .send(&[rogue], &[&outsider])
        .unwrap_err()
        .contains("Unauthorized"));
    // Recording must be alone in its transaction, and at most once a minute.
    let noise = system_instruction::transfer(&k.pubkey(), &k.pubkey(), 1);
    assert!(env
        .send(&[noise, record.clone()], &[&k])
        .unwrap_err()
        .contains("NotSoleInstruction"));
    env.send(std::slice::from_ref(&record), &[&k]).unwrap();
    assert!(env
        .send(std::slice::from_ref(&record), &[&k])
        .unwrap_err()
        .contains("OracleTooSoon"));
    // Too few samples → swaps refused (fail closed).
    assert!(env
        .send(std::slice::from_ref(&buyback), &[&k])
        .unwrap_err()
        .contains("OracleStale"));
    let mut t = T0;
    for _ in 0..10 {
        t += 60;
        set_clock(&mut env.svm, t);
        env.send(std::slice::from_ref(&record), &[&k]).unwrap();
    }
    // Stable price → the oracle passes and the swap proceeds to the router CPI
    // (which fails here only because LiteSVM has no PumpSwap program).
    let err = env.send(std::slice::from_ref(&buyback), &[&k]).unwrap_err();
    assert!(!err.contains("Oracle"), "{err}");
    // Someone pumps the pool 10% → refused.
    set_quote_vault(&mut env, 110_000_000_000);
    assert!(env
        .send(std::slice::from_ref(&buyback), &[&k])
        .unwrap_err()
        .contains("OracleDeviation"));
    // Within 5% → allowed through the oracle.
    set_quote_vault(&mut env, 104_000_000_000);
    let err = env.send(std::slice::from_ref(&buyback), &[&k]).unwrap_err();
    assert!(
        !err.contains("Oracle") && !err.contains("SwapTooLarge"),
        "{err}"
    );
    // A swap bigger than 1% of the pool's effective SOL reserve is refused (here 1.04 SOL max).
    let mut big = buyback.clone();
    big.data = buyback_splitter::instruction::ExecuteBuyback {
        amount_in: 1_100_000_000,
        min_tokens_out: 1,
        router_data: vec![],
    }
    .data();
    assert!(env
        .send(&[big], &[&k])
        .unwrap_err()
        .contains("SwapTooLarge"));
    // 31 minutes with no new samples → stale, refused.
    set_clock(&mut env.svm, t + 31 * 60);
    assert!(env
        .send(&[buyback], &[&k])
        .unwrap_err()
        .contains("OracleStale"));
}

/// Places a fake canonical PumpSwap pool (owned by PumpSwap) with the given reserves
/// and registers graduation, so routing can read a live pool ratio.
fn stage_graduation(env: &mut Env, base_reserve: u64, quote_reserve: u64) {
    let p = buyback_splitter::pumpswap::derive_canonical_pool(&env.mint, &spl_token::ID);
    let acct = |owner: Pubkey, data: Vec<u8>, svm: &LiteSVM| solana_account::Account {
        lamports: svm.minimum_balance_for_rent_exemption(data.len()).max(1),
        data,
        owner,
        executable: false,
        rent_epoch: 0,
    };
    let pool_acc = acct(PUMPSWAP_PROGRAM_ID, vec![0u8; 300], &env.svm); // virtual_quote_reserves = 0
    env.svm.set_account(p.pool, pool_acc).unwrap();
    let token_acc = |mint: Pubkey, amount: u64| {
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account {
            mint,
            owner: p.pool,
            amount,
            state: spl_token::state::AccountState::Initialized,
            ..Default::default()
        }
        .pack_into_slice(&mut data);
        data
    };
    let base = acct(spl_token::ID, token_acc(env.mint, base_reserve), &env.svm);
    env.svm.set_account(p.base_vault, base).unwrap();
    let quote = acct(spl_token::ID, token_acc(WSOL_MINT, quote_reserve), &env.svm);
    env.svm.set_account(p.quote_vault, quote).unwrap();
    let k = env.keeper.insecure_clone();
    let ix = Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::RegisterGraduation {
            config: pda(&[CONFIG_SEED]),
            pool: p.pool,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::RegisterGraduation {}.data(),
    };
    env.send(&[ix], &[&k]).unwrap();
    assert!(env.config().graduated);
}

#[test]
fn post_graduation_lp_tokens_match_lp_sol() {
    let mut env = Env::new();
    env.initialize();
    env.fund_revenue(10 * SOL); // LP vault gets 1/3 of 40% = 1.333.. SOL
    env.split().unwrap();
    // Pool: 1_000_000_000 tokens per 1 SOL
    stage_graduation(&mut env, 1_000_000_000_000_000, 1_000_000_000_000);
    let lp_sol = env.lamports(&pda(&[LP_SEED])) - env.svm.minimum_balance_for_rent_exemption(0);
    let needed = lp_sol as u128 * 1_000; // tokens per lamport
    let bought = 5_000_000_000_000u64; // more than needed
                                       // Audit fix: routing after graduation obeys the oracle like the swaps and the LP deposit.
    env.give_tokens(&pda(&[BUYBACK_SEED]), bought);
    let e = env.route().unwrap_err();
    assert!(
        e.contains("OracleStale") || e.contains("AccountNotInitialized"),
        "no oracle yet → routing waits: {e}"
    );
    env.record_prices(10, T0);
    // Someone dumps the pool (quote −10%) to skew the LP / rewards / airdrop split → refused.
    set_quote_vault(&mut env, 900_000_000_000);
    assert!(env.route().unwrap_err().contains("OracleDeviation"));
    set_quote_vault(&mut env, 1_000_000_000_000);
    env.route().unwrap();
    let m = env.mint;
    let lp = env.token_balance(&ata(&pda(&[LP_SEED]), &m, &spl_token::ID));
    assert_eq!(
        lp as u128, needed,
        "LP gets exactly the tokens matching its SOL"
    );
    let ad = env.token_balance(&ata(&pda(&[AIRDROP_SEED]), &m, &spl_token::ID));
    let rw = env.token_balance(&ata(&pda(&[REWARDS_SEED]), &m, &spl_token::ID));
    assert_eq!(ad + rw + lp, bought);
    assert!(ad.abs_diff(rw) <= 1, "remainder split 50/50");
    // LP already matched → next buy goes entirely to airdrop/rewards
    env.buy_and_route(1_000_000);
    assert_eq!(
        env.token_balance(&ata(&pda(&[LP_SEED]), &m, &spl_token::ID)),
        lp
    );
}

#[test]
fn weekly_game_rewards_pay_tokens_only() {
    let mut env = Env::new();
    env.initialize();
    env.fund_revenue(10 * SOL); // → 4.5 SOL to rewards vault (hourly holder SOL, not weekly)
    env.split().unwrap();
    env.buy_and_route(4_000_000); // → 1_000_000 tokens to rewards vault

    let players: Vec<Pubkey> = (0..5).map(|_| Keypair::new().pubkey()).collect();
    let pay: Vec<u64> = vec![200_000, 100_000, 50_000, 20_000, 10_000];
    let leaves: Vec<[u8; 32]> = players
        .iter()
        .zip(&pay)
        .enumerate()
        .map(|(i, (h, t))| math::leaf_hash(KIND_WEEKLY, 1, i as u32, h, 0, *t))
        .collect();
    let (root, proofs) = build_tree(&leaves);
    let total_tok: u64 = pay.iter().sum();

    // Weekly is tokens only: any SOL is refused; it may pay out 100% of the free tokens, never more
    assert!(env
        .publish(KIND_WEEKLY, 1, 5, root, 1, total_tok)
        .unwrap_err()
        .contains("WrongPayoutAsset"));
    assert!(
        env.publish(KIND_WEEKLY, 1, 5, root, 0, 1_000_001)
            .unwrap_err()
            .contains("PayoutCapExceeded"),
        "weekly cap = 100% of free tokens"
    );
    // Wrong epoch is rejected
    assert!(env.publish(KIND_WEEKLY, 2, 5, root, 0, total_tok).is_err());
    env.publish(KIND_WEEKLY, 1, 5, root, 0, total_tok).unwrap();
    assert_eq!(env.config().rewards_token_committed, total_tok);
    assert_eq!(env.config().rewards_sol_committed, 0);

    // 24h veto window: claims not open yet
    assert!(env
        .claim(KIND_WEEKLY, 1, 0, &players[0], 0, pay[0], proofs[0].clone())
        .is_err());
    set_clock(&mut env.svm, T0 + 24 * 3600 - 1);
    assert!(env
        .claim(KIND_WEEKLY, 1, 0, &players[0], 0, pay[0], proofs[0].clone())
        .is_err());
    set_clock(&mut env.svm, T0 + 24 * 3600);

    for i in 0..5 {
        env.claim(
            KIND_WEEKLY,
            1,
            i as u32,
            &players[i],
            0,
            pay[i],
            proofs[i].clone(),
        )
        .unwrap();
        assert_eq!(env.lamports(&players[i]), 0, "weekly pays no SOL");
        assert_eq!(
            env.token_balance(&ata(&players[i], &env.mint, &spl_token::ID)),
            pay[i]
        );
    }
    // Double claim / inflated amount / wrong claimant all fail
    assert!(env
        .claim(KIND_WEEKLY, 1, 0, &players[0], 0, pay[0], proofs[0].clone())
        .is_err());
    assert!(env
        .claim(
            KIND_WEEKLY,
            1,
            1,
            &players[1],
            0,
            pay[1] * 2,
            proofs[1].clone()
        )
        .is_err());
    let thief = Keypair::new().pubkey();
    assert!(env
        .claim(KIND_WEEKLY, 1, 2, &thief, 0, pay[2], proofs[2].clone())
        .is_err());
    assert_eq!(env.config().rewards_token_committed, 0);

    // Cadence: next weekly epoch not allowed before 6 days
    let leaf = math::leaf_hash(KIND_WEEKLY, 2, 0, &players[0], 0, 1);
    assert!(env.publish(KIND_WEEKLY, 2, 1, leaf, 0, 1).is_err());
    set_clock(&mut env.svm, T0 + 7 * DAY);
    env.publish(KIND_WEEKLY, 2, 1, leaf, 0, 1).unwrap();
}

#[test]
fn hourly_holder_rewards_pay_sol_only() {
    let mut env = Env::new();
    env.initialize();
    env.fund_revenue(10 * SOL); // → 4.5 SOL to rewards vault
    env.split().unwrap();
    env.buy_and_route(4_000_000); // → 1_000_000 tokens to rewards vault (weekly, untouched here)
    let free = 4_500_000_000u64; // the rewards vault's SOL above rent

    let holders: Vec<Pubkey> = (0..3).map(|_| Keypair::new().pubkey()).collect();
    let pay: Vec<u64> = vec![2_000_000_000, 1_000_000_000, 375_000_000]; // 3.375 SOL = exactly 75% of 4.5
    let leaves: Vec<[u8; 32]> = holders
        .iter()
        .zip(&pay)
        .enumerate()
        .map(|(i, (h, s))| math::leaf_hash(KIND_HOURLY, 1, i as u32, h, *s, 0))
        .collect();
    let (root, proofs) = build_tree(&leaves);
    let total: u64 = pay.iter().sum();
    assert_eq!(total, free / 4 * 3);

    // SOL only, and at most 75% of the free SOL per hourly root
    assert!(env
        .publish(KIND_HOURLY, 1, 3, root, total, 1)
        .unwrap_err()
        .contains("WrongPayoutAsset"));
    assert!(env
        .publish(KIND_HOURLY, 1, 3, root, total + 1, 0)
        .unwrap_err()
        .contains("PayoutCapExceeded"));
    env.publish(KIND_HOURLY, 1, 3, root, total, 0).unwrap();
    assert_eq!(env.config().rewards_sol_committed, total);

    // 1h veto window
    set_clock(&mut env.svm, T0 + 3600 - 1);
    assert!(env
        .claim(KIND_HOURLY, 1, 0, &holders[0], pay[0], 0, proofs[0].clone())
        .is_err());
    set_clock(&mut env.svm, T0 + 3600);
    for i in 0..3 {
        env.claim(
            KIND_HOURLY,
            1,
            i as u32,
            &holders[i],
            pay[i],
            0,
            proofs[i].clone(),
        )
        .unwrap();
        assert_eq!(env.lamports(&holders[i]), pay[i]);
        assert_eq!(
            env.token_balance(&ata(&holders[i], &env.mint, &spl_token::ID)),
            0,
            "hourly pays no tokens"
        );
    }
    assert!(
        env.claim(KIND_HOURLY, 1, 0, &holders[0], pay[0], 0, proofs[0].clone())
            .is_err(),
        "no double pay"
    );
    let c = env.config();
    assert_eq!((c.rewards_sol_committed, c.total_sol_claimed), (0, total));

    // Cadence: the next hourly root needs ~1h (55 min floor); the weekly token slot is independent
    let leaf = math::leaf_hash(KIND_HOURLY, 2, 0, &holders[0], 1, 0);
    set_clock(&mut env.svm, T0 + 54 * 60);
    assert!(env.publish(KIND_HOURLY, 2, 1, leaf, 1, 0).is_err());
    set_clock(&mut env.svm, T0 + 55 * 60);
    env.publish(KIND_HOURLY, 2, 1, leaf, 1, 0).unwrap();
    let w = math::leaf_hash(KIND_WEEKLY, 1, 0, &holders[0], 0, 1);
    env.publish(KIND_WEEKLY, 1, 1, w, 0, 1).unwrap();
}

#[test]
fn daily_airdrop_tokens_only_and_revocable() {
    let mut env = Env::new();
    env.initialize();
    env.buy_and_route(4_000_000); // → 1_000_000 tokens to airdrop vault
    let players: Vec<Pubkey> = (0..3).map(|_| Keypair::new().pubkey()).collect();
    let leaves: Vec<[u8; 32]> = players
        .iter()
        .enumerate()
        .map(|(i, p)| math::leaf_hash(KIND_DAILY, 1, i as u32, p, 0, 10_000))
        .collect();
    let (root, proofs) = build_tree(&leaves);

    // Daily cannot carry SOL, and may pay out up to 100% of the free airdrop balance (1_000_000 here)
    assert!(env.publish(KIND_DAILY, 1, 3, root, 1, 30_000).is_err());
    assert!(
        env.publish(KIND_DAILY, 1, 3, root, 0, 1_000_001)
            .unwrap_err()
            .contains("PayoutCapExceeded"),
        "daily cap = 100% of free tokens"
    );
    env.publish(KIND_DAILY, 1, 3, root, 0, 30_000).unwrap();

    // Admin revokes a bad root during the challenge period
    let admin = env.admin.insecure_clone();
    let dist = pda(&[DISTRIBUTION_SEED, &[KIND_DAILY], &1u64.to_le_bytes()]);
    let revoke = Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::RevokeDistribution {
            config: pda(&[CONFIG_SEED]),
            authority: admin.pubkey(),
            distribution: dist,
            rent_payer: env.publisher.pubkey(),
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::RevokeDistribution {}.data(),
    };
    env.send(&[revoke], &[&admin]).unwrap();
    assert!(env
        .svm
        .get_account(&dist)
        .map(|a| a.lamports == 0)
        .unwrap_or(true));
    assert_eq!(env.config().airdrop_token_committed, 0);

    // Corrected root as epoch 2: claims refused inside the 4h veto window, open after it
    let leaves: Vec<[u8; 32]> = players
        .iter()
        .enumerate()
        .map(|(i, p)| math::leaf_hash(KIND_DAILY, 2, i as u32, p, 0, 10_000))
        .collect();
    let (root, proofs2) = build_tree(&leaves);
    drop(proofs);
    env.publish(KIND_DAILY, 2, 3, root, 0, 30_000).unwrap();
    set_clock(&mut env.svm, T0 + 4 * 3600 - 1);
    assert!(
        env.claim(KIND_DAILY, 2, 0, &players[0], 0, 10_000, proofs2[0].clone())
            .is_err(),
        "4h veto window"
    );
    set_clock(&mut env.svm, T0 + 4 * 3600);
    for i in 0..3 {
        env.claim(
            KIND_DAILY,
            2,
            i as u32,
            &players[i],
            0,
            10_000,
            proofs2[i].clone(),
        )
        .unwrap();
        assert_eq!(
            env.token_balance(&ata(&players[i], &env.mint, &spl_token::ID)),
            10_000
        );
    }
}

#[test]
fn nft_drip_pays_point_two_percent_per_nft() {
    let mut env = Env::new();
    env.initialize();
    env.fund_revenue(20 * SOL); // rewards side 10 SOL → NFT reserve 1 SOL → 0.02 SOL / NFT
    env.split().unwrap();

    // Real NFT in slot 7, placeholder mints elsewhere
    let holder = Keypair::new();
    env.svm.airdrop(&holder.pubkey(), SOL).unwrap();
    let nft = env.create_mint(0, 0);
    let holder_ata = env.create_ata(&holder.pubkey(), &nft);
    let admin = env.admin.insecure_clone();
    let mint_ix =
        spl_token::instruction::mint_to(&spl_token::ID, &nft, &holder_ata, &admin.pubkey(), &[], 1)
            .unwrap();
    env.send(&[mint_ix], &[&admin]).unwrap();

    let mut mints: Vec<Pubkey> = (0..NFT_COUNT).map(|_| Keypair::new().pubkey()).collect();
    mints[7] = nft;
    let manage = |data: Vec<u8>| Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::ManageNfts {
            config: pda(&[CONFIG_SEED]),
            admin: admin.pubkey(),
            nft_registry: pda(&[NFT_REGISTRY_SEED]),
        }
        .to_account_metas(None),
        data,
    };
    env.send(
        &[manage(
            buyback_splitter::instruction::RegisterNfts {
                start: 0,
                mints: mints[..25].to_vec(),
            }
            .data(),
        )],
        &[&admin],
    )
    .unwrap();
    env.send(
        &[manage(
            buyback_splitter::instruction::RegisterNfts {
                start: 25,
                mints: mints[25..].to_vec(),
            }
            .data(),
        )],
        &[&admin],
    )
    .unwrap();

    let claim_ix = Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::ClaimNftDrip {
            config: pda(&[CONFIG_SEED]),
            nft_registry: pda(&[NFT_REGISTRY_SEED]),
            nft_reserve: pda(&[NFT_RESERVE_SEED]),
            holder: holder.pubkey(),
            nft_mint: nft,
            nft_token: holder_ata,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::ClaimNftDrip { index: 7 }.data(),
    };
    // Not claimable before finalize
    assert!(env
        .send(std::slice::from_ref(&claim_ix), &[&holder])
        .is_err());
    env.send(
        &[manage(
            buyback_splitter::instruction::FinalizeNfts {}.data(),
        )],
        &[&admin],
    )
    .unwrap();
    // Registry is now immutable
    assert!(env
        .send(
            &[manage(
                buyback_splitter::instruction::RegisterNfts {
                    start: 0,
                    mints: vec![nft]
                }
                .data()
            )],
            &[&admin]
        )
        .is_err());

    let b0 = env.lamports(&holder.pubkey());
    env.send(std::slice::from_ref(&claim_ix), &[&holder])
        .unwrap();
    let got = env.lamports(&holder.pubkey()) + 5_000 - b0; // + tx fee
    assert_eq!(got, 20_000_000); // 0.02 SOL = 0.2% of 10 SOL rewards
    assert!(
        env.send(std::slice::from_ref(&claim_ix), &[&holder])
            .is_err(),
        "nothing new to claim"
    );

    // More revenue later → more drip for the same NFT
    env.fund_revenue(20 * SOL);
    env.split().unwrap();
    let b1 = env.lamports(&holder.pubkey());
    env.send(&[claim_ix], &[&holder]).unwrap();
    assert_eq!(env.lamports(&holder.pubkey()) + 5_000 - b1, 20_000_000);
}

// ─────────────────────────────── token_locks ───────────────────────────────

#[test]
fn treasury_timelock_locked_until_2028_then_multisig_controlled() {
    // admin = the Squads multisig vault in production
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let seed = 1u64;
    let lock = locks_pda(&[
        token_locks::TIMELOCK_SEED,
        admin.pubkey().as_ref(),
        &seed.to_le_bytes(),
    ]);
    let create = |unlock_ts: i64, authority: Pubkey| Instruction {
        program_id: token_locks::ID,
        accounts: token_locks::accounts::CreateTimeLock {
            creator: admin.pubkey(),
            timelock: lock,
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: token_locks::instruction::CreateTimelock {
            seed,
            unlock_ts,
            authority,
        }
        .data(),
    };
    let unlock = TREASURY_UNLOCK_TS;
    assert!(
        env.send(&[create(T0 - 1, admin.pubkey())], &[&admin])
            .is_err(),
        "past unlock refused"
    );
    assert!(
        env.send(&[create(unlock, Pubkey::default())], &[&admin])
            .is_err(),
        "empty authority refused"
    );
    env.send(&[create(unlock, admin.pubkey())], &[&admin])
        .unwrap();
    assert!(
        env.send(&[create(unlock + 1, admin.pubkey())], &[&admin])
            .is_err(),
        "can't re-create"
    );
    let vault = env.give_tokens(&lock, 50_000_000);
    env.svm.airdrop(&lock, 3 * SOL).unwrap(); // 5% SOL share lands here
    let mint = env.mint;
    let dest = ata(&admin.pubkey(), &mint, &spl_token::ID);

    let withdraw_tokens = |authority: Pubkey| Instruction {
        program_id: token_locks::ID,
        accounts: token_locks::accounts::WithdrawTimeLockTokens {
            timelock: lock,
            authority,
            mint,
            vault,
            destination: dest,
            token_program: spl_token::ID,
        }
        .to_account_metas(None),
        data: token_locks::instruction::WithdrawTimelockTokens { amount: 1 }.data(),
    };
    let withdraw_sol = |authority: Pubkey, to: Pubkey, amount: u64| Instruction {
        program_id: token_locks::ID,
        accounts: token_locks::accounts::WithdrawTimeLockSol {
            timelock: lock,
            authority,
            destination: to,
        }
        .to_account_metas(None),
        data: token_locks::instruction::WithdrawTimelockSol { amount }.data(),
    };
    let propose = |authority: Pubkey, new_authority: Pubkey| Instruction {
        program_id: token_locks::ID,
        accounts: token_locks::accounts::TimeLockAuthority {
            timelock: lock,
            authority,
        }
        .to_account_metas(None),
        data: token_locks::instruction::ProposeTimelockAuthority { new_authority }.data(),
    };
    let accept = |new_authority: Pubkey| Instruction {
        program_id: token_locks::ID,
        accounts: token_locks::accounts::AcceptTimeLockAuthority {
            timelock: lock,
            new_authority,
        }
        .to_account_metas(None),
        data: token_locks::instruction::AcceptTimelockAuthority {}.data(),
    };
    let outsider = Keypair::new();
    env.svm.airdrop(&outsider.pubkey(), SOL).unwrap();

    // 1. Nobody — not even the multisig — can withdraw before 2028-01-01.
    assert!(
        env.send(&[withdraw_tokens(admin.pubkey())], &[&admin])
            .is_err(),
        "locked"
    );
    assert!(
        env.send(
            &[withdraw_sol(admin.pubkey(), admin.pubkey(), SOL)],
            &[&admin]
        )
        .is_err(),
        "locked"
    );
    set_clock(&mut env.svm, unlock - 1);
    assert!(
        env.send(
            &[withdraw_sol(admin.pubkey(), admin.pubkey(), SOL)],
            &[&admin]
        )
        .is_err(),
        "1 s early"
    );
    // 2. Outsiders can never withdraw or nominate.
    set_clock(&mut env.svm, unlock + DAY);
    assert!(env
        .send(
            &[withdraw_sol(outsider.pubkey(), outsider.pubkey(), SOL)],
            &[&outsider]
        )
        .is_err());
    assert!(env
        .send(
            &[propose(outsider.pubkey(), outsider.pubkey())],
            &[&outsider]
        )
        .is_err());
    // 3. After unlock the authority (multisig) can withdraw SOL and tokens, never below rent.
    env.send(&[withdraw_tokens(admin.pubkey())], &[&admin])
        .unwrap();
    assert_eq!(env.token_balance(&vault), 50_000_000 - 1);
    let before = env.lamports(&admin.pubkey());
    env.send(
        &[withdraw_sol(admin.pubkey(), admin.pubkey(), SOL)],
        &[&admin],
    )
    .unwrap();
    assert_eq!(env.lamports(&admin.pubkey()) + 5_000 - before, SOL);
    let all = env.lamports(&lock);
    assert!(
        env.send(
            &[withdraw_sol(admin.pubkey(), admin.pubkey(), all)],
            &[&admin]
        )
        .is_err(),
        "rent floor"
    );

    // 4. Hand-over (e.g. to a future DAO governance): nominate → wait 7 days → nominee signs.
    set_clock(&mut env.svm, T0);
    let next = Keypair::new();
    env.svm.airdrop(&next.pubkey(), SOL).unwrap();
    env.send(&[propose(admin.pubkey(), next.pubkey())], &[&admin])
        .unwrap();
    assert!(
        env.send(&[accept(outsider.pubkey())], &[&outsider])
            .is_err(),
        "only the nominee"
    );
    set_clock(&mut env.svm, T0 + 7 * DAY - 1);
    assert!(
        env.send(&[accept(next.pubkey())], &[&next]).is_err(),
        "7-day delay"
    );
    // a nomination can be cancelled
    env.send(&[propose(admin.pubkey(), Pubkey::default())], &[&admin])
        .unwrap();
    set_clock(&mut env.svm, T0 + 8 * DAY);
    assert!(
        env.send(&[accept(next.pubkey())], &[&next]).is_err(),
        "cancelled"
    );
    env.send(&[propose(admin.pubkey(), next.pubkey())], &[&admin])
        .unwrap();
    set_clock(&mut env.svm, T0 + 15 * DAY);
    env.send(&[accept(next.pubkey())], &[&next]).unwrap();
    // the old authority has no power left; the new one is still bound by the unlock date
    assert!(env
        .send(&[propose(admin.pubkey(), admin.pubkey())], &[&admin])
        .is_err());
    assert!(
        env.send(&[withdraw_sol(next.pubkey(), next.pubkey(), SOL)], &[&next])
            .is_err(),
        "still locked"
    );
    set_clock(&mut env.svm, unlock);
    assert!(
        env.send(
            &[withdraw_sol(admin.pubkey(), admin.pubkey(), SOL)],
            &[&admin]
        )
        .is_err(),
        "old authority"
    );
    env.send(
        &[withdraw_sol(next.pubkey(), next.pubkey(), SOL / 2)],
        &[&next],
    )
    .unwrap();
}

fn revoke_ix(authority: &Pubkey, kind: u8, epoch: u64, rent_payer: &Pubkey) -> Instruction {
    Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::RevokeDistribution {
            config: pda(&[CONFIG_SEED]),
            authority: *authority,
            distribution: pda(&[DISTRIBUTION_SEED, &[kind], &epoch.to_le_bytes()]),
            rent_payer: *rent_payer,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::RevokeDistribution {}.data(),
    }
}

fn guardian_ix(authority: &Pubkey, role: u8) -> Instruction {
    Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::GuardianOrAdmin {
            config: pda(&[CONFIG_SEED]),
            authority: *authority,
        }
        .to_account_metas(None),
        data: buyback_splitter::instruction::DisableRole { role }.data(),
    }
}

fn admin_ix(admin: &Pubkey, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: buyback_splitter::ID,
        accounts: buyback_splitter::accounts::AdminOnly {
            config: pda(&[CONFIG_SEED]),
            admin: *admin,
        }
        .to_account_metas(None),
        data,
    }
}

/// The guardian (no time lock) can veto a root inside its window and switch off a stolen bot key
/// immediately; it can't do anything else. Outsiders and the bots themselves can't.
#[test]
fn guardian_revokes_roots_and_disables_bot_keys() {
    let mut env = Env::new();
    env.initialize();
    env.buy_and_route(4_000_000); // → 1_000_000 tokens to the airdrop vault
    let players: Vec<Pubkey> = (0..3).map(|_| Keypair::new().pubkey()).collect();
    let leaves: Vec<[u8; 32]> = players
        .iter()
        .enumerate()
        .map(|(i, p)| math::leaf_hash(KIND_DAILY, 1, i as u32, p, 0, 10_000))
        .collect();
    let (root, _) = build_tree(&leaves);
    env.publish(KIND_DAILY, 1, 3, root, 0, 30_000).unwrap();
    assert_eq!(env.config().airdrop_token_committed, 30_000);

    let (guardian, publisher, keeper) = (
        env.guardian.insecure_clone(),
        env.publisher.insecure_clone(),
        env.keeper.insecure_clone(),
    );
    let pubk = publisher.pubkey();
    // a bot (or anyone else) can't revoke
    let e = env
        .send(
            &[revoke_ix(&keeper.pubkey(), KIND_DAILY, 1, &pubk)],
            &[&keeper],
        )
        .unwrap_err();
    assert!(e.contains("Unauthorized"), "{e}");
    // the guardian can, inside the veto window
    env.send(
        &[revoke_ix(&guardian.pubkey(), KIND_DAILY, 1, &pubk)],
        &[&guardian],
    )
    .unwrap();
    assert_eq!(env.config().airdrop_token_committed, 0);

    // switch off the publisher: it can no longer publish
    let e = env
        .send(&[guardian_ix(&publisher.pubkey(), 1)], &[&publisher])
        .unwrap_err();
    assert!(
        e.contains("Unauthorized"),
        "a bot can't use guardian powers: {e}"
    );
    env.send(&[guardian_ix(&guardian.pubkey(), 1)], &[&guardian])
        .unwrap();
    assert_eq!(env.config().publisher, Pubkey::default());
    assert!(
        env.publish(KIND_DAILY, 2, 3, root, 0, 30_000).is_err(),
        "disabled publisher can't publish"
    );
    // keeper too; unknown roles are refused
    env.send(&[guardian_ix(&guardian.pubkey(), 0)], &[&guardian])
        .unwrap();
    assert_eq!(env.config().keeper, Pubkey::default());
    assert!(env
        .send(&[guardian_ix(&guardian.pubkey(), 7)], &[&guardian])
        .is_err());

    // the guardian can't set bot keys or rotate itself — only the admin can
    let set_roles = buyback_splitter::instruction::SetRoles {
        expected_keeper: Pubkey::default(),
        keeper: guardian.pubkey(),
        expected_publisher: Pubkey::default(),
        publisher: guardian.pubkey(),
    }
    .data();
    assert!(env
        .send(&[admin_ix(&guardian.pubkey(), set_roles)], &[&guardian])
        .is_err());
    let rotate = buyback_splitter::instruction::SetGuardian {
        guardian: keeper.pubkey(),
    }
    .data();
    assert!(env
        .send(
            &[admin_ix(&guardian.pubkey(), rotate.clone())],
            &[&guardian]
        )
        .is_err());
    let admin = env.admin.insecure_clone();
    // a proposal made before the guardian acted (it expects the old keys) can no longer apply
    let stale = buyback_splitter::instruction::SetRoles {
        expected_keeper: keeper.pubkey(),
        keeper: keeper.pubkey(),
        expected_publisher: pubk,
        publisher: pubk,
    }
    .data();
    let e = env
        .send(&[admin_ix(&admin.pubkey(), stale)], &[&admin])
        .unwrap_err();
    assert!(e.contains("RoleChanged"), "{e}");
    let restore = buyback_splitter::instruction::SetRoles {
        expected_keeper: Pubkey::default(),
        keeper: keeper.pubkey(),
        expected_publisher: Pubkey::default(),
        publisher: pubk,
    }
    .data();
    env.send(&[admin_ix(&admin.pubkey(), restore)], &[&admin])
        .unwrap();
    env.publish(KIND_DAILY, 2, 3, root, 0, 30_000).unwrap();
    env.send(&[admin_ix(&admin.pubkey(), rotate)], &[&admin])
        .unwrap();
    assert_eq!(env.config().guardian, keeper.pubkey());
    let zero = buyback_splitter::instruction::SetGuardian {
        guardian: Pubkey::default(),
    }
    .data();
    assert!(
        env.send(&[admin_ix(&admin.pubkey(), zero)], &[&admin])
            .is_err(),
        "guardian can't be unset"
    );
}

/// Emergency order: the guardian switches the publisher off, then revokes. The revoke must not
/// reset the publish timer, so even if the key is restored by mistake there is no instant retry.
#[test]
fn revoke_after_disabling_publisher_keeps_the_cadence() {
    let mut env = Env::new();
    env.initialize();
    env.buy_and_route(4_000_000);
    let players: Vec<Pubkey> = (0..3).map(|_| Keypair::new().pubkey()).collect();
    let leaves: Vec<[u8; 32]> = players
        .iter()
        .enumerate()
        .map(|(i, p)| math::leaf_hash(KIND_DAILY, 1, i as u32, p, 0, 10_000))
        .collect();
    let (root, _) = build_tree(&leaves);
    env.publish(KIND_DAILY, 1, 3, root, 0, 30_000).unwrap();
    let published_at = env.config().last_published_at[KIND_DAILY as usize];
    assert!(published_at > 0);
    let (guardian, pubk) = (env.guardian.insecure_clone(), env.publisher.pubkey());
    env.send(
        &[
            guardian_ix(&guardian.pubkey(), 1),
            revoke_ix(&guardian.pubkey(), KIND_DAILY, 1, &pubk),
        ],
        &[&guardian],
    )
    .unwrap();
    assert_eq!(env.config().publisher, Pubkey::default());
    assert_eq!(env.config().airdrop_token_committed, 0);
    assert_eq!(
        env.config().last_published_at[KIND_DAILY as usize],
        published_at,
        "no fast retry after an emergency revoke"
    );
}

/// set_roles only checks the key that changes: rotating the keeper still works after the guardian
/// disabled the publisher, but re-enabling the publisher from a stale proposal does not.
#[test]
fn set_roles_checks_only_the_changing_key() {
    let mut env = Env::new();
    env.initialize();
    let (guardian, admin) = (env.guardian.insecure_clone(), env.admin.insecure_clone());
    let (k, p) = (env.keeper.pubkey(), env.publisher.pubkey());
    env.send(&[guardian_ix(&guardian.pubkey(), 1)], &[&guardian])
        .unwrap();
    let new_keeper = Keypair::new().pubkey();
    // publisher stays disabled (default → default): not checked; keeper changes with the right expectation
    let rotate = buyback_splitter::instruction::SetRoles {
        expected_keeper: k,
        keeper: new_keeper,
        expected_publisher: p,
        publisher: Pubkey::default(),
    }
    .data();
    env.send(&[admin_ix(&admin.pubkey(), rotate)], &[&admin])
        .unwrap();
    assert_eq!(env.config().keeper, new_keeper);
    // a stale proposal that would turn the disabled publisher back on is refused
    let stale = buyback_splitter::instruction::SetRoles {
        expected_keeper: new_keeper,
        keeper: new_keeper,
        expected_publisher: p,
        publisher: p,
    }
    .data();
    let e = env
        .send(&[admin_ix(&admin.pubkey(), stale)], &[&admin])
        .unwrap_err();
    assert!(e.contains("RoleChanged"), "{e}");
}
