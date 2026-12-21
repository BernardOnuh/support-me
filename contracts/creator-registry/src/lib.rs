#![no_std]

//! CreatorRegistry: owns creator profile state (username, lifetime totals).
//!
//! The `donation` contract is the only party allowed to call
//! `record_donation` — it does so via a cross-contract call after it moves
//! funds from a donor to a creator, so this registry's stats always stay in
//! sync with real on-chain transfers.
//!
//! Multi-signature and timelock governance:
//! High-risk administrative actions (repointing the donation contract,
//! rotating admins, modifying threshold) require multi-signature approval and
//! timelock delay before execution. Only `SetDonationContract`, `AddAdmin`,
//! `RemoveAdmin`, `SetThreshold`, `RevokeUsername` and `SetTimelockDelay`
//! apply to the registry. Other actions are rejected with
//! [`RegistryError::UnsupportedAction`].
//!
//! Initialization happens atomically at deploy time through `__constructor`;
//! there is no separate public initializer that could be front-run.
//!
//! Usernames are 1-[`MAX_USERNAME_LENGTH`] bytes of `a-z`, `0-9`, `_` or `-`
//! and are unique: a `(USERNAME_KEY, username) -> Address` index backs
//! `get_creator_by_username`.
//!
//! Instance TTL is extended on every state-changing call; see the `common`
//! crate docs for the TTL constants.

use common::{
    extend_instance_ttl, extend_persistent_ttl, extend_proposal_ttl, validate_admin_set,
    AdminAction, AdminProposal, CreatorProfile, ADMIN_PROPOSAL_TTL_SECONDS, MAX_ADMINS,
    MAX_TIMELOCK_DELAY_SECONDS,
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, symbol_short, Address, Env, String,
    Symbol, TryFromVal, Val, Vec,
};

const ADMIN_KEY: Symbol = symbol_short!("admin");
const ADMINS_KEY: Symbol = symbol_short!("admins");
const THRESHOLD_KEY: Symbol = symbol_short!("thresh");
const TIMELOCK_DELAY_KEY: Symbol = symbol_short!("delay");
const PROPOSAL_COUNTER_KEY: Symbol = symbol_short!("prop_ctr");
const PROPOSAL_KEY: Symbol = symbol_short!("proposal");
const APPROVAL_KEY: Symbol = symbol_short!("approval");
const CANCEL_KEY: Symbol = symbol_short!("cancel");
/// Persistent membership epoch per admin address. Incremented every time an
/// admin is added; votes store the epoch they were cast in so votes from a
/// previous membership do not revive if the admin is re-added.
const ADMIN_EPOCH_KEY: Symbol = symbol_short!("adm_ep");
const DONATION_KEY: Symbol = symbol_short!("don_ctr");
const GOAL_KEY: Symbol = symbol_short!("goal");
const USERNAME_KEY: Symbol = symbol_short!("uname");
const USERNAME_CHANGED_KEY: Symbol = symbol_short!("uname_chg");

/// Maximum username length, in bytes.
pub const MAX_USERNAME_LENGTH: u32 = 32;

/// Emitted whenever a new creator profile is registered.
#[contractevent(topics = ["created"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreatedEvent {
    #[topic]
    pub creator: Address,
    pub username: String,
}

/// Emitted when a creator changes their registered username.
#[contractevent(topics = ["username_changed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UsernameChangedEvent {
    #[topic]
    pub creator: Address,
    pub old_username: String,
    pub new_username: String,
}

/// Emitted when an admin proposal releases a creator's username.
#[contractevent(topics = ["username_revoked"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UsernameRevokedEvent {
    #[topic]
    pub creator: Address,
    pub username: String,
}

/// Emitted when an admin proposal is created.
#[contractevent(topics = ["prop_created"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalCreatedEvent {
    pub proposal_id: u64,
    #[topic]
    pub proposer: Address,
    pub eta: u64,
    pub action: AdminAction,
}

/// Emitted when an admin proposal receives an approval.
#[contractevent(topics = ["prop_approved"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalApprovedEvent {
    pub proposal_id: u64,
    #[topic]
    pub admin: Address,
    pub approvals_count: u32,
}

/// Emitted when an admin proposal is executed.
#[contractevent(topics = ["prop_exec"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalExecutedEvent {
    pub proposal_id: u64,
    #[topic]
    pub executor: Address,
}

/// Emitted when an admin proposal is cancelled — either unilaterally by its
/// proposer or after `threshold` current admins requested the cancellation.
#[contractevent(topics = ["prop_cancelled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalCancelledEvent {
    pub proposal_id: u64,
    #[topic]
    pub cancelled_by: Address,
}

/// Emitted when an admin is added to the multisig set.
#[contractevent(topics = ["admin_added"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminAddedEvent {
    #[topic]
    pub admin: Address,
    pub total_admins: u32,
}

/// Emitted when an admin is removed from the multisig set.
#[contractevent(topics = ["admin_removed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminRemovedEvent {
    #[topic]
    pub admin: Address,
    pub total_admins: u32,
}

/// Emitted when the multisig approval threshold changes.
#[contractevent(topics = ["threshold_chg"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThresholdChangedEvent {
    pub old_threshold: u32,
    pub new_threshold: u32,
}

/// Emitted when the authorized donation-contract address is repointed.
#[contractevent(topics = ["donation_chg"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DonationContractChangedEvent {
    pub old_donation_contract: Option<Address>,
    #[topic]
    pub new_donation_contract: Address,
}

/// Emitted when the timelock delay applied to future admin proposals changes.
#[contractevent(topics = ["timelock_chg"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TimelockChangedEvent {
    pub old_delay: u64,
    pub new_delay: u64,
}

#[contractevent(topics = ["goal_upd"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GoalUpdatedEvent {
    #[topic]
    pub creator: Address,
    pub goal_amount: i128,
    pub updated_at: u64,
}

#[contractevent(topics = ["don_rec"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DonationRecordedEvent {
    #[topic]
    pub creator: Address,
    pub amount: i128,
    pub total_donations: i128,
    pub donation_count: u32,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RegistryError {
    NotInitialized = 1,
    /// Reserved. Setup only happens in `__constructor`, so no entrypoint
    /// returns this any more; it stays so code 2 is never reused for a
    /// different error by clients that already map it.
    AlreadyInitialized = 2,
    Unauthorized = 3,
    AlreadyRegistered = 4,
    InvalidAmount = 5,
    InvalidThreshold = 6,
    EmptyAdminList = 7,
    ProposalNotFound = 8,
    ProposalAlreadyExecuted = 9,
    AlreadyApproved = 10,
    TimelockNotElapsed = 11,
    ThresholdExceedsAdmins = 12,
    CannotRemoveAllAdmins = 13,
    MultiSigRequired = 14,
    CallerNotAuthorized = 15,
    InvalidGoal = 16,
    Overflow = 17,
    EmptyUsername = 18,
    UsernameTooLong = 19,
    InvalidUsernameChars = 20,
    UsernameTaken = 21,
    UnsupportedAction = 22,
    ProposalCancelled = 23,
    ProposalExpired = 24,
    /// `AddAdmin` targets an address that is already an admin (#560).
    AdminAlreadyExists = 25,
    /// `RemoveAdmin` targets an address that is not an admin (#560).
    AdminNotFound = 26,
    CreatorNotRegistered = 27,
    UsernameChangeLimit = 28,
    UsernameMismatch = 29,
    /// `SetTimelockDelay` exceeds the proposal lifetime, which would make
    /// every proposal expire before its ETA.
    InvalidTimelockDelay = 30,
    /// The admin set would exceed `MAX_ADMINS` (#654).
    TooManyAdmins = 31,
}

#[contract]
pub struct CreatorRegistryContract;

#[contractimpl]
impl CreatorRegistryContract {
    /// Initialize the registry atomically as part of deployment.
    pub fn __constructor(
        env: Env,
        admins: Vec<Address>,
        threshold: u32,
        timelock_delay: u64,
        donation_contract: Address,
    ) {
        if admins.len() > MAX_ADMINS {
            soroban_sdk::panic_with_error!(&env, RegistryError::TooManyAdmins);
        }
        validate_admin_set(&admins, threshold);
        if timelock_delay > MAX_TIMELOCK_DELAY_SECONDS {
            soroban_sdk::panic_with_error!(&env, RegistryError::InvalidTimelockDelay);
        }
        let primary_admin = admins.get(0).unwrap();
        env.storage().instance().set(&ADMIN_KEY, &primary_admin);
        env.storage().instance().set(&ADMINS_KEY, &admins);
        env.storage().instance().set(&THRESHOLD_KEY, &threshold);
        env.storage()
            .instance()
            .set(&TIMELOCK_DELAY_KEY, &timelock_delay);
        env.storage()
            .instance()
            .set(&DONATION_KEY, &donation_contract);
        extend_instance_ttl(&env);
    }

    /// Permissionless instance keep-alive for quiet periods.
    pub fn bump(env: Env) {
        extend_instance_ttl(&env);
    }

    /// Returns whether a given address is an authorized contract admin.
    pub fn is_admin(env: Env, address: Address) -> bool {
        let admins: Vec<Address> = env
            .storage()
            .instance()
            .get(&ADMINS_KEY)
            .unwrap_or_else(|| Vec::new(&env));
        Self::contains_address(&admins, &address)
    }

    /// Returns the current membership epoch for `admin` (0 for admins that
    /// have been in the set since deployment and never re-added).
    fn admin_epoch(env: &Env, admin: &Address) -> u32 {
        env.storage()
            .persistent()
            .get(&(ADMIN_EPOCH_KEY, admin.clone()))
            .unwrap_or(0)
    }

    /// Starts a new membership epoch for an admin added to the set, so any
    /// vote cast during an earlier membership is stale.
    fn bump_admin_epoch(env: &Env, admin: &Address) {
        let next = Self::admin_epoch(env, admin)
            .checked_add(1)
            .expect("admin epoch overflow");
        let key = (ADMIN_EPOCH_KEY, admin.clone());
        env.storage().persistent().set(&key, &next);
        extend_persistent_ttl(env, &key);
    }

    /// Returns whether `admin` has cast a vote in its current membership
    /// epoch. Votes from a previous membership (before removal and re-add) do
    /// not count. Legacy votes stored as `bool` belong to epoch 0.
    fn has_current_vote(env: &Env, key: Symbol, proposal_id: u64, admin: &Address) -> bool {
        let stored: Option<Val> =
            env.storage()
                .persistent()
                .get(&(key, proposal_id, admin.clone()));
        let vote_epoch: Option<u32> = match stored {
            Some(val) => {
                if let Ok(epoch) = u32::try_from_val(env, &val) {
                    Some(epoch)
                } else if let Ok(true) = bool::try_from_val(env, &val) {
                    Some(0)
                } else {
                    None
                }
            }
            None => None,
        };
        vote_epoch == Some(Self::admin_epoch(env, admin))
    }

    /// Recounts `key` votes for `proposal_id` against the *current* admin set
    /// (`ADMINS_KEY`), so approvals (or cancellation requests) cast by an
    /// admin who has since been removed no longer count toward the threshold.
    /// Votes only count if cast in the admin's current membership epoch, so
    /// removing and re-adding an admin does not revive their old votes. Used
    /// at execution instead of trusting the cached `approvals_count`.
    fn count_current_admin_votes(env: &Env, key: Symbol, proposal_id: u64) -> u32 {
        let admins: Vec<Address> = env
            .storage()
            .instance()
            .get(&ADMINS_KEY)
            .unwrap_or_else(|| Vec::new(env));
        let mut votes: u32 = 0;
        for i in 0..admins.len() {
            let admin = admins.get(i).unwrap();
            if Self::has_current_vote(env, key.clone(), proposal_id, &admin) {
                votes = votes.checked_add(1).expect("vote count overflow");
            }
        }
        votes
    }

