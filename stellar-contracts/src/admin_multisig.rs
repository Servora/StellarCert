use soroban_sdk::{
    contract, contractevent, contracttype, Address, BytesN, Env, IntoVal, String, Val, Vec,
};

use crate::Pagination;

/// Hard cap on admin-multisig signer set size (#1369).
/// Bound by Soroban per-transaction auth-entry limits so
/// `init_admin_multisig` cannot require unbounded `require_auth` calls.
pub const MAX_ADMIN_MULTISIG_SIGNERS: u32 = 20;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AdminAction {
    UpgradeContract(BytesN<32>),
    RemoveIssuer(Address),
    ReAddIssuer(Address),
    UpdateConfig(u32, Vec<Address>, u32),
    Other(String),
    /// Release the circuit breaker (#1551). Any single signer can pause the
    /// contract, but resuming needs a threshold-approved proposal.
    Unpause,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminMultisigConfig {
    pub threshold: u32,
    pub signers: Vec<Address>,
    pub proposal_window: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AdminProposalStatus {
    /// Submitted and collecting approvals.
    Pending,
    /// Threshold reached; the action is about to be (or has just been) executed.
    Approved,
    /// The action ran successfully.
    Executed,
    /// The proposal window closed before the threshold was reached.
    Expired,
    /// Voted down via `reject_action` (#1550): enough signers rejected it
    /// that the approval threshold can no longer be reached. Terminal; the
    /// action never executed. A proposer cancellation is recorded as
    /// `Cancelled` instead, and a proposal that simply ran out of time as
    /// `Expired`, so the three are distinguishable in audit logs and in the
    /// event stream.
    Rejected,
    /// Withdrawn by its proposer via `cancel_proposal`. Terminal, like
    /// `Rejected`, but deliberately a distinct status so a cancellation is
    /// never reported as a rejection.
    Cancelled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminProposal {
    pub id: String,
    pub action: AdminAction,
    pub proposer: Address,
    pub approvals: Vec<Address>,
    pub created_ledger: u32,
    pub expires_at_ledger: u32,
    pub status: AdminProposalStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaginatedAdminProposals {
    pub data: Vec<AdminProposal>,
    pub total: u32,
    pub page: u32,
    pub limit: u32,
    pub has_next: bool,
}

// Admin multisig contract events. Declared with `#[contractevent]` so the topic
// list and payload shape are checked at compile time and published into the
// contract spec. The `topics = [...]` lists reproduce the two-symbol topics the
// previous untyped `env.events().publish` calls used, keeping the on-chain event
// stream wire-compatible; the payload is a map keyed by field name.
//
// `ProposalExecutedEvent` is the exception: the call it replaces published a bare
// `proposal_id` string rather than a struct, so it uses `data_format =
// "single-value"` to stay byte-for-byte identical.
#[contractevent(topics = ["proposal", "created"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalCreatedEvent {
    pub proposal_id: String,
    pub proposer: Address,
    pub expires_at_ledger: u32,
}

#[contractevent(topics = ["proposal", "approved"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalApprovedEvent {
    pub proposal_id: String,
    pub approver: Address,
    pub approval_count: u32,
    pub threshold: u32,
}

#[contractevent(topics = ["proposal", "canceled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalCanceledEvent {
    pub proposal_id: String,
    pub proposer: Address,
}

/// A signer voted against a proposal (#1550). `rejection_count` counts all
/// rejections so far; `rejected` is true when this vote made the proposal
/// `Rejected` (approval threshold no longer reachable).
#[contractevent(topics = ["proposal", "rejected"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalRejectedEvent {
    pub proposal_id: String,
    pub rejecter: Address,
    pub rejection_count: u32,
    pub rejected: bool,
}

/// A signer engaged the circuit breaker (#1551).
#[contractevent(topics = ["admin_ms", "paused"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminMultisigPausedEvent {
    pub signer: Address,
}

