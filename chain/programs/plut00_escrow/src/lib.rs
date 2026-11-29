//! Plut00 escrow: holds both stakes of a duel on chain, records the duel itself, and pays the winner.
//!
//! Nobody holds the players' money, and nobody decides who won: each duel is its own account (a PDA) that
//! receives both stakes, shows the question, records every answer in the order the chain received it, and pays the
//! first right one. The referee (the match server) only pairs players, posts the question, and at the end shows the
//! right answer it sealed before the question was seen; the program checks it against the seal and works out the
//! winner itself. If the referee never does its part, anyone can return both stakes once the time limit passes.
//!
//!   create_duel     player A puts up the stake, the least they would also play for, and a session key (it
//!                   answers for A without wallet prompts)
//!   cancel          player A (or the referee) closes an open duel; A gets it back (less the referee's network
//!                   fee, when the referee has to clean up after A)
//!   join_duel       player B puts up a stake between A's least and A's stake (A gets the difference back at once)
//!                   and names a session key, with the referee's signature and its sealed answer; the duel is locked
//!   open_question   the referee posts the question; the clock starts
//!   answer          a player's session key answers; the chain keeps the order
//!   settle          the referee reveals the sealed answer; the program finds the first right answer and pays it.
//!                   A duel whose question never opened can only be settled as a tie.
//!   expire          anyone, after the time limit: both stakes go back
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
/// What each player puts in their session key: enough to exist on chain and pay for its answers.
pub const SESSION_LAMPORTS: u64 = 1_000_000;
/// Answers are taken for this long after the question opens (the players see 12 seconds; the rest covers the
/// time a transaction takes to land).
pub const ANSWER_SECS: i64 = 15;
/// A player's answers must be at least this far apart: a wrong answer locks the player out for a moment, so
/// trying every option at once does not pay.
pub const MIN_GAP_SECS: i64 = 4;
pub const MAX_QUESTION_LEN: usize = 256;
pub const OPTIONS: u8 = 4;
pub const MAX_ANSWERS: usize = 8; // each player can try each of the four options once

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

    /// Changes the rules. Duels already open keep the stake and the fee they were created with.
    pub fn update_config(ctx: Context<UpdateConfig>, settings: Settings) -> Result<()> {
        settings.check()?;
        ctx.accounts.config.apply(settings);
        Ok(())
    }

    /// `floor` is the least player A also accepts to play for, if a rival comes with less (at most `stake`).
    pub fn create_duel(ctx: Context<CreateDuel>, duel_id: u64, stake: u64, floor: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, EscrowError::Paused);
        require!(stake >= config.min_stake && stake <= config.max_stake, EscrowError::StakeOutOfRange);
        require!(floor >= config.min_stake && floor <= stake, EscrowError::StakeOutOfRange);
        let player_a = ctx.accounts.player_a.key();
        require_keys_neq!(player_a, config.referee, EscrowError::RefereeCannotPlay);
        let session = ctx.accounts.session.key();
        require!(session != player_a && session != config.referee, EscrowError::BadSession);

        let duel = &mut ctx.accounts.duel;
        duel.player_a = player_a;
        duel.player_b = Pubkey::default();
        duel.stake = stake;
        duel.duel_id = duel_id;
        duel.state = DuelState::Open;
        duel.opened_at = Clock::get()?.unix_timestamp;
        duel.locked_at = 0;
        duel.bump = ctx.bumps.duel;
        duel.fee_bps = config.fee_bps; // a later change of the fee only applies to new duels
        duel.answer_seal = [0u8; 32];
        duel.session_a = session;
        duel.session_b = Pubkey::default();
        duel.question_at = 0;
        duel.floor = floor;
        duel.question = Vec::new();
        duel.answers = Vec::new();

        let a = ctx.accounts.player_a.to_account_info();
        transfer(CpiContext::new(System::id(), Transfer { from: a.clone(), to: duel.to_account_info() }), stake)?;
        transfer(CpiContext::new(System::id(), Transfer { from: a, to: ctx.accounts.session.to_account_info() }), SESSION_LAMPORTS)?;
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

    /// `answer_seal` is sha256(duel address, salt, right answer, question): the referee fixes the question and its
    /// right answer before anyone sees them, and must show them for the duel to be paid.
    /// `stake` is what player B puts up: player A's stake, or less down to A's floor; A gets the difference back now.
    pub fn join_duel(ctx: Context<JoinDuel>, answer_seal: [u8; 32], stake: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, EscrowError::Paused);
        let player_b = ctx.accounts.player_b.key();
        require_keys_neq!(player_b, config.referee, EscrowError::RefereeCannotPlay);
        let session = ctx.accounts.session.key();
        let duel = &mut ctx.accounts.duel;
        require!(duel.state == DuelState::Open, EscrowError::WrongState);
        require_keys_neq!(player_b, duel.player_a, EscrowError::SamePlayer);
        require!(
            session != player_b && session != duel.player_a && session != duel.session_a && session != config.referee,
            EscrowError::BadSession
        );
        require!(answer_seal != [0u8; 32], EscrowError::BadSeal);
        require!(stake >= duel.floor && stake <= duel.stake && stake >= config.min_stake, EscrowError::StakeOutOfRange);

        let back = duel.stake - stake;
        duel.stake = stake;
        duel.player_b = player_b;
        duel.session_b = session;
        duel.answer_seal = answer_seal;
        duel.state = DuelState::Locked;
        duel.locked_at = Clock::get()?.unix_timestamp;

        let b = ctx.accounts.player_b.to_account_info();
        transfer(CpiContext::new(System::id(), Transfer { from: b.clone(), to: duel.to_account_info() }), stake)?;
        transfer(CpiContext::new(System::id(), Transfer { from: b, to: ctx.accounts.session.to_account_info() }), SESSION_LAMPORTS)?;
        // after the transfers: lamports moved by hand before a CPI would not add up for the runtime
        move_lamports(&duel.to_account_info(), &ctx.accounts.player_a.to_account_info(), back)?;
        emit!(DuelLocked { duel: duel.key(), player_b });
        Ok(())
    }

    /// The referee posts the question (JSON: id, question, options in the order shown). Answers count from now.
    pub fn open_question(ctx: Context<OpenQuestion>, question: Vec<u8>) -> Result<()> {
        let duel = &mut ctx.accounts.duel;
        require!(duel.state == DuelState::Locked, EscrowError::WrongState);
        require!(!question.is_empty() && question.len() <= MAX_QUESTION_LEN, EscrowError::BadQuestion);
        duel.question = question;
        duel.question_at = Clock::get()?.unix_timestamp;
        duel.state = DuelState::Asking;
        emit!(QuestionOpened { duel: duel.key() });
        Ok(())
    }

    /// A player's session key answers. Each player may try each option once, and not within MIN_GAP_SECS of
    /// their previous try. The chain's order of these transactions is the order of the answers.
    pub fn answer(ctx: Context<Answer>, index: u8) -> Result<()> {
        let duel = &mut ctx.accounts.duel;
        require!(duel.state == DuelState::Asking, EscrowError::WrongState);
        let now = Clock::get()?.unix_timestamp;
        require!(now <= duel.question_at.saturating_add(ANSWER_SECS), EscrowError::TooLate);
        require!(index < OPTIONS, EscrowError::BadAnswer);
        let who = ctx.accounts.session.key();
        let by = if who == duel.session_a {
            0u8
        } else if who == duel.session_b {
            1u8
        } else {
            return err!(EscrowError::BadSession);
        };
        let mine = duel.answers.iter().filter(|e| e.by == by);
        let mut last = None;
        for e in mine {
            require!(e.index != index, EscrowError::BadAnswer);
            last = Some(e.at);
        }
        if let Some(at) = last {
            require!(now >= at.saturating_add(MIN_GAP_SECS), EscrowError::TooSoon);
        }
        require!(duel.answers.len() < MAX_ANSWERS, EscrowError::BadAnswer);
        duel.answers.push(Entry { by, index, at: now });
        Ok(())
    }

    /// The referee shows the answer it sealed. The program checks it, finds the first right answer in the order
    /// the chain recorded them and pays its player the pot minus the duel's fee. With no right answer, once the
    /// time is up, each stake goes back. A duel whose question never opened can only end as a tie (pass zeros).
    pub fn settle(ctx: Context<Settle>, salt: [u8; 32], right: u8) -> Result<()> {
        let duel = &ctx.accounts.duel;
        let winner: Option<u8> = match duel.state {
            DuelState::Locked => None,
            DuelState::Asking => {
                let duel_key = duel.key();
                let seal = solana_sha256_hasher::hashv(&[duel_key.as_ref(), &salt, &[right], &duel.question]).to_bytes();
                require!(seal == duel.answer_seal, EscrowError::BadSeal);
                let first = duel.answers.iter().find(|e| e.index == right).map(|e| e.by);
                if first.is_none() {
                    let now = Clock::get()?.unix_timestamp;
                    require!(now > duel.question_at.saturating_add(ANSWER_SECS), EscrowError::NotOver);
                }
                first
            }
            DuelState::Open => return err!(EscrowError::WrongState),
        };
        let stake = duel.stake;
        let fee_bps = duel.fee_bps;
        let duel_info = ctx.accounts.duel.to_account_info();

        match winner {
            Some(by) => {
                let pot = stake.checked_mul(2).ok_or(EscrowError::Overflow)?;
                let fee = fee_of(pot, fee_bps)?;
                let payout = pot.checked_sub(fee).ok_or(EscrowError::Overflow)?;
                let to = if by == 0 { ctx.accounts.player_a.to_account_info() } else { ctx.accounts.player_b.to_account_info() };
                move_lamports(&duel_info, &to, payout)?;
                move_lamports(&duel_info, &ctx.accounts.treasury.to_account_info(), fee)?;
            }
            None => {
                move_lamports(&duel_info, &ctx.accounts.player_b.to_account_info(), stake)?;
                // player A's stake leaves with the rent when the account closes
            }
        }
        let outcome = match winner { Some(0) => Outcome::WonByA, Some(_) => Outcome::WonByB, None => Outcome::Tie };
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
            DuelState::Locked | DuelState::Asking => {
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
    Asking,
}

/// One answer: who gave it (0 = player A, 1 = player B), which option, and the chain's clock at the time.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub struct Entry {
    pub by: u8,
    pub index: u8,
    pub at: i64,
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
    /// sha256(duel address, salt, right answer, question), set by the referee at join time.
    pub answer_seal: [u8; 32],
    /// The keys that answer for each player, so the wallet is not asked to sign every answer.
    pub session_a: Pubkey,
    pub session_b: Pubkey,
    pub question_at: i64,
    /// The least player A accepted to play for; the stake can come down to it when B joins.
    pub floor: u64,
    #[max_len(256)]
    pub question: Vec<u8>,
    #[max_len(8)]
    pub answers: Vec<Entry>,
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
    /// CHECK: a fresh key made by player A's page; it only receives SESSION_LAMPORTS and later signs answers
    #[account(mut)]
    pub session: UncheckedAccount<'info>,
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
    /// CHECK: gets back the part of A's stake above B's; must be the duel's player A
    #[account(mut, address = duel.player_a @ EscrowError::WrongPlayer)]
    pub player_a: UncheckedAccount<'info>,
    /// CHECK: a fresh key made by player B's page; it only receives SESSION_LAMPORTS and later signs answers
    #[account(mut)]
    pub session: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenQuestion<'info> {
    #[account(address = config.referee @ EscrowError::NotReferee)]
    pub referee: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()], bump = duel.bump)]
    pub duel: Account<'info, Duel>,
}

#[derive(Accounts)]
pub struct Answer<'info> {
    /// one of the duel's two session keys; it also pays the network fee
    #[account(mut)]
    pub session: Signer<'info>,
    #[account(mut, seeds = [b"duel", duel.player_a.as_ref(), &duel.duel_id.to_le_bytes()], bump = duel.bump)]
    pub duel: Account<'info, Duel>,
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
pub struct QuestionOpened {
    pub duel: Pubkey,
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
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("The duel has not run out of time yet")]
    NotExpired,
    #[msg("The referee cannot play")]
    RefereeCannotPlay,
    #[msg("The revealed answer does not match the one sealed when the duel was joined")]
    BadSeal,
    #[msg("That is not a session key of this duel")]
    BadSession,
    #[msg("The question must be between 1 and 256 bytes")]
    BadQuestion,
    #[msg("Not a valid answer: options are 0 to 3, each tried once")]
    BadAnswer,
    #[msg("The time to answer is over")]
    TooLate,
    #[msg("Too soon after your last answer")]
    TooSoon,
    #[msg("Nobody has answered right and the time is not up yet")]
    NotOver,
}
