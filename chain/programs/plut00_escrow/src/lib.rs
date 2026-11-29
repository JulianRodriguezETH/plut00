//! Plut00 escrow: holds both stakes of a duel on chain and pays them out.
//!
//! Nobody holds the players' money. Each duel is its own account (a PDA) that receives both stakes.
//! The referee (the match server) can only say who won, or that it was a tie: the program then pays the
//! winner the pot minus the fee, or gives each stake back. If the referee never answers, anyone can return
//! both stakes once the duel has run past its time limit.
//!
//!   create_duel   player A puts up the stake; the duel is open and keeps the fee in force at that moment
//!   cancel        player A (or the referee) closes an open duel; A gets it back (less the referee's network
//!                 fee, when the referee has to clean up after A)
//!   join_duel     player B puts up the same stake, with the referee's signature and its sealed answer;
//!                 the duel is locked
//!   settle        the referee names the winner (or a tie); a winner needs the sealed answer revealed
//!   expire        anyone, after the time limit: both stakes go back
//!
//! The referee can never play: neither player may be the referee's own key.

use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};

declare_id!("6YCgVFbXRxxjyCpszV2hpKPcKkPMM5DQx1n6A62eTjXX");

pub const MAX_FEE_BPS: u16 = 1_000; // the fee can never be set above 10%
pub const MIN_TIMEOUT_SECS: i64 = 60;
pub const MAX_TIMEOUT_SECS: i64 = 86_400;
/// What the referee is paid back from an open duel it has to close for player A: one signature's network fee.
pub const CLEANUP_LAMPORTS: u64 = 5_000;
/// The longest answer the referee may reveal at settle time (salt, answer and question).
pub const MAX_REVEAL_LEN: usize = 512;

#[program]
pub mod plut00_escrow {
    use super::*;

    /// Sets the rules once. Only the program's upgrade authority may do it.
    pub fn initialize(ctx: Context<Initialize>, settings: Settings) -> Result<()> {
        settings.check()?;
        let config = &mut ctx.accounts.config;
        config.admin = ctx.accounts.admin.key();
        config.apply(settings);
        config.bump = ctx.bumps.config;
        Ok(())
    }

    /// Changes the rules. Duels already open keep the stake they were created with.
    pub fn update_config(ctx: Context<UpdateConfig>, settings: Settings) -> Result<()> {
        settings.check()?;
        ctx.accounts.config.apply(settings);
        Ok(())
    }

    pub fn create_duel(ctx: Context<CreateDuel>, duel_id: u64, stake: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, EscrowError::Paused);
        require!(stake >= config.min_stake && stake <= config.max_stake, EscrowError::StakeOutOfRange);
        require_keys_neq!(ctx.accounts.player_a.key(), config.referee, EscrowError::RefereeCannotPlay);

        let duel = &mut ctx.accounts.duel;
        duel.player_a = ctx.accounts.player_a.key();
        duel.player_b = Pubkey::default();
        duel.stake = stake;
        duel.duel_id = duel_id;
        duel.state = DuelState::Open;
        duel.opened_at = Clock::get()?.unix_timestamp;
        duel.locked_at = 0;
        duel.bump = ctx.bumps.duel;
        duel.fee_bps = config.fee_bps; // a later change of the fee only applies to new duels
        duel.answer_seal = [0u8; 32];