    /// Retrieves an admin proposal by ID.
    pub fn get_proposal(env: Env, proposal_id: u64) -> Option<AdminProposal> {
        env.storage().persistent().get(&(PROPOSAL_KEY, proposal_id))
    }

    /// Proposes a multi-signature administrative action.
    pub fn propose_admin_action(env: Env, proposer: Address, action: AdminAction) -> u64 {
        proposer.require_auth();
        if !Self::is_admin(env.clone(), proposer.clone()) {
            soroban_sdk::panic_with_error!(&env, RegistryError::Unauthorized);
        }

        let prop_id: u64 = env
            .storage()
            .persistent()
            .get(&PROPOSAL_COUNTER_KEY)
            .unwrap_or(0);
        let timelock: u64 = env
            .storage()
            .instance()
            .get(&TIMELOCK_DELAY_KEY)
            .unwrap_or(0);
        let now = env.ledger().timestamp();
        let eta = match now.checked_add(timelock) {
            Some(t) => t,
            None => soroban_sdk::panic_with_error!(&env, RegistryError::Overflow),
        };
        if !Self::is_supported_action(&action) {
            soroban_sdk::panic_with_error!(&env, RegistryError::UnsupportedAction);
        }
        Self::validate_admin_action(&env, &action);
        extend_instance_ttl(&env);
        let expires_at = match now.checked_add(ADMIN_PROPOSAL_TTL_SECONDS) {
            Some(timestamp) => timestamp,
            None => soroban_sdk::panic_with_error!(&env, RegistryError::Overflow),
        };

        let proposal = AdminProposal {
            id: prop_id,
            action,
            proposer: proposer.clone(),
            approvals_count: 1,
            created_at: now,
            eta,
            expires_at,
            executed: false,
            cancelled: false,
        };

        env.storage()
            .persistent()
            .set(&(PROPOSAL_KEY, prop_id), &proposal);
        extend_proposal_ttl(&env, &(PROPOSAL_KEY, prop_id), timelock);
        let proposer_epoch = Self::admin_epoch(&env, &proposer);
        env.storage()
            .persistent()
            .set(&(APPROVAL_KEY, prop_id, proposer.clone()), &proposer_epoch);
        extend_proposal_ttl(&env, &(APPROVAL_KEY, prop_id, proposer.clone()), timelock);
        let next_prop_id = match prop_id.checked_add(1) {
            Some(id) => id,
            None => soroban_sdk::panic_with_error!(&env, RegistryError::Overflow),
        };
        env.storage()
            .persistent()
            .set(&PROPOSAL_COUNTER_KEY, &next_prop_id);
        extend_persistent_ttl(&env, &PROPOSAL_COUNTER_KEY);

        ProposalCreatedEvent {
            proposal_id: prop_id,
            proposer,
            eta,
            action: proposal.action.clone(),
        }
        .publish(&env);

        prop_id
    }

    /// Approves an existing administrative proposal.
    pub fn approve_admin_action(env: Env, admin: Address, proposal_id: u64) {
        admin.require_auth();
        if !Self::is_admin(env.clone(), admin.clone()) {
            soroban_sdk::panic_with_error!(&env, RegistryError::Unauthorized);
        }
        extend_instance_ttl(&env);

        let mut proposal: AdminProposal =
            match env.storage().persistent().get(&(PROPOSAL_KEY, proposal_id)) {
                Some(p) => p,
                None => soroban_sdk::panic_with_error!(&env, RegistryError::ProposalNotFound),
            };
        if proposal.executed {
            soroban_sdk::panic_with_error!(&env, RegistryError::ProposalAlreadyExecuted);
        }
        if proposal.cancelled {
            soroban_sdk::panic_with_error!(&env, RegistryError::ProposalCancelled);
        }
        let now = env.ledger().timestamp();
        if now > proposal.expires_at {
            soroban_sdk::panic_with_error!(&env, RegistryError::ProposalExpired);
        }

        let has_approved = Self::has_current_vote(&env, APPROVAL_KEY, proposal_id, &admin);
        if has_approved {
            soroban_sdk::panic_with_error!(&env, RegistryError::AlreadyApproved);
        }

        let timelock: u64 = env
            .storage()
            .instance()
            .get(&TIMELOCK_DELAY_KEY)
            .unwrap_or(0);
        let admin_epoch = Self::admin_epoch(&env, &admin);
        env.storage()
            .persistent()
            .set(&(APPROVAL_KEY, proposal_id, admin.clone()), &admin_epoch);
        extend_proposal_ttl(&env, &(APPROVAL_KEY, proposal_id, admin.clone()), timelock);
        proposal.approvals_count = match proposal.approvals_count.checked_add(1) {
            Some(c) => c,
            None => soroban_sdk::panic_with_error!(&env, RegistryError::Overflow),
        };
        env.storage()
            .persistent()
            .set(&(PROPOSAL_KEY, proposal_id), &proposal);
        extend_proposal_ttl(&env, &(PROPOSAL_KEY, proposal_id), timelock);

        ProposalApprovedEvent {
            proposal_id,
            admin,
            approvals_count: proposal.approvals_count,
        }
        .publish(&env);
    }

    /// Cancels an administrative proposal before it is executed. The proposer
    /// can cancel their own proposal unilaterally. Any other caller must be a
    /// current admin: each such admin records a cancellation request, counted
    /// against the *current* admin set exactly like approvals (requests from
    /// since-removed admins do not count), and the proposal is marked
    /// cancelled once `threshold` requests have been reached. Emits
    /// [`ProposalCancelledEvent`] when the proposal is marked cancelled.
    pub fn cancel_admin_action(env: Env, caller: Address, proposal_id: u64) {
        caller.require_auth();
        let mut proposal: AdminProposal = env
            .storage()
            .persistent()
            .get(&(PROPOSAL_KEY, proposal_id))
            .expect("proposal not found");
        assert!(!proposal.executed, "proposal already executed");
        assert!(!proposal.cancelled, "proposal already cancelled");
        extend_instance_ttl(&env);

        if caller == proposal.proposer {
            // A removed admin must not be able to cancel a proposal they
            // created during a previous membership (#647).
            if !Self::is_admin(env.clone(), caller.clone()) {
                soroban_sdk::panic_with_error!(&env, RegistryError::Unauthorized);
            }
        } else {
            assert!(
                Self::is_admin(env.clone(), caller.clone()),
                "only the proposer or an admin can cancel a proposal"
            );
            let already_requested = Self::has_current_vote(&env, CANCEL_KEY, proposal_id, &caller);
            assert!(
                !already_requested,
                "admin has already requested cancellation"
            );
            let timelock: u64 = env
                .storage()
                .instance()
                .get(&TIMELOCK_DELAY_KEY)
                .unwrap_or(0);
            let caller_epoch = Self::admin_epoch(&env, &caller);
            env.storage()
                .persistent()
                .set(&(CANCEL_KEY, proposal_id, caller.clone()), &caller_epoch);
            extend_proposal_ttl(&env, &(CANCEL_KEY, proposal_id, caller.clone()), timelock);

            let requests = Self::count_current_admin_votes(&env, CANCEL_KEY, proposal_id);
            let threshold: u32 = env
                .storage()
                .instance()
                .get(&THRESHOLD_KEY)
                .expect("threshold not set");
            if requests < threshold {
                return;
            }
        }

        let timelock: u64 = env
            .storage()
            .instance()
            .get(&TIMELOCK_DELAY_KEY)
            .unwrap_or(0);
        proposal.cancelled = true;
        env.storage()
            .persistent()
            .set(&(PROPOSAL_KEY, proposal_id), &proposal);
        extend_proposal_ttl(&env, &(PROPOSAL_KEY, proposal_id), timelock);

        ProposalCancelledEvent {
            proposal_id,
            cancelled_by: caller,
        }
        .publish(&env);
    }

    /// Executes an administrative proposal once signature threshold & timelock criteria are met.
    pub fn execute_admin_action(env: Env, executor: Address, proposal_id: u64) {
        executor.require_auth();
        if !Self::is_admin(env.clone(), executor.clone()) {
            soroban_sdk::panic_with_error!(&env, RegistryError::Unauthorized);
        }

        let mut proposal: AdminProposal =
            match env.storage().persistent().get(&(PROPOSAL_KEY, proposal_id)) {
                Some(p) => p,
                None => soroban_sdk::panic_with_error!(&env, RegistryError::ProposalNotFound),
            };
        if proposal.executed {
            soroban_sdk::panic_with_error!(&env, RegistryError::ProposalAlreadyExecuted);
        }
        if proposal.cancelled {
            soroban_sdk::panic_with_error!(&env, RegistryError::ProposalCancelled);
        }

        let threshold: u32 = match env.storage().instance().get(&THRESHOLD_KEY) {
            Some(t) => t,
            None => soroban_sdk::panic_with_error!(&env, RegistryError::NotInitialized),
        };
        if Self::count_current_admin_votes(&env, APPROVAL_KEY, proposal_id) < threshold {
            soroban_sdk::panic_with_error!(&env, RegistryError::Unauthorized);
        }

        let now = env.ledger().timestamp();
        if now > proposal.expires_at {
            soroban_sdk::panic_with_error!(&env, RegistryError::ProposalExpired);
        }
        if now < proposal.eta {
            soroban_sdk::panic_with_error!(&env, RegistryError::TimelockNotElapsed);
        }
        extend_instance_ttl(&env);

        match proposal.action.clone() {
            AdminAction::SetDonationContract(target) => {
                let old: Option<Address> = env.storage().instance().get(&DONATION_KEY);
                env.storage().instance().set(&DONATION_KEY, &target);
                DonationContractChangedEvent {
                    old_donation_contract: old,
                    new_donation_contract: target,
                }
                .publish(&env);
            }
            AdminAction::RevokeUsername(creator, username) => {
                let mut profile = Self::profile_for_revocation(&env, &creator, &username);
                env.storage()
                    .persistent()
                    .remove(&(USERNAME_KEY, username.clone()));
                profile.username = String::from_bytes(&env, &[]);
                env.storage().persistent().set(&creator, &profile);
                Self::extend_creator_entries(&env, &creator, &profile);
                UsernameRevokedEvent { creator, username }.publish(&env);
            }
            // The admin set can change between proposal and execution, so an
            // Add/Remove that would now be a no-op fails instead of being
            // marked executed (#560).
            AdminAction::AddAdmin(new_admin) => {
                let mut admins: Vec<Address> = env.storage().instance().get(&ADMINS_KEY).unwrap();
                if Self::contains_address(&admins, &new_admin) {
                    soroban_sdk::panic_with_error!(&env, RegistryError::AdminAlreadyExists);
                }
                if admins.len() >= MAX_ADMINS {
                    soroban_sdk::panic_with_error!(&env, RegistryError::TooManyAdmins);
                }
                admins.push_back(new_admin.clone());
                env.storage().instance().set(&ADMINS_KEY, &admins);
                // New membership epoch: votes from any earlier membership of
                // this address no longer count.
                Self::bump_admin_epoch(&env, &new_admin);
                AdminAddedEvent {
                    admin: new_admin,
                    total_admins: admins.len(),
                }
                .publish(&env);
            }
            AdminAction::RemoveAdmin(old_admin) => {
                let admins: Vec<Address> = env.storage().instance().get(&ADMINS_KEY).unwrap();
                if !Self::contains_address(&admins, &old_admin) {
                    soroban_sdk::panic_with_error!(&env, RegistryError::AdminNotFound);
                }
                let mut new_admins = Vec::new(&env);
                for i in 0..admins.len() {
                    let a = admins.get(i).unwrap();
                    if a != old_admin {
                        new_admins.push_back(a);
                    }
                }
                if new_admins.is_empty() {
                    soroban_sdk::panic_with_error!(&env, RegistryError::CannotRemoveAllAdmins);
                }
                let threshold: u32 = env.storage().instance().get(&THRESHOLD_KEY).unwrap();
                if threshold > new_admins.len() {
                    soroban_sdk::panic_with_error!(&env, RegistryError::ThresholdExceedsAdmins);
                }
                env.storage().instance().set(&ADMINS_KEY, &new_admins);
                AdminRemovedEvent {
                    admin: old_admin.clone(),
                    total_admins: new_admins.len(),
                }
                .publish(&env);

                let current_primary: Address = env.storage().instance().get(&ADMIN_KEY).unwrap();
                if current_primary == old_admin {
                    env.storage()
                        .instance()
                        .set(&ADMIN_KEY, &new_admins.get(0).unwrap());
                }
            }
            AdminAction::SetThreshold(new_threshold) => {
                let admins: Vec<Address> = env.storage().instance().get(&ADMINS_KEY).unwrap();
                if new_threshold == 0 || new_threshold > admins.len() {
                    soroban_sdk::panic_with_error!(&env, RegistryError::InvalidThreshold);
                }
                let old: u32 = env.storage().instance().get(&THRESHOLD_KEY).unwrap_or(0);
                env.storage().instance().set(&THRESHOLD_KEY, &new_threshold);
                ThresholdChangedEvent {
                    old_threshold: old,
                    new_threshold,
                }
                .publish(&env);
            }
            AdminAction::SetTimelockDelay(new_delay) => {
                if new_delay > MAX_TIMELOCK_DELAY_SECONDS {
                    soroban_sdk::panic_with_error!(&env, RegistryError::InvalidTimelockDelay);
                }
                let old_delay: u64 = env
                    .storage()
                    .instance()
                    .get(&TIMELOCK_DELAY_KEY)
                    .unwrap_or(0);
                env.storage()
                    .instance()
                    .set(&TIMELOCK_DELAY_KEY, &new_delay);
                TimelockChangedEvent {
                    old_delay,
                    new_delay,
                }
                .publish(&env);
            }
            // Rejected in `propose_admin_action`; refuse to mark them executed
            // in case one was stored before that check existed. The token
            // allowlist and donation-limit actions (#284) are donation
            // contract concepts with no equivalent here, same as pause and
            // the executor.
            AdminAction::SetRegistry(_)
            | AdminAction::SetExecutor(_)
            | AdminAction::Pause
            | AdminAction::Unpause
            | AdminAction::AddAllowedToken(_)
            | AdminAction::RemoveAllowedToken(_)
            | AdminAction::SetMinDonation(_)
            | AdminAction::SetMaxDonation(_)
            | AdminAction::SetTokenMinDonation(_, _)
            | AdminAction::SetTokenMaxDonation(_, _) => {
                soroban_sdk::panic_with_error!(&env, RegistryError::UnsupportedAction);
            }
        }

        let timelock: u64 = env
            .storage()
            .instance()
            .get(&TIMELOCK_DELAY_KEY)
            .unwrap_or(0);
        proposal.executed = true;
        env.storage()
            .persistent()
            .set(&(PROPOSAL_KEY, proposal_id), &proposal);
        extend_proposal_ttl(&env, &(PROPOSAL_KEY, proposal_id), timelock);

        ProposalExecutedEvent {
            proposal_id,
            executor,
        }
        .publish(&env);
    }