/// A threshold-approved `Unpause` proposal released the circuit breaker (#1551).
#[contractevent(topics = ["admin_ms", "unpaused"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminMultisigUnpausedEvent {
    pub proposal_id: String,
}

#[contractevent(topics = ["proposal", "executed"], data_format = "single-value")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalExecutedEvent {
    pub proposal_id: String,
}

#[contract]
pub struct AdminMultisigContract;

// Exported only when this contract is the one being built; see Cargo.toml.
#[cfg_attr(
    any(not(target_family = "wasm"), feature = "admin-multisig"),
    soroban_sdk::contractimpl
)]
impl AdminMultisigContract {
    fn set_instance<K, V>(env: &Env, key: &K, value: &V)
    where
        K: IntoVal<Env, Val>,
        V: IntoVal<Env, Val>,
    {
        env.storage().instance().set(key, value);
        crate::persistent::extend_instance_ttl(env, None);
    }

    /// Persist a keyed record in persistent storage (per-id entries).
    /// Used for AdminProposal and RemovedIssuer so instance storage stays bounded.
    fn set_persistent<K, V>(env: &Env, key: &K, value: &V)
    where
        K: IntoVal<Env, Val> + Clone,
        V: IntoVal<Env, Val>,
    {
        env.storage().persistent().set(key, value);
        crate::persistent::extend_ttl(env, key, None);
    }

    /// Installs the admin signer set.
    ///
    /// Every proposed signer must authorize. There is no admin address to
    /// authenticate against at this point, and a signer set is exactly the
    /// thing being established — so consent from the whole set is the only
    /// check that actually means anything here.
    pub fn init_admin_multisig(
        env: Env,
        threshold: u32,
        signers: Vec<Address>,
        proposal_window: u32,
    ) {
        Self::validate_config(&signers, threshold, proposal_window);

        for signer in signers.iter() {
            signer.require_auth();
        }

        if env
            .storage()
            .instance()
            .has(&AdminMultisigDataKey::AdminConfig)
        {
            panic!("Admin multisig already initialized");
        }

        Self::set_instance(
            &env,
            &AdminMultisigDataKey::AdminConfig,
            &AdminMultisigConfig {
                threshold,
                signers,
                proposal_window,
            },
        );
    }

    pub fn get_config(env: Env) -> AdminMultisigConfig {
        env.storage()
            .instance()
            .get(&AdminMultisigDataKey::AdminConfig)
            .expect("Admin multisig not initialized")
    }

    pub fn propose_action(
        env: Env,
        proposal_id: String,
        proposer: Address,
        action: AdminAction,
    ) -> AdminProposal {
        proposer.require_auth();
        Self::assert_action_allowed(&env, &action);

        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &proposer);

        let proposal_key = AdminMultisigDataKey::AdminProposal(proposal_id.clone());
        if env.storage().persistent().has(&proposal_key) {
            panic!("Proposal already exists");
        }
        Self::validate_action(&action);

        let created_ledger = env.ledger().sequence();
        let expires_at_ledger = created_ledger.saturating_add(config.proposal_window);

        let proposal = AdminProposal {
            id: proposal_id.clone(),
            action,
            proposer: proposer.clone(),
            approvals: Vec::new(&env),
            created_ledger,
            expires_at_ledger,
            status: AdminProposalStatus::Pending,
        };

        Self::set_persistent(&env, &proposal_key, &proposal);
        for signer in config.signers.iter() {
            Self::append_proposal_id(
                &env,
                AdminMultisigDataKey::SignerProposalIds(signer),
                proposal_id.clone(),
            );
        }
        ProposalCreatedEvent {
            proposal_id,
            proposer,
            expires_at_ledger,
        }
        .publish(&env);