        transfer(
            CpiContext::new(
                System::id(),
                Transfer { from: ctx.accounts.player_a.to_account_info(), to: duel.to_account_info() },
            ),
            stake,
        )?;
        emit!(DuelOpened { duel: duel.key(), player_a: duel.player_a, stake });
        Ok(())
    }

    /// Player A, or the referee, closes a duel nobody joined. Its lamports go back to player A. When the referee
    /// does it, it first takes back the network fee it paid to do so, so leaving duels open costs whoever opened
    /// them and not the referee.
    pub fn cancel(ctx: Context<Cancel>) -> Result<()> {
        let who = ctx.accounts.signer.key();
        let by_a = who == ctx.accounts.duel.player_a;
        require!(by_a || who == ctx.accounts.config.referee, EscrowError::NotAllowed);
        if !by_a {
            move_lamports(&ctx.accounts.duel.to_account_info(), &ctx.accounts.signer.to_account_info(), CLEANUP_LAMPORTS)?;
        }
        emit!(DuelClosed { duel: ctx.accounts.duel.key(), outcome: Outcome::Cancelled });
        Ok(())
    }

    /// `answer_seal` is sha256(duel address, reveal): the referee fixes the question and its right answer
    /// before anyone sees them, and must show them at settle time to name a winner.
    pub fn join_duel(ctx: Context<JoinDuel>, answer_seal: [u8; 32]) -> Result<()> {
        require!(!ctx.accounts.config.paused, EscrowError::Paused);
        require_keys_neq!(ctx.accounts.player_b.key(), ctx.accounts.config.referee, EscrowError::RefereeCannotPlay);
        let duel = &mut ctx.accounts.duel;
        require!(duel.state == DuelState::Open, EscrowError::WrongState);
        require_keys_neq!(ctx.accounts.player_b.key(), duel.player_a, EscrowError::SamePlayer);
        require!(answer_seal != [0u8; 32], EscrowError::BadSeal);
        duel.answer_seal = answer_seal;

        let stake = duel.stake;
        duel.player_b = ctx.accounts.player_b.key();
        duel.state = DuelState::Locked;
        duel.locked_at = Clock::get()?.unix_timestamp;

        transfer(
            CpiContext::new(
                System::id(),
                Transfer { from: ctx.accounts.player_b.to_account_info(), to: duel.to_account_info() },
            ),
            stake,
        )?;
        emit!(DuelLocked { duel: duel.key(), player_b: duel.player_b });
        Ok(())
    }

    /// The referee names the result. `winner`: 0 = player A, 1 = player B, 2 = nobody (both stakes go back).
    /// Naming a winner needs `reveal`, the bytes sealed at join time; a tie needs nothing, since it takes
    /// nothing from anyone.
    pub fn settle(ctx: Context<Settle>, winner: u8, reveal: Vec<u8>) -> Result<()> {
        let duel = &ctx.accounts.duel;
        require!(duel.state == DuelState::Locked, EscrowError::WrongState);
        let stake = duel.stake;
        let fee_bps = duel.fee_bps;
        if winner == 0 || winner == 1 {
            require!(reveal.len() <= MAX_REVEAL_LEN, EscrowError::BadSeal);
            let duel_key = duel.key();
            let seal = solana_sha256_hasher::hashv(&[duel_key.as_ref(), &reveal]).to_bytes();
            require!(seal == duel.answer_seal, EscrowError::BadSeal);
        }
        let duel_info = ctx.accounts.duel.to_account_info();

        match winner {
            0 | 1 => {
                let pot = stake.checked_mul(2).ok_or(EscrowError::Overflow)?;
                let fee = fee_of(pot, fee_bps)?;
                let payout = pot.checked_sub(fee).ok_or(EscrowError::Overflow)?;
                let to = if winner == 0 { ctx.accounts.player_a.to_account_info() } else { ctx.accounts.player_b.to_account_info() };
                move_lamports(&duel_info, &to, payout)?;
                move_lamports(&duel_info, &ctx.accounts.treasury.to_account_info(), fee)?;
            }
            2 => {
                move_lamports(&duel_info, &ctx.accounts.player_b.to_account_info(), stake)?;
                // player A's stake leaves with the rent when the account closes
            }
            _ => return err!(EscrowError::BadWinner),
        }
        let outcome = match winner { 0 => Outcome::WonByA, 1 => Outcome::WonByB, _ => Outcome::Tie };
        emit!(DuelClosed { duel: ctx.accounts.duel.key(), outcome });
        Ok(())
    }

    /// Past its time limit, anyone may close a duel: each player gets their own stake back.
    /// For an open duel, pass no player B.
    pub fn expire(ctx: Context<Expire>) -> Result<()> {
        let duel = &ctx.accounts.duel;
        let now = Clock::get()?.unix_timestamp;
        let timeout = ctx.accounts.config.timeout_secs;
        match duel.state {
            DuelState::Locked => {
                require!(now > duel.locked_at.saturating_add(timeout), EscrowError::NotExpired);
                let stake = duel.stake;
                let player_b = ctx.accounts.player_b.as_ref().ok_or(EscrowError::WrongPlayer)?;
                move_lamports(&ctx.accounts.duel.to_account_info(), &player_b.to_account_info(), stake)?;
            }
            DuelState::Open => {
                require!(now > duel.opened_at.saturating_add(timeout), EscrowError::NotExpired);
                // whoever cleans up an abandoned duel gets their network fee back from it
                move_lamports(&ctx.accounts.duel.to_account_info(), &ctx.accounts.caller.to_account_info(), CLEANUP_LAMPORTS)?;
            }
        }
        emit!(DuelClosed { duel: ctx.accounts.duel.key(), outcome: Outcome::Expired });
        Ok(())
    }
}