    /// Point the registry at a new donation contract.
    /// Direct updates require threshold 1 and a zero timelock.
    pub fn set_donation_contract(env: Env, donation_contract: Address) {
        extend_instance_ttl(&env);
        let threshold: u32 = env.storage().instance().get(&THRESHOLD_KEY).unwrap_or(1);
        let timelock: u64 = env
            .storage()
            .instance()
            .get(&TIMELOCK_DELAY_KEY)
            .unwrap_or(0);
        if threshold == 1 && timelock == 0 {
            let admin: Address = match env.storage().instance().get(&ADMIN_KEY) {
                Some(a) => a,
                None => soroban_sdk::panic_with_error!(&env, RegistryError::NotInitialized),
            };
            admin.require_auth();
            let old: Option<Address> = env.storage().instance().get(&DONATION_KEY);
            env.storage()
                .instance()
                .set(&DONATION_KEY, &donation_contract);
            DonationContractChangedEvent {
                old_donation_contract: old,
                new_donation_contract: donation_contract,
            }
            .publish(&env);
        } else {
            soroban_sdk::panic_with_error!(&env, RegistryError::MultiSigRequired);
        }
    }

    /// Register a new creator profile. Must be signed by the creator.
    /// `username` must be 1-`MAX_USERNAME_LENGTH` bytes of `a-z`, `0-9`, `_`
    /// or `-`, and not already taken by another creator.
    pub fn register_creator(env: Env, creator: Address, username: String) -> CreatorProfile {
        creator.require_auth();
        extend_instance_ttl(&env);
        Self::validate_username(&env, &username);
        let username_key = (USERNAME_KEY, username.clone());
        Self::require_username_available(&env, &creator, &username_key);

        let profile = if let Some(p) = env
            .storage()
            .persistent()
            .get::<_, CreatorProfile>(&creator)
        {
            // If the profile exists, it must be a placeholder created by record_donation
            if !p.username.is_empty() {
                soroban_sdk::panic_with_error!(&env, RegistryError::AlreadyRegistered);
            }
            CreatorProfile {
                address: creator.clone(),
                username: username.clone(),
                total_donations: p.total_donations,
                donation_count: p.donation_count,
                created_at: p.created_at,
            }
        } else {
            CreatorProfile {
                address: creator.clone(),
                username: username.clone(),
                total_donations: 0,
                donation_count: 0,
                created_at: env.ledger().timestamp(),
            }
        };

        env.storage().persistent().set(&creator, &profile);
        env.storage().persistent().set(&username_key, &creator);
        Self::extend_creator_entries(&env, &creator, &profile);
        CreatedEvent { creator, username }.publish(&env);

        profile
    }

    /// Change a registered username once per creator address, preserving its profile.
    pub fn change_username(env: Env, creator: Address, username: String) -> CreatorProfile {
        creator.require_auth();
        Self::validate_username(&env, &username);
        let mut profile = Self::get_creator(env.clone(), creator.clone()).unwrap_or_else(|| {
            soroban_sdk::panic_with_error!(&env, RegistryError::CreatorNotRegistered)
        });

        if profile.username == username {
            return profile;
        }
        let change_key = (USERNAME_CHANGED_KEY, creator.clone());
        let storage = env.storage().persistent();
        if storage.has(&change_key) {
            soroban_sdk::panic_with_error!(&env, RegistryError::UsernameChangeLimit);
        }

        let username_key = (USERNAME_KEY, username.clone());
        Self::require_username_available(&env, &creator, &username_key);
        let old_username = profile.username;
        storage.remove(&(USERNAME_KEY, old_username.clone()));
        profile.username = username.clone();
        storage.set(&creator, &profile);
        storage.set(&username_key, &creator);
        storage.set(&change_key, &true);
        extend_instance_ttl(&env);
        Self::extend_creator_entries(&env, &creator, &profile);
        UsernameChangedEvent {
            creator,
            old_username,
            new_username: username,
        }
        .publish(&env);
        profile
    }

    fn require_username_available(env: &Env, creator: &Address, key: &(Symbol, String)) {
        if let Some(owner) = env.storage().persistent().get::<_, Address>(key) {
            if owner != *creator {
                soroban_sdk::panic_with_error!(env, RegistryError::UsernameTaken);
            }
        }
    }

    fn profile_for_revocation(env: &Env, creator: &Address, username: &String) -> CreatorProfile {
        let profile = Self::get_creator(env.clone(), creator.clone()).unwrap_or_else(|| {
            soroban_sdk::panic_with_error!(env, RegistryError::CreatorNotRegistered)
        });
        if profile.username != *username {
            soroban_sdk::panic_with_error!(env, RegistryError::UsernameMismatch);
        }
        profile
    }

    /// Read a creator's profile, if one exists.
    pub fn get_creator(env: Env, creator: Address) -> Option<CreatorProfile> {
        let profile = env
            .storage()
            .persistent()
            .get::<_, CreatorProfile>(&creator);
        if let Some(p) = profile {
            if !p.username.is_empty() {
                return Some(p);
            }
        }
        None
    }

    /// Look up a registered creator's profile by username.
    pub fn get_creator_by_username(env: Env, username: String) -> Option<CreatorProfile> {
        let creator: Address = env.storage().persistent().get(&(USERNAME_KEY, username))?;
        Self::get_creator(env, creator)
    }

    /// Cross-contract entry point: only the authorized donation contract may
    /// call this, and only to report a donation it just settled on-chain.
    pub fn record_donation(env: Env, caller: Address, creator: Address, amount: i128) {
        caller.require_auth();
        extend_instance_ttl(&env);

        let authorized_donation_contract: Address =
            match env.storage().instance().get(&DONATION_KEY) {
                Some(a) => a,
                None => soroban_sdk::panic_with_error!(&env, RegistryError::NotInitialized),
            };
        if caller != authorized_donation_contract {
            soroban_sdk::panic_with_error!(&env, RegistryError::CallerNotAuthorized);
        }
        if amount <= 0 {
            soroban_sdk::panic_with_error!(&env, RegistryError::InvalidAmount);
        }

        let mut profile = env
            .storage()
            .persistent()
            .get::<_, CreatorProfile>(&creator)
            .unwrap_or_else(|| CreatorProfile {
                address: creator.clone(),
                username: String::from_bytes(&env, &[]),
                total_donations: 0,
                donation_count: 0,
                created_at: env.ledger().timestamp(),
            });

        profile.total_donations = match profile.total_donations.checked_add(amount) {
            Some(t) => t,
            None => soroban_sdk::panic_with_error!(&env, RegistryError::Overflow),
        };
        profile.donation_count = match profile.donation_count.checked_add(1) {
            Some(c) => c,
            None => soroban_sdk::panic_with_error!(&env, RegistryError::Overflow),
        };

        env.storage().persistent().set(&creator, &profile);
        // The profile is the sole on-chain source of a creator's lifetime
        // totals: renew it (and the username index and goal that belong to
        // it) on every read-modify-write so an inactive creator's history is
        // never silently reset to a fresh placeholder.
        Self::extend_creator_entries(&env, &creator, &profile);

        // Emit event with full payload so downstream backends/indexers can
        // reconcile lifetime statistics without extra RPC calls.
        DonationRecordedEvent {
            creator,
            amount,
            total_donations: profile.total_donations,
            donation_count: profile.donation_count,
        }
        .publish(&env);
    }

    /// Sets or updates a creator's funding goal. Must be authenticated by the creator.
    pub fn set_goal(env: Env, creator: Address, goal_amount: i128) {
        creator.require_auth();
        extend_instance_ttl(&env);
        if goal_amount < 0 {
            soroban_sdk::panic_with_error!(&env, RegistryError::InvalidGoal);
        }

        let goal_key = (GOAL_KEY, creator.clone());
        env.storage().persistent().set(&goal_key, &goal_amount);
        extend_persistent_ttl(&env, &goal_key);

        GoalUpdatedEvent {
            creator,
            goal_amount,
            updated_at: env.ledger().timestamp(),
        }
        .publish(&env);
    }

    /// Permissionless keep-alive for a creator's persistent entries (profile,
    /// username index and goal). Intended to be called on a schedule by the
    /// backend for creators with no recent activity. It only extends TTLs, and
    /// only once they drop below the threshold, so repeated calls are cheap
    /// and cannot be used to grief the contract. A no-op for unknown creators.
    pub fn bump_creator(env: Env, creator: Address) {
        extend_instance_ttl(&env);
        if let Some(profile) = env
            .storage()
            .persistent()
            .get::<_, CreatorProfile>(&creator)
        {
            Self::extend_creator_entries(&env, &creator, &profile);
        }
    }