        proposal
    }

    pub fn approve_action(env: Env, proposal_id: String, approver: Address) -> AdminProposalStatus {
        approver.require_auth();

        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &approver);

        let proposal_key = AdminMultisigDataKey::AdminProposal(proposal_id.clone());
        let mut proposal: AdminProposal = env
            .storage()
            .persistent()
            .get(&proposal_key)
            .expect("Proposal not found");

        if proposal.status != AdminProposalStatus::Pending {
            panic!("Proposal is not pending");
        }
        Self::assert_action_allowed(&env, &proposal.action);

        let current_ledger = env.ledger().sequence();
        if current_ledger > proposal.expires_at_ledger {
            proposal.status = AdminProposalStatus::Expired;
            Self::set_persistent(&env, &proposal_key, &proposal);
            return AdminProposalStatus::Expired;
        }

        if proposal.proposer == approver {
            panic!("Proposer cannot approve their own action");
        }

        if proposal.approvals.contains(&approver) {
            panic!("Already approved by this signer");
        }

        if Self::get_rejections(&env, &proposal_id).contains(&approver) {
            panic!("Signer already rejected this proposal");
        }

        proposal.approvals.push_back(approver.clone());
        let mut approval_count = 0u32;
        for a in proposal.approvals.iter() {
            if config.signers.contains(&a) {
                approval_count += 1;
            }
        }

        ProposalApprovedEvent {
            proposal_id: proposal_id.clone(),
            approver,
            approval_count,
            threshold: config.threshold,
        }
        .publish(&env);

        let mut status = AdminProposalStatus::Pending;
        if approval_count >= config.threshold {
            proposal.status = AdminProposalStatus::Approved;
            status = AdminProposalStatus::Approved;
        }

        Self::set_persistent(&env, &proposal_key, &proposal);

        if status == AdminProposalStatus::Approved {
            status = Self::execute_action(env, proposal_id);
        }

        status
    }

    /// Vote against a pending proposal (#1550).
    ///
    /// Any signer other than the proposer may reject (the proposer withdraws
    /// with [`Self::cancel_proposal`] instead), once, and only if they have not
    /// approved it. The rejection is recorded and, as soon as the remaining
    /// possible approvals can no longer reach the threshold, the proposal
    /// becomes [`AdminProposalStatus::Rejected`]: eligible approvers are the
    /// signers other than the proposer, minus those who rejected. Returns the
    /// proposal's status after the vote (`Pending`, `Rejected` or `Expired`).
    pub fn reject_action(env: Env, proposal_id: String, rejecter: Address) -> AdminProposalStatus {
        rejecter.require_auth();

        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &rejecter);

        let proposal_key = AdminMultisigDataKey::AdminProposal(proposal_id.clone());
        let mut proposal: AdminProposal = env
            .storage()
            .persistent()
            .get(&proposal_key)
            .expect("Proposal not found");

        if proposal.status != AdminProposalStatus::Pending {
            panic!("Proposal is not pending");
        }

        if env.ledger().sequence() > proposal.expires_at_ledger {
            proposal.status = AdminProposalStatus::Expired;
            Self::set_persistent(&env, &proposal_key, &proposal);
            return AdminProposalStatus::Expired;
        }

        if proposal.proposer == rejecter {
            panic!("Proposer cannot reject their own action; cancel it instead");
        }
        if proposal.approvals.contains(&rejecter) {
            panic!("Signer already approved this proposal");
        }

        let mut rejections = Self::get_rejections(&env, &proposal_id);
        if rejections.contains(&rejecter) {
            panic!("Already rejected by this signer");
        }
        rejections.push_back(rejecter.clone());
        Self::set_persistent(
            &env,
            &AdminMultisigDataKey::ProposalRejections(proposal_id.clone()),
            &rejections,
        );

        // Signers (other than the proposer) who have not rejected can still
        // approve; if even all of them together cannot reach the threshold,
        // the proposal is voted down.
        let eligible = config
            .signers
            .iter()
            .filter(|s| *s != proposal.proposer && !rejections.contains(s))
            .count() as u32;
        let rejected = eligible < config.threshold;
        if rejected {
            proposal.status = AdminProposalStatus::Rejected;
            Self::set_persistent(&env, &proposal_key, &proposal);
        }

        ProposalRejectedEvent {
            proposal_id,
            rejecter,
            rejection_count: rejections.len(),
            rejected,
        }
        .publish(&env);

        proposal.status
    }

    /// Signers who rejected `proposal_id` (#1550). Signer-only, like
    /// [`Self::get_proposal`].
    pub fn get_proposal_rejections(env: Env, proposal_id: String, caller: Address) -> Vec<Address> {
        caller.require_auth();
        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &caller);
        Self::get_rejections(&env, &proposal_id)
    }

    // --- Circuit breaker (#1551) ---
    //
    // Any single signer can engage the breaker, so one honest signer can halt
    // governance the moment a signer key is suspected compromised. Releasing
    // it needs a threshold-approved `AdminAction::Unpause` proposal, so a
    // compromised key can never lift it alone. While paused, only `Unpause`
    // proposals can be created and approved; every other proposal, and
    // `set_admin_certificate_contract` / `initialize_certificate_contract`,
    // panic with "Contract is paused". Rejecting and cancelling proposals and
    // all reads stay available.

    /// Engage the circuit breaker. Any signer. Idempotent.
    pub fn pause(env: Env, signer: Address) {
        signer.require_auth();
        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &signer);
        Self::set_instance(&env, &AdminMultisigDataKey::Paused, &true);
        AdminMultisigPausedEvent { signer }.publish(&env);
    }

    /// Whether the circuit breaker is engaged.
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&AdminMultisigDataKey::Paused)
            .unwrap_or(false)
    }

    /// Withdraws a pending proposal. Only the original proposer can cancel.
    ///
    /// The stored status becomes [`AdminProposalStatus::Cancelled`] (and the
    /// `proposal/canceled` event is emitted), which is intentionally distinct
    /// from [`AdminProposalStatus::Rejected`]: off-chain audit logs and the
    /// event stream must be able to tell a proposer cancellation apart from a
    /// proposal that was voted down. A `Rejected` proposal never executed; a
    /// `Cancelled` proposal was withdrawn before it could.
    pub fn cancel_proposal(env: Env, proposal_id: String, proposer: Address) {
        proposer.require_auth();

        let proposal_key = AdminMultisigDataKey::AdminProposal(proposal_id.clone());
        let mut proposal: AdminProposal = env
            .storage()
            .persistent()
            .get(&proposal_key)
            .expect("Proposal not found");

        if proposal.proposer != proposer {
            panic!("Only proposer can cancel");
        }

        if proposal.status != AdminProposalStatus::Pending {
            panic!("Proposal is not pending");
        }

        proposal.status = AdminProposalStatus::Cancelled;
        Self::set_persistent(&env, &proposal_key, &proposal);

        ProposalCanceledEvent {
            proposal_id,
            proposer,
        }
        .publish(&env);
    }

    /// Get a governance proposal.
    ///
    /// Proposal contents are sensitive governance data (pending upgrades, issuer
    /// removals, config changes), so reads are restricted to registered admin
    /// signers: the caller must authenticate and be present in the signer set.
    pub fn get_proposal(env: Env, proposal_id: String, caller: Address) -> AdminProposal {
        caller.require_auth();

        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &caller);

        env.storage()
            .persistent()
            .get(&AdminMultisigDataKey::AdminProposal(proposal_id))
            .expect("Proposal not found")
    }

    /// Get pending proposals visible to an authenticated admin signer.
    pub fn get_pending_proposals_for_signer(
        env: Env,
        signer: Address,
        pagination: Pagination,
    ) -> PaginatedAdminProposals {
        signer.require_auth();
        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &signer);

        let proposal_ids = Self::get_proposal_ids(
            &env,
            AdminMultisigDataKey::SignerProposalIds(signer.clone()),
        );
        let mut pending = Vec::<AdminProposal>::new(&env);
        let current_ledger = env.ledger().sequence();
        for proposal_id in proposal_ids.iter() {
            if let Some(proposal) = env
                .storage()
                .persistent()
                .get::<_, AdminProposal>(&AdminMultisigDataKey::AdminProposal(proposal_id))
            {
                if proposal.status == AdminProposalStatus::Pending
                    && current_ledger <= proposal.expires_at_ledger
                {
                    pending.push_back(proposal);
                }
            }
        }

        Self::paginate_proposals(&env, pending, pagination)
    }

    pub fn is_issuer_removed(env: Env, issuer: Address) -> bool {
        env.storage()
            .persistent()
            .get(&AdminMultisigDataKey::RemovedIssuer(issuer))
            .unwrap_or(false)
    }

    pub fn propose_admin_action(
        env: Env,
        proposal_id: String,
        proposer: Address,
        action: AdminAction,
    ) -> AdminProposal {
        Self::propose_action(env, proposal_id, proposer, action)
    }

    pub fn approve_admin_action(
        env: Env,
        proposal_id: String,
        approver: Address,
    ) -> AdminProposalStatus {
        Self::approve_action(env, proposal_id, approver)
    }

    pub fn set_admin_certificate_contract(
        env: Env,
        signer: Address,
        certificate_contract: Address,
    ) {
        signer.require_auth();
        Self::assert_not_paused(&env);

        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &signer);

        Self::set_instance(
            &env,
            &AdminMultisigDataKey::CertificateContractId,
            &certificate_contract,
        );
    }

    /// Initialize the configured certificate contract with this contract as admin.
    pub fn initialize_certificate_contract(env: Env, signer: Address) {
        signer.require_auth();
        Self::assert_not_paused(&env);

        let config = Self::get_config(env.clone());
        Self::require_signer(&config.signers, &signer);

        let certificate_contract: Address = env
            .storage()
            .instance()
            .get(&AdminMultisigDataKey::CertificateContractId)
            .expect("Certificate contract not configured");

        let _: () = env.invoke_contract(
            &certificate_contract,
            &soroban_sdk::Symbol::new(&env, "initialize"),
            soroban_sdk::vec![&env, env.current_contract_address().into_val(&env)],
        );
    }

    pub fn get_admin_certificate_contract(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&AdminMultisigDataKey::CertificateContractId)
            .expect("Certificate contract not configured")
    }

    fn execute_action(env: Env, proposal_id: String) -> AdminProposalStatus {
        let proposal_key = AdminMultisigDataKey::AdminProposal(proposal_id.clone());
        let mut proposal: AdminProposal = env
            .storage()
            .persistent()
            .get(&proposal_key)
            .expect("Proposal not found");

        if proposal.status != AdminProposalStatus::Approved {
            panic!("Proposal is not approved");
        }

        match &proposal.action {
            AdminAction::UpgradeContract(wasm_hash) => {
                let certificate_contract: Address = env
                    .storage()
                    .instance()
                    .get(&AdminMultisigDataKey::CertificateContractId)
                    .expect("Certificate contract not configured");

                let _: () = env.invoke_contract(
                    &certificate_contract,
                    &soroban_sdk::Symbol::new(&env, "upgrade"),
                    soroban_sdk::vec![&env, wasm_hash.clone().into_val(&env)],
                );
            }
            AdminAction::RemoveIssuer(issuer) => {
                Self::set_persistent(
                    &env,
                    &AdminMultisigDataKey::RemovedIssuer(issuer.clone()),
                    &true,
                );

                let certificate_contract: Address = env
                    .storage()
                    .instance()
                    .get(&AdminMultisigDataKey::CertificateContractId)
                    .expect("Certificate contract not configured");

                let _: () = env.invoke_contract(
                    &certificate_contract,
                    &soroban_sdk::Symbol::new(&env, "remove_issuer"),
                    soroban_sdk::vec![&env, issuer.clone().into_val(&env)],
                );
            }
            AdminAction::ReAddIssuer(issuer) => {
                let certificate_contract: Address = env
                    .storage()
                    .instance()
                    .get(&AdminMultisigDataKey::CertificateContractId)
                    .expect("Certificate contract not configured");

                let _: () = env.invoke_contract(
                    &certificate_contract,
                    &soroban_sdk::Symbol::new(&env, "add_issuer"),
                    soroban_sdk::vec![&env, issuer.clone().into_val(&env)],
                );
                env.storage()
                    .persistent()
                    .remove(&AdminMultisigDataKey::RemovedIssuer(issuer.clone()));
            }
            AdminAction::UpdateConfig(threshold, signers, proposal_window) => {
                Self::validate_config(signers, *threshold, *proposal_window);
                Self::set_instance(
                    &env,
                    &AdminMultisigDataKey::AdminConfig,
                    &AdminMultisigConfig {
                        threshold: *threshold,
                        signers: signers.clone(),
                        proposal_window: *proposal_window,
                    },
                );
                // Invalidate approvals from removed signers on other Pending
                // proposals so a threshold drop cannot promote stale votes (#1537).
                Self::scrub_pending_proposal_approvals(&env, signers);
            }
            AdminAction::Other(_) => {
                panic!("Unsupported action type");
            }
            AdminAction::Unpause => {
                Self::set_instance(&env, &AdminMultisigDataKey::Paused, &false);
                AdminMultisigUnpausedEvent {
                    proposal_id: proposal_id.clone(),
                }
                .publish(&env);
            }
        }

        proposal.status = AdminProposalStatus::Executed;
        Self::set_persistent(&env, &proposal_key, &proposal);
        ProposalExecutedEvent { proposal_id }.publish(&env);

        AdminProposalStatus::Executed
    }

    fn assert_not_paused(env: &Env) {
        if Self::is_paused(env.clone()) {
            panic!("Contract is paused");
        }
    }

    /// While paused, only `Unpause` proposals may be created or approved.
    fn assert_action_allowed(env: &Env, action: &AdminAction) {
        if *action != AdminAction::Unpause {
            Self::assert_not_paused(env);
        }
    }

    fn get_rejections(env: &Env, proposal_id: &String) -> Vec<Address> {
        env.storage()
            .persistent()
            .get(&AdminMultisigDataKey::ProposalRejections(
                proposal_id.clone(),
            ))
            .unwrap_or(Vec::new(env))
    }

    fn validate_action(action: &AdminAction) {
        match action {
            AdminAction::UpdateConfig(threshold, signers, proposal_window) => {
                Self::validate_config(signers, *threshold, *proposal_window);
            }
            AdminAction::Other(_) => {
                panic!("Unsupported action type");
            }
            AdminAction::UpgradeContract(_)
            | AdminAction::RemoveIssuer(_)
            | AdminAction::ReAddIssuer(_)
            | AdminAction::Unpause => {}
        }
    }


    fn require_signer(signers: &Vec<Address>, signer: &Address) {
        if !signers.contains(signer) {
            panic!("Not an authorized admin signer");
        }
    }


    fn scrub_pending_proposal_approvals(env: &Env, current_signers: &Vec<Address>) {
        // Walk every current signer's proposal index (union of old+new after
        // config change still covers proposals they were listed on).
        for signer in current_signers.iter() {
            let ids = Self::get_proposal_ids(
                env,
                AdminMultisigDataKey::SignerProposalIds(signer.clone()),
            );
            for proposal_id in ids.iter() {
                let key = AdminMultisigDataKey::AdminProposal(proposal_id.clone());
                let Some(mut proposal) = env
                    .storage()
                    .persistent()
                    .get::<_, AdminProposal>(&key)
                else {
                    continue;
                };
                if proposal.status != AdminProposalStatus::Pending {
                    continue;
                }
                let mut kept = Vec::<Address>::new(env);
                for a in proposal.approvals.iter() {
                    if current_signers.contains(&a) {
                        kept.push_back(a);
                    }
                }
                if kept.len() != proposal.approvals.len() {
                    proposal.approvals = kept;
                    Self::set_persistent(env, &key, &proposal);
                }
            }
        }
    }

    fn append_proposal_id(env: &Env, key: AdminMultisigDataKey, proposal_id: String) {
        let mut proposal_ids = Self::get_proposal_ids(env, key.clone());
        if !proposal_ids.contains(&proposal_id) {
            proposal_ids.push_back(proposal_id);
            Self::set_instance(env, &key, &proposal_ids);
        }
    }

    fn get_proposal_ids(env: &Env, key: AdminMultisigDataKey) -> Vec<String> {
        env.storage()
            .instance()
            .get(&key)
            .unwrap_or(Vec::<String>::new(env))
    }

    fn paginate_proposals(
        env: &Env,
        proposals: Vec<AdminProposal>,
        pagination: Pagination,
    ) -> PaginatedAdminProposals {
        const MAX_PAGE_SIZE: u32 = 100;
        if pagination.limit > MAX_PAGE_SIZE {
            panic!("Pagination limit exceeds maximum allowed");
        }

        let total = proposals.len();
        let mut data = Vec::<AdminProposal>::new(env);
        if pagination.limit == 0 {
            return PaginatedAdminProposals {
                data,
                total,
                page: pagination.page,
                limit: pagination.limit,
                has_next: false,
            };
        }

        let start = pagination
            .page
            .saturating_sub(1)
            .saturating_mul(pagination.limit);
        let end = total.min(start.saturating_add(pagination.limit));
        let mut index = start;
        while index < end {
            if let Some(proposal) = proposals.get(index) {
                data.push_back(proposal);
            }
            index += 1;
        }

        PaginatedAdminProposals {
            data,
            total,
            page: pagination.page,
            limit: pagination.limit,
            has_next: end < total,
        }
    }

    fn validate_config(signers: &Vec<Address>, threshold: u32, proposal_window: u32) {
        #[allow(clippy::unnecessary_cast)]
        if signers.is_empty() || threshold == 0 || threshold > signers.len() as u32 {
            panic!("Invalid admin multisig configuration");
        }
        // #1369 — refuse oversized signer sets (auth-entry / resource budget).
        if signers.len() > MAX_ADMIN_MULTISIG_SIGNERS {
            panic!("Admin multisig signer set exceeds MAX_ADMIN_MULTISIG_SIGNERS");
        }

        let mut i = 0;
        while i < signers.len() {
            let signer = signers.get(i).unwrap();
            let mut j = i + 1;
            while j < signers.len() {
                if signers.get(j).unwrap() == signer {
                    panic!("Invalid admin multisig configuration");
                }
                j += 1;
            }
            i += 1;
        }

        if proposal_window == 0 {
            panic!("Proposal window must be greater than zero");
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AdminMultisigDataKey {
    AdminConfig,
    AdminProposal(String),
    CertificateContractId,
    RemovedIssuer(Address),
    SignerProposalIds(Address),
    /// Signers who voted against a proposal (#1550).
    ProposalRejections(String),
    /// Circuit-breaker flag (#1551), kept in instance storage.
    Paused,
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    #[test]
    #[should_panic(expected = "Invalid admin multisig configuration")]
    fn test_init_rejects_threshold_above_signer_count() {
        let env = Env::default();
        let contract_id = env.register(AdminMultisigContract, ());
        let client = AdminMultisigContractClient::new(&env, &contract_id);

        let signers = soroban_sdk::vec![
            &env,
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ]; // 3 signers

        client.init_admin_multisig(&5u32, &signers, &100u32); // threshold 5 > 3 -> panics
    }
}