fn fee_of(pot: u64, fee_bps: u16) -> Result<u64> {
    let fee = (pot as u128) * (fee_bps as u128) / 10_000u128;
    u64::try_from(fee).map_err(|_| error!(EscrowError::Overflow))
}

/// Moves lamports out of an account this program owns. The duel never drops below its rent-exempt
/// minimum here: what is left (rent, plus player A's stake on a tie or an expiry) goes to player A when
/// the account is closed at the end of the instruction.
fn move_lamports(from: &AccountInfo, to: &AccountInfo, amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let left = from.lamports().checked_sub(amount).ok_or(EscrowError::Overflow)?;
    let rent = Rent::get()?.minimum_balance(from.data_len());
    require!(left >= rent, EscrowError::Overflow);
    **from.try_borrow_mut_lamports()? = left;
    **to.try_borrow_mut_lamports()? = to.lamports().checked_add(amount).ok_or(EscrowError::Overflow)?;
    Ok(())
}

// ---------- accounts ----------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct Settings {
    pub referee: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub min_stake: u64,
    pub max_stake: u64,
    pub timeout_secs: i64,
    pub paused: bool,
}

impl Settings {
    fn check(&self) -> Result<()> {
        require!(self.fee_bps <= MAX_FEE_BPS, EscrowError::FeeTooHigh);
        require!(self.min_stake > 0 && self.min_stake <= self.max_stake, EscrowError::StakeOutOfRange);
        require!(
            self.timeout_secs >= MIN_TIMEOUT_SECS && self.timeout_secs <= MAX_TIMEOUT_SECS,
            EscrowError::BadTimeout
        );
        require_keys_neq!(self.referee, Pubkey::default(), EscrowError::NotAllowed);
        require_keys_neq!(self.treasury, Pubkey::default(), EscrowError::NotAllowed);
        Ok(())
    }
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub referee: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub min_stake: u64,
    pub max_stake: u64,
    pub timeout_secs: i64,
    pub paused: bool,
    pub bump: u8,
}

impl Config {
    fn apply(&mut self, s: Settings) {
        self.referee = s.referee;
        self.treasury = s.treasury;
        self.fee_bps = s.fee_bps;
        self.min_stake = s.min_stake;
        self.max_stake = s.max_stake;
        self.timeout_secs = s.timeout_secs;
        self.paused = s.paused;
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum DuelState {
    Open,
    Locked,
}

#[account]
#[derive(InitSpace)]
pub struct Duel {
    pub player_a: Pubkey,
    pub player_b: Pubkey,
    pub stake: u64,
    pub duel_id: u64,
    pub state: DuelState,
    pub opened_at: i64,
    pub locked_at: i64,
    pub bump: u8,
    /// The fee in force when the duel was opened; it is the one charged.
    pub fee_bps: u16,
    /// sha256(duel address, reveal), set by the referee at join time.
    pub answer_seal: [u8; 32],
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ EscrowError::NotAllowed)]
    pub program: Program<'info, crate::program::Plut00Escrow>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ EscrowError::NotAllowed)]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ EscrowError::NotAllowed)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(duel_id: u64)]
pub struct CreateDuel<'info> {
    #[account(mut)]
    pub player_a: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = player_a,
        space = 8 + Duel::INIT_SPACE,
        seeds = [b"duel", player_a.key().as_ref(), &duel_id.to_le_bytes()],
        bump
    )]
    pub duel: Account<'info, Duel>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    /// player A or the referee (it may be player A itself, hence dup)
    #[account(mut, dup)]
    pub signer: Signer<'info>,
    /// CHECK: receives the duel's lamports; must be the duel's player A
    #[account(mut, address = duel.player_a @ EscrowError::WrongPlayer)]
    pub player_a: UncheckedAccount<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        close = player_a,
        constraint = duel.state == DuelState::Open @ EscrowError::WrongState,
        seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()],
        bump = duel.bump
    )]
    pub duel: Account<'info, Duel>,
}