    /// Reads a creator's funding goal, if set.
    pub fn get_goal(env: Env, creator: Address) -> Option<i128> {
        env.storage().persistent().get(&(GOAL_KEY, creator))
    }

    /// Extends the TTL of a creator's profile, its username index entry (when
    /// registered) and its goal (when set).
    fn extend_creator_entries(env: &Env, creator: &Address, profile: &CreatorProfile) {
        extend_persistent_ttl(env, creator);
        if !profile.username.is_empty() {
            extend_persistent_ttl(env, &(USERNAME_KEY, profile.username.clone()));
        }
        let change_key = (USERNAME_CHANGED_KEY, creator.clone());
        if env.storage().persistent().has(&change_key) {
            extend_persistent_ttl(env, &change_key);
        }
        let goal_key = (GOAL_KEY, creator.clone());
        if env.storage().persistent().has(&goal_key) {
            extend_persistent_ttl(env, &goal_key);
        }
    }

    /// Rejects a proposal that is already invalid against the current admin
    /// set (#560), so it fails when proposed instead of after the approvals
    /// and timelock. Execution re-checks the same conditions because the
    /// admin set and threshold can change in between.
    fn validate_admin_action(env: &Env, action: &AdminAction) {
        let admins: Vec<Address> = env
            .storage()
            .instance()
            .get(&ADMINS_KEY)
            .unwrap_or_else(|| Vec::new(env));
        match action {
            AdminAction::AddAdmin(new_admin) => {
                if Self::contains_address(&admins, new_admin) {
                    soroban_sdk::panic_with_error!(env, RegistryError::AdminAlreadyExists);
                }
                if admins.len() >= MAX_ADMINS {
                    soroban_sdk::panic_with_error!(env, RegistryError::TooManyAdmins);
                }
            }
            AdminAction::RemoveAdmin(old_admin) => {
                if !Self::contains_address(&admins, old_admin) {
                    soroban_sdk::panic_with_error!(env, RegistryError::AdminNotFound);
                }
                let remaining = admins.len() - 1;
                if remaining == 0 {
                    soroban_sdk::panic_with_error!(env, RegistryError::CannotRemoveAllAdmins);
                }
                let threshold: u32 = env.storage().instance().get(&THRESHOLD_KEY).unwrap_or(1);
                if threshold > remaining {
                    soroban_sdk::panic_with_error!(env, RegistryError::ThresholdExceedsAdmins);
                }
            }
            AdminAction::SetThreshold(new_threshold) => {
                if *new_threshold == 0 || *new_threshold > admins.len() {
                    soroban_sdk::panic_with_error!(env, RegistryError::InvalidThreshold);
                }
            }
            AdminAction::RevokeUsername(creator, username) => {
                Self::profile_for_revocation(env, creator, username);
            }
            AdminAction::SetTimelockDelay(delay) => {
                if *delay > MAX_TIMELOCK_DELAY_SECONDS {
                    soroban_sdk::panic_with_error!(env, RegistryError::InvalidTimelockDelay);
                }
            }
            // Nothing in current state makes a new donation contract address
            // invalid; unsupported actions were already rejected.
            AdminAction::SetDonationContract(_)
            | AdminAction::SetRegistry(_)
            | AdminAction::SetExecutor(_)
            | AdminAction::Pause
            | AdminAction::Unpause
            | AdminAction::AddAllowedToken(_)
            | AdminAction::RemoveAllowedToken(_)
            | AdminAction::SetMinDonation(_)
            | AdminAction::SetMaxDonation(_)
            | AdminAction::SetTokenMinDonation(_, _)
            | AdminAction::SetTokenMaxDonation(_, _) => {}
        }
    }

    /// Whether `action` has an effect on the registry. Exhaustive on purpose:
    /// adding an `AdminAction` variant must force a decision here.
    fn is_supported_action(action: &AdminAction) -> bool {
        match action {
            AdminAction::SetDonationContract(_)
            | AdminAction::RevokeUsername(_, _)
            | AdminAction::AddAdmin(_)
            | AdminAction::RemoveAdmin(_)
            | AdminAction::SetThreshold(_)
            | AdminAction::SetTimelockDelay(_) => true,
            AdminAction::SetExecutor(_)
            | AdminAction::Pause
            | AdminAction::Unpause
            | AdminAction::AddAllowedToken(_)
            | AdminAction::RemoveAllowedToken(_)
            | AdminAction::SetMinDonation(_)
            | AdminAction::SetMaxDonation(_)
            | AdminAction::SetTokenMinDonation(_, _)
            | AdminAction::SetTokenMaxDonation(_, _)
            | AdminAction::SetRegistry(_) => false,
        }
    }