#[derive(Accounts)]
pub struct JoinDuel<'info> {
    #[account(mut)]
    pub player_b: Signer<'info>,
    /// The match server must co-sign: it decides who meets whom.
    #[account(address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()], bump = duel.bump)]
    pub duel: Account<'info, Duel>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    #[account(address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        close = player_a,
        seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()],
        bump = duel.bump
    )]
    pub duel: Account<'info, Duel>,
    /// CHECK: paid out; must be the duel's player A
    #[account(mut, address = duel.player_a @ EscrowError::WrongPlayer)]
    pub player_a: UncheckedAccount<'info>,
    /// CHECK: paid out; must be the duel's player B
    #[account(mut, address = duel.player_b @ EscrowError::WrongPlayer)]
    pub player_b: UncheckedAccount<'info>,
    /// CHECK: receives the fee; must be the configured treasury (it may also be a player)
    #[account(mut, dup, address = config.treasury @ EscrowError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Expire<'info> {
    /// anyone, a player included (hence dup)
    #[account(mut, dup)]
    pub caller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        close = player_a,
        seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()],
        bump = duel.bump
    )]
    pub duel: Account<'info, Duel>,
    /// CHECK: refunded; must be the duel's player A
    #[account(mut, address = duel.player_a @ EscrowError::WrongPlayer)]
    pub player_a: UncheckedAccount<'info>,
    /// CHECK: refunded when the duel was locked; must be the duel's player B. Left out for an open duel.
    #[account(mut, address = duel.player_b @ EscrowError::WrongPlayer)]
    pub player_b: Option<UncheckedAccount<'info>>,
}

// ---------- events and errors ----------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Outcome {
    WonByA,
    WonByB,
    Tie,
    Cancelled,
    Expired,
}

#[event]
pub struct DuelOpened {
    pub duel: Pubkey,
    pub player_a: Pubkey,
    pub stake: u64,
}

#[event]
pub struct DuelLocked {
    pub duel: Pubkey,
    pub player_b: Pubkey,
}

#[event]
pub struct DuelClosed {
    pub duel: Pubkey,
    pub outcome: Outcome,
}

#[error_code]
pub enum EscrowError {
    #[msg("Duels are paused")]
    Paused,
    #[msg("The stake is outside the allowed range")]
    StakeOutOfRange,
    #[msg("The fee cannot be above 10%")]
    FeeTooHigh,
    #[msg("The time limit must be between 1 minute and 1 day")]
    BadTimeout,
    #[msg("Not allowed")]
    NotAllowed,
    #[msg("Only the referee can do this")]
    NotReferee,
    #[msg("The duel is not in the right state for this")]
    WrongState,
    #[msg("A player cannot duel themselves")]
    SamePlayer,
    #[msg("That account is not a player of this duel")]
    WrongPlayer,
    #[msg("That account is not the treasury")]
    WrongTreasury,
    #[msg("The winner must be 0, 1 or 2")]
    BadWinner,
    #[msg("The duel has not run out of time yet")]
    NotExpired,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("The referee cannot play")]
    RefereeCannotPlay,
    #[msg("The revealed answer does not match the one sealed when the duel was joined")]
    BadSeal,
}