    fn validate_username(env: &Env, username: &String) {
        let len = username.len();
        if len == 0 {
            soroban_sdk::panic_with_error!(env, RegistryError::EmptyUsername);
        }
        if len > MAX_USERNAME_LENGTH {
            soroban_sdk::panic_with_error!(env, RegistryError::UsernameTooLong);
        }
        let mut buf = [0u8; MAX_USERNAME_LENGTH as usize];
        let bytes = &mut buf[..len as usize];
        username.copy_into_slice(bytes);
        for b in bytes.iter() {
            if !matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-') {
                soroban_sdk::panic_with_error!(env, RegistryError::InvalidUsernameChars);
            }
        }
    }

    fn contains_address(vec: &Vec<Address>, target: &Address) -> bool {
        for i in 0..vec.len() {
            if vec.get(i).unwrap() == *target {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use common::{
        INSTANCE_BUMP_AMOUNT, INSTANCE_LIFETIME_THRESHOLD, PERSISTENT_BUMP_AMOUNT,
        PERSISTENT_LIFETIME_THRESHOLD,
    };
    use soroban_sdk::testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, Events as _, Ledger,
    };
    use soroban_sdk::xdr::{ScErrorCode, ScErrorType};
    use soroban_sdk::{vec, IntoVal, Val};

    /// Deploys a 1-of-1 registry whose authorized donation contract is a
    /// generated address. Returns (client, admin, donation_contract).
    fn setup(env: &Env) -> (CreatorRegistryContractClient<'_>, Address, Address) {
        let admin = Address::generate(env);
        let donation_contract = Address::generate(env);
        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![env, admin.clone()],
                1u32,
                0u64,
                donation_contract.clone(),
            ),
        );
        (
            CreatorRegistryContractClient::new(env, &contract_id),
            admin,
            donation_contract,
        )
    }

    fn s(env: &Env, value: &str) -> String {
        String::from_str(env, value)
    }

    #[test]
    fn test_register_creator() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);

        let creator = Address::generate(&env);
        env.ledger().with_mut(|li| li.sequence_number = 100);

        let profile = client.register_creator(&creator, &s(&env, "awesome_dev"));

        assert_eq!(profile.donation_count, 0);
        assert_eq!(profile.total_donations, 0);
    }

    #[test]
    fn test_change_username_updates_lookup_and_preserves_profile() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation) = setup(&env);
        let creator = Address::generate(&env);
        let other = Address::generate(&env);
        let old = s(&env, "old_name");
        let new = s(&env, "new_name");
        let taken = s(&env, "taken");
        client.register_creator(&creator, &old);
        client.register_creator(&other, &taken);
        client.record_donation(&donation, &creator, &40);
        client.set_goal(&creator, &100);

        assert_eq!(
            client.try_change_username(&creator, &taken),
            Err(Ok(RegistryError::UsernameTaken.into()))
        );
        assert_eq!(
            client.try_change_username(&creator, &s(&env, "Invalid")),
            Err(Ok(RegistryError::InvalidUsernameChars.into()))
        );
        let mut expected = client.get_creator(&creator).unwrap();
        assert_eq!(client.change_username(&creator, &old), expected);

        expected.username = new.clone();
        assert_eq!(client.change_username(&creator, &new), expected);
        assert_eq!(reg_events_by_topic(&env, "username_changed"), 1);
        assert_eq!(client.get_creator_by_username(&new), Some(expected));
        assert_eq!(client.get_creator_by_username(&old), None);
        assert_eq!(client.get_goal(&creator), Some(100));
        assert_eq!(
            client.try_change_username(&creator, &s(&env, "third_name")),
            Err(Ok(RegistryError::UsernameChangeLimit.into()))
        );
        client.register_creator(&Address::generate(&env), &old);
    }

    #[test]
    fn test_revocation_obeys_timelock_and_preserves_creator_history() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let donation = Address::generate(&env);
        let creator = Address::generate(&env);
        let old = s(&env, "old_name");
        let name = s(&env, "new_name");
        let id = env.register(
            CreatorRegistryContract,
            (vec![&env, admin.clone()], 1u32, 50u64, donation.clone()),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);
        client.register_creator(&creator, &old);
        client.record_donation(&donation, &creator, &25);
        let stale = client.propose_admin_action(
            &admin,
            &AdminAction::RevokeUsername(creator.clone(), old.clone()),
        );
        client.change_username(&creator, &name);
        let action = AdminAction::RevokeUsername(creator.clone(), name.clone());
        assert_eq!(
            client.try_propose_admin_action(&creator, &action),
            Err(Ok(RegistryError::Unauthorized.into()))
        );
        let revoke = client.propose_admin_action(&admin, &action);
        assert_eq!(
            client.try_execute_admin_action(&admin, &revoke),
            Err(Ok(RegistryError::TimelockNotElapsed.into()))
        );
        env.ledger().with_mut(|li| li.timestamp += 50);
        assert_eq!(
            client.try_execute_admin_action(&admin, &stale),
            Err(Ok(RegistryError::UsernameMismatch.into()))
        );
        client.execute_admin_action(&admin, &revoke);
        assert_eq!(reg_events_by_topic(&env, "username_revoked"), 1);
        assert_eq!(client.get_creator_by_username(&name), None);
        assert_eq!(client.get_creator(&creator), None);
        client.register_creator(&Address::generate(&env), &name);
        let restored = client.register_creator(&creator, &old);
        assert_eq!(restored.total_donations, 25);
        assert_eq!(restored.donation_count, 1);
        assert_eq!(
            client.try_change_username(&creator, &s(&env, "another_name")),
            Err(Ok(RegistryError::UsernameChangeLimit.into()))
        );
    }

    #[test]
    fn test_direct_donation_contract_update_requires_zero_timelock() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let donation = Address::generate(&env);
        let replacement = Address::generate(&env);
        let id = env.register(
            CreatorRegistryContract,
            (vec![&env, admin.clone()], 1u32, 50u64, donation),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        assert_eq!(
            client.try_set_donation_contract(&replacement),
            Err(Ok(RegistryError::MultiSigRequired.into()))
        );
        let proposal = client.propose_admin_action(
            &admin,
            &AdminAction::SetDonationContract(replacement.clone()),
        );
        assert_eq!(
            client.try_execute_admin_action(&admin, &proposal),
            Err(Ok(RegistryError::TimelockNotElapsed.into()))
        );
        env.ledger().with_mut(|li| li.timestamp += 50);
        client.execute_admin_action(&admin, &proposal);
        client.record_donation(&replacement, &Address::generate(&env), &10);
    }

    #[test]
    fn test_register_creator_twice_panics() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);

        let creator = Address::generate(&env);
        let username = String::from_bytes(&env, b"awesome_dev");
        client.register_creator(&creator, &username);
        let res = client.try_register_creator(&creator, &username);
        assert_eq!(
            res.unwrap_err().unwrap(),
            RegistryError::AlreadyRegistered.into()
        );
    }

    #[test]
    fn test_record_donation_updates_stats() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation_contract) = setup(&env);
        let creator = Address::generate(&env);

        client.record_donation(&donation_contract, &creator, &1000);
        client.record_donation(&donation_contract, &creator, &500);

        assert!(client.get_creator(&creator).is_none());

        client.register_creator(&creator, &s(&env, "dev"));
        let profile = client.get_creator(&creator).unwrap();
        assert_eq!(profile.total_donations, 1500);
        assert_eq!(profile.donation_count, 2);
    }

    #[test]
    fn test_record_donation_rejects_unauthorized_caller() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);

        let impostor = Address::generate(&env);
        let creator = Address::generate(&env);

        let res = client.try_record_donation(&impostor, &creator, &1000);
        assert_eq!(
            res.unwrap_err().unwrap(),
            RegistryError::CallerNotAuthorized.into()
        );
    }

    /// Setup is constructor-only (#561): the registry exports no `initialize`
    /// or `initialize_multisig`, and the host refuses a second
    /// `__constructor` call, so nobody can re-run setup on a live registry.
    #[test]
    fn test_setup_is_constructor_only() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, donation_contract) = setup(&env);
        let intruder = Address::generate(&env);
        let other_donation = Address::generate(&env);

        let single_admin_args: Vec<Val> =
            vec![&env, intruder.into_val(&env), other_donation.into_val(&env)];
        let admin_set_args: Vec<Val> = vec![
            &env,
            vec![&env, intruder.clone()].into_val(&env),
            1u32.into_val(&env),
            0u64.into_val(&env),
            other_donation.into_val(&env),
        ];
        let not_callable = soroban_sdk::Error::from_type_and_code(
            ScErrorType::Context,
            ScErrorCode::InvalidAction,
        );

        for (name, args) in [
            ("initialize", single_admin_args),
            ("initialize_multisig", admin_set_args.clone()),
            ("__constructor", admin_set_args),
        ] {
            let res = env.try_invoke_contract::<Val, soroban_sdk::Error>(
                &client.address,
                &Symbol::new(&env, name),
                args,
            );
            assert_eq!(
                res.err(),
                Some(Ok(not_callable)),
                "{name} must not be callable"
            );
        }

        // The constructor's configuration is untouched.
        assert!(client.is_admin(&admin));
        assert!(!client.is_admin(&intruder));
        let creator = Address::generate(&env);
        client.record_donation(&donation_contract, &creator, &10);
        assert_eq!(
            client.try_record_donation(&other_donation, &creator, &10),
            Err(Ok(RegistryError::CallerNotAuthorized.into()))
        );
    }

    /// Unlike the removed initializers, constructor setup leaves the
    /// instance (admin set, threshold, donation contract) with a full TTL.
    #[test]
    fn test_constructor_extends_instance_ttl() {
        let env = Env::default();
        let (client, _, _) = setup(&env);
        assert_eq!(instance_ttl(&env, &client.address), INSTANCE_BUMP_AMOUNT);
    }

    #[test]
    fn test_registry_multisig_set_donation_contract() {
        let env = Env::default();
        env.mock_all_auths();

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);
        let initial_donation = Address::generate(&env);
        let new_donation = Address::generate(&env);

        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![&env, admin1.clone(), admin2.clone()],
                2u32,
                50u64,
                initial_donation,
            ),
        );
        let client = CreatorRegistryContractClient::new(&env, &contract_id);

        let prop_id = client.propose_admin_action(
            &admin1,
            &AdminAction::SetDonationContract(new_donation.clone()),
        );

        let prop = client.get_proposal(&prop_id).unwrap();
        assert_eq!(prop.approvals_count, 1);
        assert!(!prop.executed);

        client.approve_admin_action(&admin2, &prop_id);

        // Advance ledger past timelock
        env.ledger().with_mut(|li| li.timestamp = 60);

        client.execute_admin_action(&admin1, &prop_id);
        // `Events::all` only exposes events from the last contract invocation,
        // so assert before the `get_proposal` read refreshes that buffer.
        assert_eq!(reg_events_by_topic(&env, "donation_chg"), 1);

        let prop_after = client.get_proposal(&prop_id).unwrap();
        assert!(prop_after.executed);

        // The new donation contract is now the only authorized recorder.
        client.record_donation(&new_donation, &Address::generate(&env), &10);
    }

    #[test]
    fn test_propose_unsupported_actions_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, _) = setup(&env);

        for action in [
            AdminAction::Pause,
            AdminAction::Unpause,
            AdminAction::SetExecutor(Address::generate(&env)),
            AdminAction::SetRegistry(Address::generate(&env)),
        ] {
            assert_eq!(
                client.try_propose_admin_action(&admin, &action),
                Err(Ok(RegistryError::UnsupportedAction.into()))
            );
        }
        assert!(client.get_proposal(&0).is_none());
    }

    #[test]
    fn test_execute_refuses_stored_unsupported_action() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, _) = setup(&env);

        // Simulate a Pause proposal persisted before proposal-time validation
        // existed: execution must fail instead of marking it executed.
        env.as_contract(&client.address, || {
            let proposal = AdminProposal {
                id: 0,
                action: AdminAction::Pause,
                proposer: admin.clone(),
                approvals_count: 1,
                created_at: 0,
                eta: 0,
                expires_at: 0,
                executed: false,
                cancelled: false,
            };
            env.storage()
                .persistent()
                .set(&(PROPOSAL_KEY, 0u64), &proposal);
            // Execution recounts approvals from storage instead of trusting
            // `approvals_count`, so the fixture also needs the proposer's
            // approval entry — as `propose_admin_action` would have written.
            env.storage()
                .persistent()
                .set(&(APPROVAL_KEY, 0u64, admin.clone()), &true);
        });

        assert_eq!(
            client.try_execute_admin_action(&admin, &0),
            Err(Ok(RegistryError::UnsupportedAction.into()))
        );
        assert!(!client.get_proposal(&0).unwrap().executed);
    }

    // ------------------------------------------------------------------
    // Proposal-time validation (#560)
    // ------------------------------------------------------------------

    /// Deploys a registry with `n` generated admins, `threshold` and no
    /// timelock. Returns (client, admins).
    fn deploy_with_admins(
        env: &Env,
        n: u32,
        threshold: u32,
    ) -> (CreatorRegistryContractClient<'_>, Vec<Address>) {
        let mut admins = Vec::new(env);
        for _ in 0..n {
            admins.push_back(Address::generate(env));
        }
        let contract_id = env.register(
            CreatorRegistryContract,
            (admins.clone(), threshold, 0u64, Address::generate(env)),
        );
        (
            CreatorRegistryContractClient::new(env, &contract_id),
            admins,
        )
    }

    #[test]
    fn test_propose_rejects_invalid_admin_actions_with_typed_errors() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admins) = deploy_with_admins(&env, 2, 2);
        let proposer = admins.get(0).unwrap();

        let cases = [
            (
                AdminAction::SetThreshold(0),
                RegistryError::InvalidThreshold,
            ),
            (
                AdminAction::SetThreshold(3),
                RegistryError::InvalidThreshold,
            ),
            (
                AdminAction::AddAdmin(admins.get(1).unwrap()),
                RegistryError::AdminAlreadyExists,
            ),
            (
                AdminAction::RemoveAdmin(Address::generate(&env)),
                RegistryError::AdminNotFound,
            ),
            // 2-of-2: removing either admin would leave 1 admin below the threshold.
            (
                AdminAction::RemoveAdmin(admins.get(1).unwrap()),
                RegistryError::ThresholdExceedsAdmins,
            ),
        ];
        for (action, error) in cases {
            assert_eq!(
                client.try_propose_admin_action(&proposer, &action),
                Err(Ok(error.into()))
            );
        }

        // Nothing was stored: the next valid proposal still gets id 0.
        assert!(client.get_proposal(&0).is_none());
        assert_eq!(
            client.propose_admin_action(&proposer, &AdminAction::SetThreshold(1)),
            0
        );
    }

    #[test]
    fn test_propose_rejects_removing_the_last_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, _) = setup(&env);

        assert_eq!(
            client.try_propose_admin_action(&admin, &AdminAction::RemoveAdmin(admin.clone())),
            Err(Ok(RegistryError::CannotRemoveAllAdmins.into()))
        );
    }

    #[test]
    fn test_propose_accepts_admin_actions_at_the_limits() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admins) = deploy_with_admins(&env, 3, 1);
        let proposer = admins.get(0).unwrap();

        let valid = [
            AdminAction::SetThreshold(1),
            AdminAction::SetThreshold(3),
            AdminAction::AddAdmin(Address::generate(&env)),
            AdminAction::RemoveAdmin(admins.get(2).unwrap()),
            AdminAction::SetDonationContract(Address::generate(&env)),
        ];
        for (expected_id, action) in (0u64..).zip(valid) {
            assert_eq!(client.propose_admin_action(&proposer, &action), expected_id);
        }
    }

    #[test]
    fn test_execute_rejects_add_admin_that_became_a_noop() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, _) = setup(&env);
        let newcomer = Address::generate(&env);

        // Both are valid when proposed; the first one makes the second a no-op.
        let first = client.propose_admin_action(&admin, &AdminAction::AddAdmin(newcomer.clone()));
        let second = client.propose_admin_action(&admin, &AdminAction::AddAdmin(newcomer.clone()));
        client.execute_admin_action(&admin, &first);
        assert!(client.is_admin(&newcomer));

        assert_eq!(
            client.try_execute_admin_action(&admin, &second),
            Err(Ok(RegistryError::AdminAlreadyExists.into()))
        );
        assert!(!client.get_proposal(&second).unwrap().executed);
    }

    #[test]
    fn test_execute_rejects_remove_admin_that_became_a_noop() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admins) = deploy_with_admins(&env, 3, 1);
        let proposer = admins.get(0).unwrap();
        let leaving = admins.get(2).unwrap();

        let first =
            client.propose_admin_action(&proposer, &AdminAction::RemoveAdmin(leaving.clone()));
        let second =
            client.propose_admin_action(&proposer, &AdminAction::RemoveAdmin(leaving.clone()));
        client.execute_admin_action(&proposer, &first);
        assert!(!client.is_admin(&leaving));

        assert_eq!(
            client.try_execute_admin_action(&proposer, &second),
            Err(Ok(RegistryError::AdminNotFound.into()))
        );
        assert!(!client.get_proposal(&second).unwrap().executed);
    }

    #[test]
    fn test_execute_still_rechecks_threshold_after_state_changes() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admins) = deploy_with_admins(&env, 3, 1);
        let proposer = admins.get(0).unwrap();

        // SetThreshold(3) is valid with 3 admins, but an admin is removed first.
        let raise = client.propose_admin_action(&proposer, &AdminAction::SetThreshold(3));
        let remove = client
            .propose_admin_action(&proposer, &AdminAction::RemoveAdmin(admins.get(2).unwrap()));
        client.execute_admin_action(&proposer, &remove);
        assert_eq!(
            client.try_execute_admin_action(&proposer, &raise),
            Err(Ok(RegistryError::InvalidThreshold.into()))
        );

        // RemoveAdmin is valid at 1-of-2, but the threshold is raised to 2 first.
        let remove_again = client
            .propose_admin_action(&proposer, &AdminAction::RemoveAdmin(admins.get(1).unwrap()));
        let raise_to_two = client.propose_admin_action(&proposer, &AdminAction::SetThreshold(2));
        client.execute_admin_action(&proposer, &raise_to_two);
        client.approve_admin_action(&admins.get(1).unwrap(), &remove_again);
        assert_eq!(
            client.try_execute_admin_action(&proposer, &remove_again),
            Err(Ok(RegistryError::ThresholdExceedsAdmins.into()))
        );
    }

    #[test]
    fn test_register_creator_after_donation() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation_contract) = setup(&env);
        let creator = Address::generate(&env);

        // Donation comes first, creating a placeholder profile
        client.record_donation(&donation_contract, &creator, &1000);

        assert!(client.get_creator(&creator).is_none());

        // Now the creator registers
        let profile = client.register_creator(&creator, &s(&env, "late_dev"));

        assert_eq!(profile.username, s(&env, "late_dev"));
        assert_eq!(profile.total_donations, 1000);
        assert_eq!(profile.donation_count, 1);

        let fetched = client.get_creator(&creator).unwrap();
        assert_eq!(fetched.username, s(&env, "late_dev"));
        assert_eq!(fetched.total_donations, 1000);
    }

    #[test]
    fn test_record_donation_total_overflow_panics() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation_contract) = setup(&env);
        let creator = Address::generate(&env);

        client.record_donation(&donation_contract, &creator, &i128::MAX);
        let res = client.try_record_donation(&donation_contract, &creator, &1);
        assert_eq!(res.unwrap_err().unwrap(), RegistryError::Overflow.into());
    }

    fn instance_ttl(env: &Env, contract: &Address) -> u32 {
        env.as_contract(contract, || env.storage().instance().get_ttl())
    }

    #[test]
    fn test_instance_ttl_survives_past_default_ttl_with_usage() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation_contract) = setup(&env);
        let creator = Address::generate(&env);

        assert!(instance_ttl(&env, &client.address) >= INSTANCE_LIFETIME_THRESHOLD);

        // Advance well beyond the default instance TTL (and two full bump
        // periods) in steps, using the contract in between. The test host does
        // not reject reads of archived entries, so liveness is asserted via the
        // remaining TTL after each step.
        let default_ttl = env.ledger().get().min_persistent_entry_ttl;
        let step = default_ttl.max(INSTANCE_BUMP_AMOUNT - INSTANCE_LIFETIME_THRESHOLD + 1);
        for _ in 0..(2 * INSTANCE_BUMP_AMOUNT / step + 1) {
            env.ledger().with_mut(|li| li.sequence_number += step);
            client.record_donation(&donation_contract, &creator, &1);
            assert!(instance_ttl(&env, &client.address) >= INSTANCE_LIFETIME_THRESHOLD);
        }

        // Instance (and its config) is still live and readable.
        client.register_creator(&creator, &s(&env, "still_live"));
        assert!(client.get_creator(&creator).unwrap().donation_count > 1);
    }

    #[test]
    fn test_bump_extends_instance_ttl() {
        let env = Env::default();
        let (client, admin, _) = setup(&env);

        env.ledger()
            .with_mut(|li| li.sequence_number += INSTANCE_BUMP_AMOUNT - 2 * common::DAY_IN_LEDGERS);
        assert!(instance_ttl(&env, &client.address) < INSTANCE_LIFETIME_THRESHOLD);

        client.bump();
        assert_eq!(instance_ttl(&env, &client.address), INSTANCE_BUMP_AMOUNT);
        assert!(client.is_admin(&admin));
    }

    // ------------------------------------------------------------------
    // Persistent entry TTLs (#215)
    // ------------------------------------------------------------------

    fn persistent_ttl<K: IntoVal<Env, Val>>(env: &Env, contract: &Address, key: &K) -> u32 {
        env.as_contract(contract, || env.storage().persistent().get_ttl(key))
    }

    /// Ledgers to advance so a freshly extended persistent entry drops just
    /// below the extension threshold.
    const DECAY: u32 = PERSISTENT_BUMP_AMOUNT - PERSISTENT_LIFETIME_THRESHOLD + 1;

    #[test]
    fn test_register_creator_extends_profile_and_username_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);
        let creator = Address::generate(&env);

        client.register_creator(&creator, &s(&env, "ttl_user"));

        let username_key = (USERNAME_KEY, s(&env, "ttl_user"));
        assert_eq!(
            persistent_ttl(&env, &client.address, &creator),
            PERSISTENT_BUMP_AMOUNT
        );
        assert_eq!(
            persistent_ttl(&env, &client.address, &username_key),
            PERSISTENT_BUMP_AMOUNT
        );
    }

    #[test]
    fn test_record_donation_keeps_profile_history_alive_past_original_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation_contract) = setup(&env);
        let creator = Address::generate(&env);
        client.register_creator(&creator, &s(&env, "long_lived"));
        let username_key = (USERNAME_KEY, s(&env, "long_lived"));

        // Active just often enough to need a renewal each time, for far longer
        // than the original TTL. The test host does not reject reads of
        // archived entries, so liveness is asserted via the remaining TTL.
        let rounds = 2 * PERSISTENT_BUMP_AMOUNT / DECAY + 1;
        for _ in 0..rounds {
            env.ledger().with_mut(|li| li.sequence_number += DECAY);
            assert!(
                persistent_ttl(&env, &client.address, &creator) < PERSISTENT_LIFETIME_THRESHOLD
            );
            client.record_donation(&donation_contract, &creator, &10);
            assert_eq!(
                persistent_ttl(&env, &client.address, &creator),
                PERSISTENT_BUMP_AMOUNT
            );
            assert_eq!(
                persistent_ttl(&env, &client.address, &username_key),
                PERSISTENT_BUMP_AMOUNT
            );
        }

        // Total elapsed time is well past the original TTL, and nothing was reset.
        assert!(rounds * DECAY > PERSISTENT_BUMP_AMOUNT);
        let profile = client.get_creator(&creator).unwrap();
        assert_eq!(profile.username, s(&env, "long_lived"));
        assert_eq!(profile.donation_count, rounds);
        assert_eq!(profile.total_donations, 10 * rounds as i128);
        assert_eq!(
            client.get_creator_by_username(&s(&env, "long_lived")),
            Some(profile)
        );
    }

    #[test]
    fn test_record_donation_extends_placeholder_profile() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation_contract) = setup(&env);
        let creator = Address::generate(&env);

        client.record_donation(&donation_contract, &creator, &5);

        assert_eq!(
            persistent_ttl(&env, &client.address, &creator),
            PERSISTENT_BUMP_AMOUNT
        );
    }

    #[test]
    fn test_record_donation_also_renews_goal() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation_contract) = setup(&env);
        let creator = Address::generate(&env);
        client.set_goal(&creator, &1_000);
        let goal_key = (GOAL_KEY, creator.clone());
        assert_eq!(
            persistent_ttl(&env, &client.address, &goal_key),
            PERSISTENT_BUMP_AMOUNT
        );

        env.ledger().with_mut(|li| li.sequence_number += DECAY);
        assert!(persistent_ttl(&env, &client.address, &goal_key) < PERSISTENT_LIFETIME_THRESHOLD);
        client.record_donation(&donation_contract, &creator, &5);

        assert_eq!(
            persistent_ttl(&env, &client.address, &goal_key),
            PERSISTENT_BUMP_AMOUNT
        );
        assert_eq!(client.get_goal(&creator), Some(1_000));
    }

    #[test]
    fn test_set_goal_extends_goal_ttl() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);
        let creator = Address::generate(&env);
        let goal_key = (GOAL_KEY, creator.clone());

        client.set_goal(&creator, &500);
        env.ledger().with_mut(|li| li.sequence_number += DECAY);
        assert!(persistent_ttl(&env, &client.address, &goal_key) < PERSISTENT_LIFETIME_THRESHOLD);

        client.set_goal(&creator, &750);
        assert_eq!(
            persistent_ttl(&env, &client.address, &goal_key),
            PERSISTENT_BUMP_AMOUNT
        );
    }

    #[test]
    fn test_bump_creator_extends_idle_profile_without_changing_it() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, donation_contract) = setup(&env);
        let creator = Address::generate(&env);
        client.register_creator(&creator, &s(&env, "idle"));
        client.record_donation(&donation_contract, &creator, &42);
        client.set_goal(&creator, &9_000);
        let before = client.get_creator(&creator).unwrap();

        env.ledger().with_mut(|li| li.sequence_number += DECAY);
        let username_key = (USERNAME_KEY, s(&env, "idle"));
        let goal_key = (GOAL_KEY, creator.clone());
        assert!(persistent_ttl(&env, &client.address, &creator) < PERSISTENT_LIFETIME_THRESHOLD);

        // Permissionless: no auth is mocked for the keeper.
        client.bump_creator(&creator);

        assert_eq!(
            persistent_ttl(&env, &client.address, &creator),
            PERSISTENT_BUMP_AMOUNT
        );
        assert_eq!(
            persistent_ttl(&env, &client.address, &username_key),
            PERSISTENT_BUMP_AMOUNT
        );
        assert_eq!(
            persistent_ttl(&env, &client.address, &goal_key),
            PERSISTENT_BUMP_AMOUNT
        );
        assert_eq!(client.get_creator(&creator).unwrap(), before);
        assert_eq!(client.get_goal(&creator), Some(9_000));
    }

    #[test]
    fn test_bump_creator_is_a_noop_for_unknown_creators() {
        let env = Env::default();
        let (client, _, _) = setup(&env);
        let stranger = Address::generate(&env);

        client.bump_creator(&stranger);

        assert_eq!(client.get_creator(&stranger), None);
    }

    #[test]
    fn test_expired_proposal_cannot_execute() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, _) = setup(&env);

        let target = Address::generate(&env);
        let prop_id =
            client.propose_admin_action(&admin, &AdminAction::SetDonationContract(target));

        let prop = client.get_proposal(&prop_id).unwrap();
        assert_eq!(prop.created_at, 0);
        assert_eq!(prop.expires_at, ADMIN_PROPOSAL_TTL_SECONDS);
        assert!(!prop.executed);

        // Well past the proposal's 7-day lifetime. The timelock (0) is long
        // satisfied, so expiry is the only gate that can refuse execution.
        env.ledger()
            .with_mut(|li| li.timestamp = ADMIN_PROPOSAL_TTL_SECONDS + 1);

        assert_eq!(
            client.try_execute_admin_action(&admin, &prop_id),
            Err(Ok(RegistryError::ProposalExpired.into()))
        );
        assert!(!client.get_proposal(&prop_id).unwrap().executed);
    }

    #[test]
    fn test_cancelled_proposal_cannot_execute() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, _) = setup(&env);

        let target = Address::generate(&env);
        let prop_id =
            client.propose_admin_action(&admin, &AdminAction::SetDonationContract(target));

        client.cancel_admin_action(&admin, &prop_id);

        let prop = client.get_proposal(&prop_id).unwrap();
        assert!(prop.cancelled);
        assert!(!prop.executed);

        // Even after the timelock passes, a cancelled proposal must never execute.
        env.ledger().with_mut(|li| li.timestamp = 10);
        assert_eq!(
            client.try_execute_admin_action(&admin, &prop_id),
            Err(Ok(RegistryError::ProposalCancelled.into()))
        );
        let prop_after = client.get_proposal(&prop_id).unwrap();
        assert!(prop_after.cancelled);
        assert!(!prop_after.executed);
    }

    #[test]
    fn test_approve_rejects_cancelled_proposal() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, _) = setup(&env);

        let target = Address::generate(&env);
        let prop_id =
            client.propose_admin_action(&admin, &AdminAction::SetDonationContract(target));
        client.cancel_admin_action(&admin, &prop_id);

        let prop = client.get_proposal(&prop_id).unwrap();
        assert!(prop.cancelled);
        assert!(!prop.executed);

        // A cancelled proposal cannot be approved: the revert happens before
        // the approval is recorded, so no `prop_approved` event is emitted.
        assert_eq!(
            client.try_approve_admin_action(&admin, &prop_id),
            Err(Ok(RegistryError::ProposalCancelled.into()))
        );
        assert!(!client.get_proposal(&prop_id).unwrap().executed);
    }

    #[test]
    fn test_approve_rejects_expired_proposal() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admin, _) = setup(&env);

        let target = Address::generate(&env);
        let prop_id =
            client.propose_admin_action(&admin, &AdminAction::SetDonationContract(target));
        let prop = client.get_proposal(&prop_id).unwrap();
        assert_eq!(prop.expires_at, ADMIN_PROPOSAL_TTL_SECONDS);

        // Well past the proposal's 7-day lifetime.
        env.ledger()
            .with_mut(|li| li.timestamp = ADMIN_PROPOSAL_TTL_SECONDS + 1);

        assert_eq!(
            client.try_approve_admin_action(&admin, &prop_id),
            Err(Ok(RegistryError::ProposalExpired.into()))
        );
        assert!(!client.get_proposal(&prop_id).unwrap().executed);
    }

    #[test]
    fn test_cancel_requires_threshold_of_non_proposer_admins() {
        let env = Env::default();
        env.mock_all_auths();

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);
        let admin3 = Address::generate(&env);
        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![&env, admin1.clone(), admin2.clone(), admin3.clone()],
                2u32,
                0u64,
                Address::generate(&env),
            ),
        );
        let client = CreatorRegistryContractClient::new(&env, &contract_id);

        let target = Address::generate(&env);
        let prop_id =
            client.propose_admin_action(&admin1, &AdminAction::SetDonationContract(target));

        // A single non-proposer request (1 < threshold 2) is recorded only.
        client.cancel_admin_action(&admin2, &prop_id);
        assert!(!client.get_proposal(&prop_id).unwrap().cancelled);

        // The second request reaches the threshold: the proposal is cancelled.
        client.cancel_admin_action(&admin3, &prop_id);
        let prop = client.get_proposal(&prop_id).unwrap();
        assert!(prop.cancelled);
        assert!(!prop.executed);
    }

    #[test]
    fn test_approval_from_removed_admin_does_not_count() {
        let env = Env::default();
        env.mock_all_auths();

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);
        let admin3 = Address::generate(&env);

        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![&env, admin1.clone(), admin2.clone(), admin3.clone()],
                2u32,
                10u64,
                Address::generate(&env),
            ),
        );
        let client = CreatorRegistryContractClient::new(&env, &contract_id);

        // Proposal 0 collects approvals from admin1 and admin3, so the cached
        // count already equals the threshold.
        let new_donation = Address::generate(&env);
        let prop0 = client.propose_admin_action(
            &admin1,
            &AdminAction::SetDonationContract(new_donation.clone()),
        );
        client.approve_admin_action(&admin3, &prop0);
        assert_eq!(client.get_proposal(&prop0).unwrap().approvals_count, 2);

        // Proposal 1 removes admin3 and is approved by admin1 + admin2.
        let prop1 = client.propose_admin_action(&admin1, &AdminAction::RemoveAdmin(admin3.clone()));
        client.approve_admin_action(&admin2, &prop1);

        env.ledger().with_mut(|li| li.timestamp = 20);
        client.execute_admin_action(&admin1, &prop1);
        assert!(!client.is_admin(&admin3));

        // admin3's stale approval on proposal 0 no longer counts: the recount
        // sees only admin1, which is below the 2-of-3 threshold, so execution
        // is refused even though `approvals_count` says 2.
        assert!(client.try_execute_admin_action(&admin1, &prop0).is_err());
        let prop0_after = client.get_proposal(&prop0).unwrap();
        assert!(!prop0_after.executed);
        assert_eq!(prop0_after.approvals_count, 2);

        // A current admin's approval lifts the recount to the threshold.
        client.approve_admin_action(&admin2, &prop0);
        client.execute_admin_action(&admin1, &prop0);
        assert!(client.get_proposal(&prop0).unwrap().executed);
    }

    #[test]
    fn test_readded_admin_approval_does_not_revive_old_vote() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admins) = deploy_with_admins(&env, 3, 2);
        let admin1 = admins.get(0).unwrap();
        let admin2 = admins.get(1).unwrap();
        let admin3 = admins.get(2).unwrap();

        // prop0 has approvals from admin1 (proposer) and admin3.
        let prop0 = client.propose_admin_action(
            &admin1,
            &AdminAction::SetDonationContract(Address::generate(&env)),
        );
        client.approve_admin_action(&admin3, &prop0);

        // Remove admin3.
        let remove =
            client.propose_admin_action(&admin1, &AdminAction::RemoveAdmin(admin3.clone()));
        client.approve_admin_action(&admin2, &remove);
        client.execute_admin_action(&admin1, &remove);
        assert!(!client.is_admin(&admin3));

        // Re-add admin3.
        let readd = client.propose_admin_action(&admin1, &AdminAction::AddAdmin(admin3.clone()));
        client.approve_admin_action(&admin2, &readd);
        client.execute_admin_action(&admin1, &readd);
        assert!(client.is_admin(&admin3));

        // admin3's old approval no longer counts, so prop0 has only one vote.
        assert_eq!(
            client.try_execute_admin_action(&admin1, &prop0),
            Err(Ok(RegistryError::Unauthorized.into()))
        );

        // A fresh approval from admin3 reaches the threshold.
        client.approve_admin_action(&admin3, &prop0);
        client.execute_admin_action(&admin1, &prop0);
        assert!(client.get_proposal(&prop0).unwrap().executed);
    }

    #[test]
    fn test_readded_admin_cancel_request_does_not_revive_old_vote() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admins) = deploy_with_admins(&env, 3, 2);
        let admin1 = admins.get(0).unwrap();
        let admin2 = admins.get(1).unwrap();
        let admin3 = admins.get(2).unwrap();

        let prop = client.propose_admin_action(
            &admin1,
            &AdminAction::SetDonationContract(Address::generate(&env)),
        );

        // admin3 requests cancellation (1 < threshold 2).
        client.cancel_admin_action(&admin3, &prop);
        assert!(!client.get_proposal(&prop).unwrap().cancelled);

        // Remove and re-add admin3.
        let remove =
            client.propose_admin_action(&admin1, &AdminAction::RemoveAdmin(admin3.clone()));
        client.approve_admin_action(&admin2, &remove);
        client.execute_admin_action(&admin1, &remove);
        let readd = client.propose_admin_action(&admin1, &AdminAction::AddAdmin(admin3.clone()));
        client.approve_admin_action(&admin2, &readd);
        client.execute_admin_action(&admin1, &readd);

        // admin2's request plus admin3's stale request must not reach the threshold.
        client.cancel_admin_action(&admin2, &prop);
        assert!(!client.get_proposal(&prop).unwrap().cancelled);

        // A fresh request from admin3 reaches the threshold.
        client.cancel_admin_action(&admin3, &prop);
        assert!(client.get_proposal(&prop).unwrap().cancelled);
    }

    #[test]
    fn test_admin_proposal_extends_persistent_ttl() {
        let env = Env::default();
        env.mock_all_auths();

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);
        let initial_donation = Address::generate(&env);
        let new_donation = Address::generate(&env);

        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![&env, admin1.clone(), admin2.clone()],
                2u32,
                50u64,
                initial_donation,
            ),
        );
        let client = CreatorRegistryContractClient::new(&env, &contract_id);

        let prop_id = client.propose_admin_action(
            &admin1,
            &AdminAction::SetDonationContract(new_donation.clone()),
        );

        let expected_ttl = common::proposal_bump_amount(50);
        assert_eq!(
            persistent_ttl(&env, &client.address, &(PROPOSAL_KEY, prop_id)),
            expected_ttl
        );
        assert_eq!(
            persistent_ttl(
                &env,
                &client.address,
                &(APPROVAL_KEY, prop_id, admin1.clone())
            ),
            expected_ttl
        );
        assert_eq!(
            persistent_ttl(&env, &client.address, &PROPOSAL_COUNTER_KEY),
            PERSISTENT_BUMP_AMOUNT
        );

        // Approve
        client.approve_admin_action(&admin2, &prop_id);
        assert_eq!(
            persistent_ttl(
                &env,
                &client.address,
                &(APPROVAL_KEY, prop_id, admin2.clone())
            ),
            expected_ttl
        );
        assert_eq!(
            persistent_ttl(&env, &client.address, &(PROPOSAL_KEY, prop_id)),
            expected_ttl
        );

        // Execute
        env.ledger().with_mut(|li| li.timestamp = 60);
        client.execute_admin_action(&admin1, &prop_id);
        assert_eq!(
            persistent_ttl(&env, &client.address, &(PROPOSAL_KEY, prop_id)),
            expected_ttl
        );
    }

    #[test]
    fn test_admin_proposal_cancel_extends_persistent_ttl() {
        let env = Env::default();
        env.mock_all_auths();

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);
        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![&env, admin1.clone(), admin2.clone()],
                2u32,
                100u64,
                Address::generate(&env),
            ),
        );
        let client = CreatorRegistryContractClient::new(&env, &contract_id);

        let prop_id = client.propose_admin_action(
            &admin1,
            &AdminAction::SetDonationContract(Address::generate(&env)),
        );

        // Admin2 requests cancellation
        client.cancel_admin_action(&admin2, &prop_id);
        let expected_ttl = common::proposal_bump_amount(100);
        assert_eq!(
            persistent_ttl(
                &env,
                &client.address,
                &(CANCEL_KEY, prop_id, admin2.clone())
            ),
            expected_ttl
        );

        // Proposer cancels unilaterally
        client.cancel_admin_action(&admin1, &prop_id);
        assert_eq!(
            persistent_ttl(&env, &client.address, &(PROPOSAL_KEY, prop_id)),
            expected_ttl
        );
    }

    #[test]
    fn test_approve_rejects_cancelled_and_expired_proposals() {
        let env = Env::default();
        env.mock_all_auths();

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);
        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![&env, admin1.clone(), admin2.clone()],
                2u32,
                0u64,
                Address::generate(&env),
            ),
        );
        let client = CreatorRegistryContractClient::new(&env, &contract_id);

        let target = Address::generate(&env);
        let prop_id =
            client.propose_admin_action(&admin1, &AdminAction::SetDonationContract(target));

        client.cancel_admin_action(&admin1, &prop_id);
        assert_eq!(
            client.try_approve_admin_action(&admin2, &prop_id),
            Err(Ok(RegistryError::ProposalCancelled.into()))
        );

        let target2 = Address::generate(&env);
        let prop2_id =
            client.propose_admin_action(&admin1, &AdminAction::SetDonationContract(target2));
        env.ledger()
            .with_mut(|li| li.timestamp = ADMIN_PROPOSAL_TTL_SECONDS + 1);
        assert_eq!(
            client.try_approve_admin_action(&admin2, &prop2_id),
            Err(Ok(RegistryError::ProposalExpired.into()))
        );
    }

    #[test]
    #[should_panic(expected = "duplicate admin in admin list")]
    fn test_constructor_rejects_duplicate_admins() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let admins = vec![&env, admin.clone(), admin.clone()];
        env.register(
            CreatorRegistryContract,
            (admins, 1u32, 0u64, Address::generate(&env)),
        );
    }

    #[test]
    fn test_remove_admin_revokes_primary_admin_privileges() {
        let env = Env::default();
        env.mock_all_auths();

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);
        let admin3 = Address::generate(&env);

        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![&env, admin1.clone(), admin2.clone(), admin3.clone()],
                2u32,
                0u64,
                Address::generate(&env),
            ),
        );
        let client = CreatorRegistryContractClient::new(&env, &contract_id);

        let prop_id =
            client.propose_admin_action(&admin2, &AdminAction::RemoveAdmin(admin1.clone()));
        client.approve_admin_action(&admin3, &prop_id);
        client.execute_admin_action(&admin2, &prop_id);

        assert!(!client.is_admin(&admin1));
    }

    #[test]
    fn test_remove_primary_admin_reassigns_admin_key_on_single_admin_deployment() {
        let env = Env::default();
        env.mock_all_auths();

        let admin1 = Address::generate(&env);
        let admin2 = Address::generate(&env);

        let contract_id = env.register(
            CreatorRegistryContract,
            (
                vec![&env, admin1.clone(), admin2.clone()],
                2u32,
                0u64,
                Address::generate(&env),
            ),
        );
        let client = CreatorRegistryContractClient::new(&env, &contract_id);

        // Lower threshold to 1 first
        let threshold_prop = client.propose_admin_action(&admin1, &AdminAction::SetThreshold(1));
        client.approve_admin_action(&admin2, &threshold_prop);
        client.execute_admin_action(&admin1, &threshold_prop);

        // Remove admin1 (primary admin)
        let remove_prop =
            client.propose_admin_action(&admin2, &AdminAction::RemoveAdmin(admin1.clone()));
        client.execute_admin_action(&admin2, &remove_prop);

        assert!(!client.is_admin(&admin1));
        assert!(client.is_admin(&admin2));

        // admin2 is now sole admin and threshold is 1; set_donation_contract direct call works for admin2
        let new_donation = Address::generate(&env);
        client.set_donation_contract(&new_donation);
        let creator = Address::generate(&env);
        client.register_creator(&creator, &soroban_sdk::String::from_str(&env, "alice"));
        client.record_donation(&new_donation, &creator, &50);
        let profile = client.get_creator(&creator).unwrap();
        assert_eq!(profile.total_donations, 50);
    }

    // ---- #563: username validation errors ----

    #[test]
    fn test_username_empty() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);
        let creator = Address::generate(&env);
        let res = client.try_register_creator(&creator, &String::from_bytes(&env, b""));
        assert_eq!(
            res.unwrap_err().unwrap(),
            RegistryError::EmptyUsername.into()
        );
    }

    #[test]
    fn test_username_too_long_33_bytes() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);
        let creator = Address::generate(&env);
        let name = String::from_bytes(&env, &[b'a'; 33]);
        let res = client.try_register_creator(&creator, &name);
        assert_eq!(
            res.unwrap_err().unwrap(),
            RegistryError::UsernameTooLong.into()
        );
    }

    #[test]
    fn test_username_uppercase_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);
        let creator = Address::generate(&env);
        let res = client.try_register_creator(&creator, &s(&env, "UpperCase"));
        assert_eq!(
            res.unwrap_err().unwrap(),
            RegistryError::InvalidUsernameChars.into()
        );
    }

    #[test]
    fn test_username_taken_by_second_address() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);
        let c1 = Address::generate(&env);
        let c2 = Address::generate(&env);
        client.register_creator(&c1, &s(&env, "shared_name"));
        let res = client.try_register_creator(&c2, &s(&env, "shared_name"));
        assert_eq!(
            res.unwrap_err().unwrap(),
            RegistryError::UsernameTaken.into()
        );
    }

    // ---- #563: InvalidGoal ----

    #[test]
    fn test_set_goal_invalid() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _, _) = setup(&env);
        let creator = Address::generate(&env);
        client.register_creator(&creator, &s(&env, "dev"));
        let res = client.try_set_goal(&creator, &-1i128);
        assert_eq!(res.unwrap_err().unwrap(), RegistryError::InvalidGoal.into());
    }

    // ---- #563: AlreadyApproved on double approval ----

    #[test]
    fn test_double_approval_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let a1 = Address::generate(&env);
        let a2 = Address::generate(&env);
        let admins = soroban_sdk::vec![&env, a1.clone(), a2.clone()];
        let id = env.register(
            CreatorRegistryContract,
            (admins, 2u32, 0u64, Address::generate(&env)),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        let pid = client.propose_admin_action(
            &a1,
            &AdminAction::SetDonationContract(Address::generate(&env)),
        );
        client.approve_admin_action(&a2, &pid);
        let res = client.try_approve_admin_action(&a2, &pid);
        assert_eq!(
            res.unwrap_err().unwrap(),
            RegistryError::AlreadyApproved.into()
        );
    }

    // ---- #563: TimelockNotElapsed ----

    #[test]
    fn test_execute_before_eta_fails() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let admins = soroban_sdk::vec![&env, admin.clone()];
        let id = env.register(
            CreatorRegistryContract,
            (admins, 1u32, 100u64, Address::generate(&env)),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        let pid = client.propose_admin_action(
            &admin,
            &AdminAction::SetDonationContract(Address::generate(&env)),
        );
        env.ledger().with_mut(|li| li.timestamp = 50);
        let res = client.try_execute_admin_action(&admin, &pid);
        assert_eq!(
            res.unwrap_err().unwrap(),
            RegistryError::TimelockNotElapsed.into()
        );
    }

    // ---- #563: executing AddAdmin, RemoveAdmin, SetThreshold ----

    #[test]
    fn test_execute_add_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let admins = soroban_sdk::vec![&env, admin.clone()];
        let id = env.register(
            CreatorRegistryContract,
            (admins, 1u32, 0u64, Address::generate(&env)),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        let new_admin = Address::generate(&env);
        let pid = client.propose_admin_action(&admin, &AdminAction::AddAdmin(new_admin.clone()));
        client.execute_admin_action(&admin, &pid);
        assert!(client.is_admin(&new_admin));
    }

    #[test]
    fn test_execute_remove_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let a1 = Address::generate(&env);
        let a2 = Address::generate(&env);
        let admins = soroban_sdk::vec![&env, a1.clone(), a2.clone()];
        let id = env.register(
            CreatorRegistryContract,
            (admins, 1u32, 0u64, Address::generate(&env)),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        let pid = client.propose_admin_action(&a1, &AdminAction::RemoveAdmin(a2.clone()));
        client.execute_admin_action(&a1, &pid);
        assert!(!client.is_admin(&a2));
    }

    #[test]
    fn test_execute_set_threshold() {
        let env = Env::default();
        env.mock_all_auths();
        let a1 = Address::generate(&env);
        let a2 = Address::generate(&env);
        let admins = soroban_sdk::vec![&env, a1.clone(), a2.clone()];
        let id = env.register(
            CreatorRegistryContract,
            (admins, 1u32, 0u64, Address::generate(&env)),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        let pid = client.propose_admin_action(&a1, &AdminAction::SetThreshold(2));
        client.execute_admin_action(&a1, &pid);
    }

    // ---- #556: registry event assertions ----

    fn reg_events_by_topic(env: &Env, topic: &str) -> u32 {
        let mut n = 0u32;
        let expected_topic = soroban_sdk::xdr::ScVal::Symbol(topic.try_into().unwrap());
        for event in env.events().all().events() {
            let soroban_sdk::xdr::ContractEventBody::V0(body) = &event.body;
            if body.topics.first() == Some(&expected_topic) {
                n += 1;
            }
        }
        n
    }

    #[test]
    fn test_registry_add_admin_emits_event() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let admins = soroban_sdk::vec![&env, admin.clone()];
        let id = env.register(
            CreatorRegistryContract,
            (admins, 1u32, 0u64, Address::generate(&env)),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        let new_admin = Address::generate(&env);
        let pid = client.propose_admin_action(&admin, &AdminAction::AddAdmin(new_admin));
        client.execute_admin_action(&admin, &pid);
        assert_eq!(reg_events_by_topic(&env, "admin_added"), 1);
    }

    #[test]
    fn test_registry_remove_admin_emits_event() {
        let env = Env::default();
        env.mock_all_auths();
        let a1 = Address::generate(&env);
        let a2 = Address::generate(&env);
        let admins = soroban_sdk::vec![&env, a1.clone(), a2.clone()];
        let id = env.register(
            CreatorRegistryContract,
            (admins, 1u32, 0u64, Address::generate(&env)),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        let pid = client.propose_admin_action(&a1, &AdminAction::RemoveAdmin(a2));
        client.execute_admin_action(&a1, &pid);
        assert_eq!(reg_events_by_topic(&env, "admin_removed"), 1);
    }

    #[test]
    fn test_registry_set_threshold_emits_event() {
        let env = Env::default();
        env.mock_all_auths();
        let a1 = Address::generate(&env);
        let a2 = Address::generate(&env);
        let admins = soroban_sdk::vec![&env, a1.clone(), a2.clone()];
        let id = env.register(
            CreatorRegistryContract,
            (admins, 1u32, 0u64, Address::generate(&env)),
        );
        let client = CreatorRegistryContractClient::new(&env, &id);

        let pid = client.propose_admin_action(&a1, &AdminAction::SetThreshold(2));
        client.execute_admin_action(&a1, &pid);
        assert_eq!(reg_events_by_topic(&env, "threshold_chg"), 1);
    }

    #[test]
    fn test_legacy_set_donation_contract_emits_event() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, _admin, _old_donation) = setup(&env);
        let new_donation = Address::generate(&env);
        client.set_donation_contract(&new_donation);
        assert_eq!(reg_events_by_topic(&env, "donation_chg"), 1);
    }

    // ---- #654: admin set cap ----

    #[test]
    fn test_constructor_accepts_max_admins() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admins) = deploy_with_admins(&env, common::MAX_ADMINS, 1);
        assert!(client.is_admin(&admins.get(0).unwrap()));
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #31)")]
    fn test_constructor_rejects_more_than_max_admins() {
        let env = Env::default();
        env.mock_all_auths();
        let mut admins = Vec::new(&env);
        for _ in 0..=common::MAX_ADMINS {
            admins.push_back(Address::generate(&env));
        }
        env.register(
            CreatorRegistryContract,
            (admins, 1u32, 0u64, Address::generate(&env)),
        );
    }

    #[test]
    fn test_add_admin_at_cap_rejected_on_propose_and_execute() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, admins) = deploy_with_admins(&env, common::MAX_ADMINS - 1, 1);
        let proposer = admins.get(0).unwrap();

        // Two proposals queued while there is one free seat.
        let a = Address::generate(&env);
        let b = Address::generate(&env);
        let pa = client.propose_admin_action(&proposer, &AdminAction::AddAdmin(a.clone()));
        let pb = client.propose_admin_action(&proposer, &AdminAction::AddAdmin(b.clone()));
        client.execute_admin_action(&proposer, &pa);
        assert!(client.is_admin(&a));

        // The set is now at the cap: the second queued proposal fails at
        // execution, and a fresh one fails at proposal time.
        assert_eq!(
            client.try_execute_admin_action(&proposer, &pb),
            Err(Ok(RegistryError::TooManyAdmins.into()))
        );
        assert!(!client.is_admin(&b));
        assert_eq!(
            client.try_propose_admin_action(&proposer, &AdminAction::AddAdmin(b)),
            Err(Ok(RegistryError::TooManyAdmins.into()))
        );
    }

    /// Worst-case governance call at the cap: every admin has approved, so
    /// execution recounts `MAX_ADMINS` approvals. The ceilings are deliberately
    /// generous (~2x observed) so only a real regression trips them.
    #[test]
    fn test_execute_at_max_admins_stays_within_budget() {
        const CPU_CEILING: u64 = 2_500_000; // observed ~1.1M
        const MEM_CEILING: u64 = 1_000_000; // observed ~0.43M
        const READ_ENTRY_CEILING: u32 = 70; // observed ~45; Soroban allows 100
        let env = Env::default();
        env.mock_all_auths();
        let n = common::MAX_ADMINS;
        let (client, admins) = deploy_with_admins(&env, n, n);
        let proposer = admins.get(0).unwrap();
        let pid = client.propose_admin_action(&proposer, &AdminAction::SetThreshold(1));
        for i in 1..n {
            client.approve_admin_action(&admins.get(i).unwrap(), &pid);
        }
        client.execute_admin_action(&proposer, &pid);

        let est = env.cost_estimate();
        let cpu = est.budget().cpu_instruction_cost();
        let mem = est.budget().memory_bytes_cost();
        let res = est.resources();
        std::println!(
            "registry execute at cap: cpu={cpu} mem={mem} disk_reads={} mem_reads={}",
            res.disk_read_entries,
            res.memory_read_entries
        );
        assert!(cpu < CPU_CEILING, "cpu {cpu}");
        assert!(mem < MEM_CEILING, "mem {mem}");
        assert!(
            res.disk_read_entries + res.memory_read_entries < READ_ENTRY_CEILING,
            "ledger read entries regressed"
        );
        assert!(client.is_admin(&admins.get(0).unwrap()));
    }
}
