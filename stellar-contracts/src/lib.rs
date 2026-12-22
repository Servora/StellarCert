#![no_std]

// A WASM module can export a function name only once, and these contracts share
// names (initialize, revoke_certificate, approve_request, ...). Build each
// contract on its own, e.g.
//   stellar contract build --no-default-features --features crl
#[cfg(all(
    target_family = "wasm",
    any(
        all(feature = "certificate", feature = "multisig"),
        all(feature = "certificate", feature = "crl"),
        all(feature = "certificate", feature = "admin-multisig"),
        all(feature = "multisig", feature = "crl"),
        all(feature = "multisig", feature = "admin-multisig"),
        all(feature = "crl", feature = "admin-multisig"),
    )
))]
compile_error!("select exactly one contract feature for a WASM build: certificate, multisig, crl or admin-multisig");

#[cfg(all(
    target_family = "wasm",
    not(any(
        feature = "certificate",
        feature = "multisig",
        feature = "crl",
        feature = "admin-multisig"
    ))
))]
compile_error!(
    "no contract selected: enable one of the features certificate, multisig, crl or admin-multisig"
);
use soroban_sdk::{contract, Address, BytesN, Env, IntoVal, String, Symbol, Val, Vec};

mod multisig_common;
// Certificate metadata is stored on `Certificate` via `metadata_uri`; the legacy metadata module was removed.
mod types;
// Explicit re-exports replace `pub use types::*` to avoid ambiguous_glob_reexports
pub use types::{
    CertPaginatedResult, Certificate, CertificateFrozenEvent, CertificateIssuedEvent,
    CertificateMetadataUpdatedEvent, CertificateReinstatedEvent, CertificateReissuedEvent,
    CertificateRevokedEvent, CertificateStatus, CertificateSuspendedEvent, CertificateTransfer,
    CertificateUnfrozenEvent, CertificateVersion, ContractPausedEvent, ContractUnpausedEvent,
    ContractVersion, CrlBackfillEvent, CrlBackfillStatus, CrlContractUpdatedEvent, DataKey,
    IssuerAddedEvent, IssuerRemovedEvent, MultisigConfig, OptionalRequestStatus, PaginatedResult,
    Pagination, PendingRequest, RequestStatus, SignatureResult, TransferAcceptedEvent,
    TransferCompletedEvent, TransferStatus, VerificationReport, VerificationResult,
};

mod multisig;
// MultisigCertificateContract is the only public item in multisig.rs
pub use multisig::MultisigCertificateContract;

mod crl;
// Explicit re-exports replace `pub use crl::*`
pub use crl::{
    CRLContract, CRLContractClient, CRLInfo, CRLRevocationAddedEvent, CRLRevocationRemovedEvent,
    RevocationInfo, RevocationReason,
};

mod transfer_fee;

pub mod persistent;

mod admin_multisig;
// Explicit re-exports replace `pub use admin_multisig::*`
pub use admin_multisig::{
    AdminAction, AdminMultisigConfig, AdminMultisigContract, AdminMultisigContractClient,
    AdminMultisigDataKey, AdminProposal, AdminProposalStatus, PaginatedAdminProposals,
    ProposalApprovedEvent, ProposalCanceledEvent, ProposalCreatedEvent, ProposalExecutedEvent,
};

#[cfg(test)]
mod admin_multisig_test;
#[cfg(test)]
mod comprehensive_tests;
#[cfg(test)]
mod config_binding_test;
#[cfg(test)]
mod crl_test;
#[cfg(test)]
mod events_test;
#[cfg(test)]
mod governance_safety_test;
#[cfg(test)]
mod hardening_test;
#[cfg(test)]
mod issuer_management_test;
#[cfg(test)]
mod issuer_test;
#[cfg(test)]
mod multisig_test;
#[cfg(test)]
mod revoke_sync_test;
#[cfg(test)]
mod status_test;
#[cfg(test)]
mod test;
#[cfg(test)]
mod transfer_security_test;

#[contract]
pub struct CertificateContract;

// Exported only when this contract is the one being built; see Cargo.toml.
#[cfg_attr(
    any(not(target_family = "wasm"), feature = "certificate"),
    soroban_sdk::contractimpl
)]
impl CertificateContract {
    fn set_persistent<K, V>(env: &Env, key: &K, value: &V)
    where
        K: IntoVal<Env, Val>,
        V: IntoVal<Env, Val>,
    {
        env.storage().persistent().set(key, value);
        persistent::extend_ttl(env, key, None);
    }

    /// Initialize the contract with an admin account
    /// Initializes the contract admin.
    ///
    /// `require_auth` stops a third party initializing on someone else's
    /// behalf. It does **not** close the deploy-to-init race on its own: an
    /// attacker can still authorize their *own* address and claim admin
    /// first. Closing that needs `__constructor`, which is a breaking change
    /// to every contract registration — see the PR discussion.
    pub fn initialize(env: Env, admin: Address) {
        admin.require_auth();
        if env.storage().persistent().has(&DataKey::Admin) {
            panic!("Admin already initialized");
        }
        Self::set_persistent(&env, &DataKey::Admin, &admin);
    }

    /// Returns the stored admin, if the contract has been initialized.
    ///
    /// Added so a deployment can verify the admin it intended is the admin
    /// that was actually stored — the check `deploy-contracts.sh` performs
    /// to detect a lost initialize race (#1022).
    pub fn get_admin(env: Env) -> Option<Address> {
        env.storage().persistent().get(&DataKey::Admin)
    }

    // --- Circuit breaker (#1365) ---
    //
    // While paused, every entry point that mutates certificate, transfer or
    // multisig-request state panics with "Contract is paused". Admin
    // governance entry points (`add_issuer`, `remove_issuer`,
    // `set_crl_contract`, `upgrade`, `pause`/`unpause`) stay available so the
    // admin can remediate — e.g. remove a compromised issuer or ship a fix —
    // while the breaker is engaged. Read-only views are unaffected.

    /// Engage the circuit breaker. Admin-only. Idempotent.
    pub fn pause(env: Env) {
        let admin = Self::require_admin(&env);
        env.storage().instance().set(&DataKey::Paused, &true);
        persistent::extend_instance_ttl(&env, None);
        ContractPausedEvent { admin }.publish(&env);
    }

    /// Release the circuit breaker. Admin-only. Idempotent.
    pub fn unpause(env: Env) {
        let admin = Self::require_admin(&env);
        env.storage().instance().set(&DataKey::Paused, &false);
        persistent::extend_instance_ttl(&env, None);
        ContractUnpausedEvent { admin }.publish(&env);
    }

    /// True while the circuit breaker is engaged.
    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Set the token and recipient used for certificate-related fees.
    /// Admin-only (#1581): authorization is checked against the contract's
    /// own stored admin via `require_admin`, never against a caller-supplied
    /// address, so only the real admin can change this.
    pub fn set_fee_config(env: Env, fee_token: Address, fee_recipient: Address) {
        Self::require_admin(&env);
        transfer_fee::set_fee_config(&env, fee_token, fee_recipient);
        persistent::extend_instance_ttl(&env, None);
    }

    /// Returns the configured fee token and recipient, if set.
    pub fn get_fee_config(env: Env) -> Option<(Address, Address)> {
        transfer_fee::get_fee_config(&env)
    }

    /// Panics when the circuit breaker is engaged. Must be the first check in
    /// every state-mutating, non-governance entry point.
    fn assert_not_paused(env: &Env) {
        if Self::is_paused(env.clone()) {
            panic!("Contract is paused");
        }
    }

    /// Load the stored admin and require its authorization.
    fn require_admin(env: &Env) -> Address {
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        admin.require_auth();
        admin
    }

    pub fn add_issuer(env: Env, issuer: Address) {
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        admin.require_auth();

        let key = DataKey::Issuer(issuer.clone());
        let is_new_issuer = !env.storage().persistent().has(&key);
        if is_new_issuer {
            let count: u32 = env
                .storage()
                .persistent()
                .get(&DataKey::IssuerCount)
                .unwrap_or(0);
            Self::set_persistent(&env, &DataKey::IssuerCount, &(count + 1));

            let mut issuers: Vec<Address> = env
                .storage()
                .persistent()
                .get(&DataKey::Issuers)
                .unwrap_or(Vec::new(&env));
            issuers.push_back(issuer.clone());
            Self::set_persistent(&env, &DataKey::Issuers, &issuers);
        }
        Self::set_persistent(&env, &key, &true);

        if is_new_issuer {
            IssuerAddedEvent {
                topic_issuer: issuer.clone(),
                issuer,
            }
            .publish(&env);
        }
    }

    /// Check if an address is an authorized issuer
    pub fn is_issuer(env: Env, address: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::Issuer(address))
            .unwrap_or(false)
    }

    /// Get the total number of authorized issuers
    pub fn get_issuer_count(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::IssuerCount)
            .unwrap_or(0)
    }

    /// Get the list of all authorized issuers
    pub fn get_issuers(env: Env) -> Vec<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::Issuers)
            .unwrap_or(Vec::new(&env))
    }

    /// Remove an authorized issuer (only admin can call)
    pub fn remove_issuer(env: Env, issuer: Address) {
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        admin.require_auth();

        let key = DataKey::Issuer(issuer.clone());

        // Only update the Vec and counter when the issuer was actually present.
        if env.storage().persistent().has(&key) {
            // Decrement the count (saturating so it never wraps below zero).
            let count: u32 = env
                .storage()
                .persistent()
                .get(&DataKey::IssuerCount)
                .unwrap_or(0);
            Self::set_persistent(&env, &DataKey::IssuerCount, &count.saturating_sub(1));

            // Rebuild the Issuers vec without the removed address.
            let issuers: Vec<Address> = env
                .storage()
                .persistent()
                .get(&DataKey::Issuers)
                .unwrap_or(Vec::new(&env));
            let mut updated = Vec::new(&env);
            for addr in issuers.iter() {
                if addr != issuer {
                    updated.push_back(addr);
                }
            }
            Self::set_persistent(&env, &DataKey::Issuers, &updated);

            env.storage().persistent().remove(&key);

            IssuerRemovedEvent {
                topic_issuer: issuer.clone(),
                issuer,
            }
            .publish(&env);
        }
    }

    /// Issue a new certificate
    #[allow(clippy::too_many_arguments)]
    pub fn issue_certificate(
        env: Env,
        id: String,
        issuer: Address,
        owner: Address,
        metadata_uri: String,
        expires_at: Option<u64>,
    ) {
        Self::assert_not_paused(&env);
        issuer.require_auth();

        // Authorization check
        if !env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::Issuer(issuer.clone()))
            .unwrap_or(false)
        {
            panic!("Address is not an authorized issuer");
        }

        // Uniqueness check
        if env
            .storage()
            .persistent()
            .has(&DataKey::Certificate(id.clone()))
        {
            panic!("Certificate with this ID already exists");
        }

        let cert = Certificate {
            id: id.clone(),
            issuer: issuer.clone(),
            owner: owner.clone(),
            status: CertificateStatus::Active,
            metadata_uri,
            issued_at: env.ledger().timestamp(),
            expires_at,
            version: CertificateVersion {
                major: 1,
                minor: 0,
                patch: 0,
                build: None,
            },
            revocation_reason: None,
            status_reason: None,
            parent_certificate_id: None,
        };

        // Store the certificate
        Self::set_persistent(&env, &DataKey::Certificate(id.clone()), &cert);

        // Track cert ID by issuer and owner
        Self::append_cert_id(&env, DataKey::IssuerCertIds(issuer.clone()), id.clone());
        Self::append_cert_id(&env, DataKey::OwnerCertIds(owner.clone()), id.clone());

        // Emit and publish issuance event
        CertificateIssuedEvent {
            topic_id: id.clone(),
            id,
            issuer,
            owner,
        }
        .publish(&env);
    }

    /// Revoke an existing certificate (only the original issuer can revoke).
    ///
    /// When a CRL contract has been configured with [`Self::set_crl_contract`],
    /// the revocation is mirrored into the CRL in the same transaction so the
    /// two ledgers can never disagree. If the CRL call fails the whole
    /// revocation reverts, instead of leaving a certificate that is revoked in
    /// the main contract but still passes CRL checks.
    pub fn revoke_certificate(env: Env, id: String, reason: String) {
        Self::assert_not_paused(&env);
        let mut cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(id.clone()))
            .expect("Certificate not found");
        cert.issuer.require_auth();

        if cert.status == CertificateStatus::Revoked {
            panic!("Certificate is already revoked");
        }

        cert.status = CertificateStatus::Revoked;
        cert.revocation_reason = Some(reason.clone());
        Self::set_persistent(&env, &DataKey::Certificate(id.clone()), &cert);

        Self::mirror_revocation_to_crl(&env, &id);

        // Emit and publish revocation event
        CertificateRevokedEvent {
            topic_id: id.clone(),
            id,
            reason,
        }
        .publish(&env);
    }

    /// Maximum number of revocations replayed into a CRL per backfill call.
    const MAX_CRL_BACKFILL_BATCH: u32 = 50;

    /// Configure the CRL contract that revocations must be mirrored into.
    /// Admin-only.
    ///
    /// Repointing an already configured CRL (#1549): the new CRL starts empty,
    /// so every revocation previously mirrored into the old one would read as
    /// "not revoked" there. When such revocations exist, a backfill is opened
    /// (see [`Self::get_crl_backfill_status`]) and the admin must replay them
    /// with [`Self::backfill_crl_revocations`] until it reports completion.
    /// Revocations made after the switch are mirrored into the new CRL as
    /// usual. Setting the CRL that is already configured is rejected.
    pub fn set_crl_contract(env: Env, crl_contract: Address) {
        let admin = Self::require_admin(&env);

        let old_crl: Option<Address> = env.storage().persistent().get(&DataKey::CrlContract);
        if old_crl.as_ref() == Some(&crl_contract) {
            panic!("CRL contract unchanged");
        }

        Self::set_persistent(&env, &DataKey::CrlContract, &crl_contract);

        let total = Self::mirrored_revocation_count(&env);
        let backfill_total = if old_crl.is_some() && total > 0 {
            Self::set_persistent(&env, &DataKey::CrlBackfillCursor, &0u32);
            total
        } else {
            env.storage()
                .persistent()
                .remove(&DataKey::CrlBackfillCursor);
            0
        };

        CrlContractUpdatedEvent {
            old_crl,
            new_crl: crl_contract,
            admin,
            backfill_total,
        }
        .publish(&env);
    }

    /// Address of the CRL contract configured for this contract, if any.
    pub fn get_crl_contract(env: Env) -> Option<Address> {
        env.storage().persistent().get(&DataKey::CrlContract)
    }

    /// Progress of the backfill opened by repointing the CRL (#1549).
    pub fn get_crl_backfill_status(env: Env) -> CrlBackfillStatus {
        let total = Self::mirrored_revocation_count(&env);
        match env
            .storage()
            .persistent()
            .get::<_, u32>(&DataKey::CrlBackfillCursor)
        {
            Some(cursor) => CrlBackfillStatus {
                pending: true,
                cursor,
                total,
            },
            None => CrlBackfillStatus {
                pending: false,
                cursor: total,
                total,
            },
        }
    }

    /// Replay up to `limit` previously mirrored revocations into the current
    /// CRL after it was repointed (#1549). Admin-only. Returns how many
    /// revocations were written to the CRL in this call; entries the CRL
    /// already lists are skipped. Call repeatedly until
    /// [`Self::get_crl_backfill_status`] reports `pending == false`.
    ///
    /// Like the other admin remediation entry points, this stays available
    /// while the circuit breaker is engaged.
    pub fn backfill_crl_revocations(env: Env, limit: u32) -> u32 {
        Self::require_admin(&env);
        if limit == 0 || limit > Self::MAX_CRL_BACKFILL_BATCH {
            panic!("Backfill limit must be between 1 and 50");
        }
        let crl: Address = env
            .storage()
            .persistent()
            .get(&DataKey::CrlContract)
            .expect("CRL contract not configured");
        let mut cursor: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::CrlBackfillCursor)
            .expect("No CRL backfill pending");

        let total = Self::mirrored_revocation_count(&env);
        let end = cursor.saturating_add(limit).min(total);
        let mut mirrored = 0u32;
        while cursor < end {
            let id: String = env
                .storage()
                .persistent()
                .get(&DataKey::MirroredRevocation(cursor))
                .expect("Mirrored revocation index corrupted");
            if Self::send_revocation_to_crl(&env, &crl, &id) {
                mirrored += 1;
            }
            cursor += 1;
        }

        let complete = cursor >= total;
        if complete {
            env.storage()
                .persistent()
                .remove(&DataKey::CrlBackfillCursor);
        } else {
            Self::set_persistent(&env, &DataKey::CrlBackfillCursor, &cursor);
        }

        CrlBackfillEvent {
            crl,
            mirrored,
            cursor,
            total,
            complete,
        }
        .publish(&env);
        mirrored
    }

    /// Replay specific revoked certificates into the current CRL (#1549).
    /// Admin-only. For revocations recorded before the mirrored-revocation
    /// index existed, which `backfill_crl_revocations` cannot see. Every ID
    /// must be revoked in this contract; IDs the CRL already lists are
    /// skipped. Returns how many revocations were written to the CRL.
    pub fn backfill_crl_certificates(env: Env, ids: Vec<String>) -> u32 {
        Self::require_admin(&env);
        if ids.is_empty() || ids.len() > Self::MAX_CRL_BACKFILL_BATCH {
            panic!("Backfill batch must contain between 1 and 50 IDs");
        }
        let crl: Address = env
            .storage()
            .persistent()
            .get(&DataKey::CrlContract)
            .expect("CRL contract not configured");

        let mut mirrored = 0u32;
        for id in ids.iter() {
            if Self::send_revocation_to_crl(&env, &crl, &id) {
                mirrored += 1;
            }
        }
        mirrored
    }

    /// Mirror a revocation into the configured CRL contract.
    ///
    /// A no-op when no CRL contract has been configured, so deployments that
    /// intentionally manage the CRL out-of-band keep working unchanged.
    ///
    /// This is the **only** code path allowed to invoke
    /// `CRLContract::revoke_certificate_mirrored` (#1363) outside the admin
    /// backfill entry points, which go through the same
    /// [`Self::send_revocation_to_crl`] checks. Rather than trusting
    /// caller-supplied issuer/reason values, it re-reads the certificate from
    /// this contract's own storage and refuses to mirror anything that is not
    /// already recorded as `Revoked` here. Every parameter sent to the CRL is
    /// derived from that stored record, so a future code path cannot use this
    /// helper to revoke a certificate in the CRL that is still live in the
    /// source of truth. Callers must persist the revoked certificate *before*
    /// calling this.
    ///
    /// Each mirrored ID is appended to the mirrored-revocation index (#1549)
    /// so it can be replayed if the CRL is repointed later.
    fn mirror_revocation_to_crl(env: &Env, id: &String) {
        let crl_contract: Address = match env.storage().persistent().get(&DataKey::CrlContract) {
            Some(address) => address,
            None => return,
        };

        Self::invoke_crl_mirror(env, &crl_contract, id);

        let count = Self::mirrored_revocation_count(env);
        Self::set_persistent(env, &DataKey::MirroredRevocation(count), id);
        Self::set_persistent(env, &DataKey::MirroredRevocationCount, &(count + 1));
    }

    /// Send `id` to `crl` unless the CRL already lists it. Returns whether a
    /// revocation was written.
    fn send_revocation_to_crl(env: &Env, crl: &Address, id: &String) -> bool {
        let already: bool = env.invoke_contract(
            crl,
            &Symbol::new(env, "is_revoked"),
            soroban_sdk::vec![env, id.clone().into_val(env)],
        );
        if already {
            return false;
        }
        Self::invoke_crl_mirror(env, crl, id);
        true
    }

    fn mirrored_revocation_count(env: &Env) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::MirroredRevocationCount)
            .unwrap_or(0)
    }

    /// Invoke `CRLContract::revoke_certificate_mirrored` for `id`, deriving
    /// every argument from this contract's stored, already-revoked record.
    fn invoke_crl_mirror(env: &Env, crl_contract: &Address, id: &String) {
        let cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(id.clone()))
            .expect("Certificate not found");
        if cert.status != CertificateStatus::Revoked {
            panic!("Refusing to mirror a revocation not recorded in the certificate contract");
        }
        let issuer = &cert.issuer;
        let reason = cert
            .revocation_reason
            .unwrap_or_else(|| String::from_str(env, ""));

        let reason_code = Self::map_revocation_reason(&reason);
        // `revoke_certificate_mirrored` authenticates this contract instead of
        // the issuer: the CRL cannot call back into `certificate_exists` while
        // we are on the stack, so the redundant existence check is skipped.
        env.invoke_contract::<()>(
            crl_contract,
            &Symbol::new(env, "revoke_certificate_mirrored"),
            soroban_sdk::vec![
                env,
                issuer.clone().into_val(env),
                id.clone().into_val(env),
                reason_code.into_val(env),
                Option::<String>::None.into_val(env),
            ],
        );
    }

    /// Map the free-form revocation reason kept on a certificate onto the CRL's
    /// fixed reason codes. Matching ignores case and separators, so
    /// "Key Compromise", "key_compromise" and "KeyCompromise" all agree;
    /// anything unrecognised falls back to `Unspecified`.
    fn map_revocation_reason(reason: &String) -> RevocationReason {
        fn is(normalised: &[u8], candidate: &[u8]) -> bool {
            normalised.len() == candidate.len() && normalised == candidate
        }

        let len = reason.len() as usize;
        let mut raw = [0u8; 64];
        if len == 0 || len > raw.len() {
            return RevocationReason::Unspecified;
        }
        reason.copy_into_slice(&mut raw[..len]);

        let mut normalised = [0u8; 64];
        let mut n = 0usize;
        let mut i = 0usize;
        while i < len {
            let byte = raw[i];
            if byte != b' ' && byte != b'_' && byte != b'-' {
                normalised[n] = byte.to_ascii_lowercase();
                n += 1;
            }
            i += 1;
        }
        let normalised = &normalised[..n];

        if is(normalised, b"keycompromise") {
            RevocationReason::KeyCompromise
        } else if is(normalised, b"cacompromise") {
            RevocationReason::CACompromise
        } else if is(normalised, b"affiliationchanged") {
            RevocationReason::AffiliationChanged
        } else if is(normalised, b"superseded") {
            RevocationReason::Superseded
        } else if is(normalised, b"cessationofoperation") {
            RevocationReason::CessationOfOperation
        } else if is(normalised, b"certificatehold") {
            RevocationReason::CertificateHold
        } else if is(normalised, b"privilegewithdrawn") {
            RevocationReason::PrivilegeWithdrawn
        } else if is(normalised, b"aacompromise") {
            RevocationReason::AACompromise
        } else {
            RevocationReason::Unspecified
        }
    }

    /// Check if a certificate exists
    pub fn certificate_exists(env: Env, id: String) -> bool {
        env.storage().persistent().has(&DataKey::Certificate(id))
    }

    /// Get certificate details
    pub fn get_certificate(env: Env, id: String) -> Option<Certificate> {
        let key = DataKey::Certificate(id);
        let certificate = env.storage().persistent().get(&key);
        if certificate.is_some() {
            persistent::bump_ttl_on_get(&env, &key);
        }
        certificate
    }

    /// Suspend a certificate (temporarily disable with reason)
    pub fn suspend_certificate(env: Env, id: String, reason: String) {
        Self::assert_not_paused(&env);
        let mut cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(id.clone()))
            .expect("Certificate not found");
        cert.issuer.require_auth();

        if cert.status != CertificateStatus::Active {
            panic!("Can only suspend active certificates");
        }

        cert.status = CertificateStatus::Suspended;
        cert.status_reason = Some(reason);
        Self::set_persistent(&env, &DataKey::Certificate(id.clone()), &cert);

        // Emit and publish suspension event
        CertificateSuspendedEvent {
            topic_id: id.clone(),
            id,
        }
        .publish(&env);
    }

    /// Reinstate a suspended certificate
    pub fn reinstate_certificate(env: Env, id: String, _reason: String) {
        Self::assert_not_paused(&env);
        let mut cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(id.clone()))
            .expect("Certificate not found");
        cert.issuer.require_auth();

        if cert.status != CertificateStatus::Suspended {
            panic!("Certificate is not suspended");
        }

        cert.status = CertificateStatus::Active;
        Self::set_persistent(&env, &DataKey::Certificate(id.clone()), &cert);

        // Emit and publish reinstatement event
        CertificateReinstatedEvent {
            topic_id: id.clone(),
            id,
        }
        .publish(&env);
    }

    /// Freeze a certificate
    pub fn freeze_certificate(env: Env, id: String, reason: String) {
        Self::assert_not_paused(&env);
        let mut cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(id.clone()))
            .expect("Certificate not found");
        cert.issuer.require_auth();

        // The stored issuer must still be an authorized issuer: an issuer who
        // has been removed via `remove_issuer()` must not be able to freeze
        // certificates they previously issued.
        if !env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::Issuer(cert.issuer.clone()))
            .unwrap_or(false)
        {
            panic!("Address is not an authorized issuer");
        }

        if cert.status == CertificateStatus::Frozen {
            panic!("Certificate is already frozen");
        }

        cert.status = CertificateStatus::Frozen;
        cert.status_reason = Some(reason.clone());
        Self::set_persistent(&env, &DataKey::Certificate(id.clone()), &cert);

        // Emit and publish freeze event
        CertificateFrozenEvent {
            topic_id: id.clone(),
            id,
            reason,
        }
        .publish(&env);
    }

    /// Unfreeze a certificate
    pub fn unfreeze_certificate(env: Env, id: String) {
        Self::assert_not_paused(&env);
        let mut cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(id.clone()))
            .expect("Certificate not found");
        cert.issuer.require_auth();

        // Mirror the freeze guard: a removed issuer must not be able to
        // unfreeze (or otherwise mutate) certificates they previously issued.
        if !env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::Issuer(cert.issuer.clone()))
            .unwrap_or(false)
        {
            panic!("Address is not an authorized issuer");
        }

        if cert.status != CertificateStatus::Frozen {
            panic!("Certificate is not frozen");
        }

        cert.status = CertificateStatus::Active;
        Self::set_persistent(&env, &DataKey::Certificate(id.clone()), &cert);

        // Emit and publish unfreeze event
        CertificateUnfrozenEvent {
            topic_id: id.clone(),
            id,
        }
        .publish(&env);
    }

    /// Verify if a certificate is valid (active and not expired)
    pub fn is_valid(env: Env, id: String) -> bool {
        let key = DataKey::Certificate(id);
        if let Some(cert) = env.storage().persistent().get::<_, Certificate>(&key) {
            persistent::bump_ttl_on_get(&env, &key);
            if cert.status != CertificateStatus::Active {
                return false;
            }
            if let Some(expires) = cert.expires_at {
                if env.ledger().timestamp() >= expires {
                    return false;
                }
            }
            true
        } else {
            false
        }
    }

    /// Update certificate metadata (requires issuer auth)
    pub fn update_certificate_metadata(env: Env, id: String, new_metadata_uri: String) {
        Self::assert_not_paused(&env);
        let mut cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(id.clone()))
            .expect("Certificate not found");
        cert.issuer.require_auth();

        if cert.status != CertificateStatus::Active && cert.status != CertificateStatus::Frozen {
            panic!("Can only update metadata for active or frozen certificates");
        }

        // Increment version
        cert.version.minor += 1;
        cert.metadata_uri = new_metadata_uri;

        Self::set_persistent(&env, &DataKey::Certificate(id), &cert);

        CertificateMetadataUpdatedEvent {
            topic_id: cert.id.clone(),
            id: cert.id,
            metadata_uri: cert.metadata_uri,
            updated_by: cert.issuer,
        }
        .publish(&env);
    }

    /// Upper bound, in bytes, on `CertificateVersion::build` (#1364). Keeps a
    /// free-form label from bloating every stored certificate.
    pub const MAX_BUILD_METADATA_LEN: u32 = 64;

    /// Reissue a certificate with new version (creates child certificate).
    ///
    /// `new_build` sets the optional pre-release/build label stored in
    /// `CertificateVersion::build` of the new certificate (e.g. `"rc.1"`); it
    /// must be at most [`Self::MAX_BUILD_METADATA_LEN`] bytes. Pass `None` for
    /// no label.
    #[allow(clippy::too_many_arguments)]
    pub fn reissue_certificate(
        env: Env,
        old_id: String,
        new_id: String,
        issuer: Address,
        new_owner: Option<Address>,
        new_metadata_uri: String,
        new_expires_at: Option<u64>,
        new_build: Option<String>,
    ) {
        Self::assert_not_paused(&env);
        issuer.require_auth();

        if let Some(build) = &new_build {
            if build.len() > Self::MAX_BUILD_METADATA_LEN {
                panic!("Build metadata exceeds maximum length");
            }
        }

        // Verify issuer is authorized
        if !env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::Issuer(issuer.clone()))
            .unwrap_or(false)
        {
            panic!("Address is not an authorized issuer");
        }

        // Get original certificate
        let mut original_cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(old_id.clone()))
            .expect("Original certificate not found");

        // Verify issuer matches
        if original_cert.issuer != issuer {
            panic!("Issuer does not match original certificate");
        }

        // Only Active certificates may be reissued. Suspended/Frozen/Revoked
        // originals must not mint a fresh Active child (#1538).
        if original_cert.status != CertificateStatus::Active {
            panic!("Only Active certificates can be reissued");
        }

        // Check new ID doesn't exist
        if env
            .storage()
            .persistent()
            .has(&DataKey::Certificate(new_id.clone()))
        {
            panic!("Certificate with new ID already exists");
        }

        // Create new certificate with incremented version
        let new_version = CertificateVersion {
            major: original_cert.version.major,
            minor: original_cert.version.minor + 1,
            patch: 0,
            build: new_build,
        };

        let new_cert = Certificate {
            id: new_id.clone(),
            issuer: issuer.clone(),
            owner: new_owner.unwrap_or_else(|| original_cert.owner.clone()),
            status: CertificateStatus::Active,
            metadata_uri: new_metadata_uri,
            issued_at: env.ledger().timestamp(),
            expires_at: new_expires_at,
            version: new_version,
            revocation_reason: None,
            status_reason: None,
            parent_certificate_id: Some(old_id.clone()),
        };

        // Store new certificate
        Self::set_persistent(&env, &DataKey::Certificate(new_id.clone()), &new_cert);
        Self::append_cert_id(&env, DataKey::IssuerCertIds(issuer.clone()), new_id.clone());
        Self::append_cert_id(
            &env,
            DataKey::OwnerCertIds(new_cert.owner.clone()),
            new_id.clone(),
        );

        let revocation_reason = String::from_str(&env, "superseded");
        original_cert.status = CertificateStatus::Revoked;
        original_cert.revocation_reason = Some(revocation_reason.clone());
        Self::set_persistent(&env, &DataKey::Certificate(old_id.clone()), &original_cert);
        Self::mirror_revocation_to_crl(&env, &old_id);

        // Emit a distinct reissued event so indexers can tell a reissue apart
        // from a fresh issuance and observe the parent (old) certificate link.
        CertificateReissuedEvent {
            topic_id: new_id.clone(),
            id: new_id.clone(),
            old_id: old_id.clone(),
            issuer,
            owner: new_cert.owner.clone(),
        }
        .publish(&env);

        CertificateRevokedEvent {
            topic_id: old_id.clone(),
            id: old_id,
            reason: revocation_reason,
        }
        .publish(&env);
    }

    // --- Certificate Transfer Functions ---

    /// Initiate a certificate ownership transfer
    #[allow(clippy::too_many_arguments)]
    pub fn initiate_transfer(
        env: Env,
        transfer_id: String,
        certificate_id: String,
        from_owner: Address,
        to_owner: Address,
        require_revocation: bool,
        transfer_fee: u64,
        memo: Option<String>,
    ) {
        Self::assert_not_paused(&env);
        from_owner.require_auth();

        // Get certificate
        let cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(certificate_id.clone()))
            .expect("Certificate not found");

        // Verify caller is the current owner
        if cert.owner != from_owner {
            panic!("Only certificate owner can initiate transfer");
        }

        // Verify certificate is active
        if cert.status != CertificateStatus::Active {
            panic!("Can only transfer active certificates");
        }

        // Check if transfer already exists
        if env
            .storage()
            .persistent()
            .has(&DataKey::Transfer(transfer_id.clone()))
        {
            panic!("Transfer with this ID already exists");
        }

        // Only one open transfer per certificate.
        //
        // Allowing several meant a certificate could be moved twice: A opens
        // transfers to B and to C, B's completes, then C's — still holding a
        // stale `from_owner` of A — completes as well and takes the
        // certificate from B without B's consent.
        if Self::has_open_transfer(&env, certificate_id.clone()) {
            panic!("Certificate already has an open transfer");
        }

        // Create transfer record
        let transfer = CertificateTransfer {
            id: transfer_id.clone(),
            certificate_id: certificate_id.clone(),
            from_owner: from_owner.clone(),
            to_owner: to_owner.clone(),
            status: TransferStatus::Pending,
            initiated_at: env.ledger().timestamp(),
            accepted_at: None,
            completed_at: None,
            require_revocation,
            transfer_fee,
            memo,
        };

        // Store transfer
        Self::set_persistent(&env, &DataKey::Transfer(transfer_id.clone()), &transfer);

        // Add to certificate's transfer history
        let mut transfers = Self::get_transfer_history(&env, certificate_id.clone());
        transfers.push_back(transfer_id.clone());
        Self::set_persistent(
            &env,
            &DataKey::CertificateTransfers(certificate_id),
            &transfers,
        );

        // Add to pending transfers for new owner
        let mut pending = Self::get_pending_transfers(&env, to_owner.clone());
        pending.push_back(transfer_id.clone());
        Self::set_persistent(&env, &DataKey::PendingTransfers(to_owner), &pending);

        // Increment transfer count
        let count = Self::get_transfer_count(&env);
        Self::set_persistent(&env, &DataKey::TransferCount, &(count + 1));
    }

    /// Accept a pending certificate transfer
    pub fn accept_transfer(env: Env, transfer_id: String, to_owner: Address) {
        Self::assert_not_paused(&env);
        to_owner.require_auth();

        let mut transfer: CertificateTransfer = env
            .storage()
            .persistent()
            .get(&DataKey::Transfer(transfer_id.clone()))
            .expect("Transfer not found");

        // Verify caller is the intended recipient
        if transfer.to_owner != to_owner {
            panic!("Only intended recipient can accept transfer");
        }

        // Verify transfer is pending
        if transfer.status != TransferStatus::Pending {
            panic!("Transfer is not pending");
        }

        transfer.status = TransferStatus::Accepted;
        transfer.accepted_at = Some(env.ledger().timestamp());

        Self::set_persistent(&env, &DataKey::Transfer(transfer_id.clone()), &transfer);

        // Emit the transfer acceptance event
        TransferAcceptedEvent {
            topic_transfer_id: transfer_id.clone(),
            transfer_id: transfer_id.clone(),
            to_owner: to_owner.clone(),
        }
        .publish(&env);

        // Remove from pending transfers
        let pending = Self::get_pending_transfers(&env, to_owner.clone());
        let mut updated_pending = Vec::<String>::new(&env);
        for tid in pending.iter() {
            if tid != transfer_id {
                updated_pending.push_back(tid);
            }
        }
        Self::set_persistent(&env, &DataKey::PendingTransfers(to_owner), &updated_pending);
    }

    /// Complete a certificate transfer (requires original owner auth)
    pub fn complete_transfer(env: Env, transfer_id: String, from_owner: Address) {
        Self::assert_not_paused(&env);
        from_owner.require_auth();

        let mut transfer: CertificateTransfer = env
            .storage()
            .persistent()
            .get(&DataKey::Transfer(transfer_id.clone()))
            .expect("Transfer not found");

        // Verify caller is the original owner
        if transfer.from_owner != from_owner {
            panic!("Only original owner can complete transfer");
        }

        // Verify transfer is accepted
        if transfer.status != TransferStatus::Accepted {
            panic!("Transfer must be accepted before completion");
        }

        let mut cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(transfer.certificate_id.clone()))
            .expect("Certificate not found");

        // Re-check live certificate state, not just the transfer record.
        //
        // `transfer.from_owner` is a snapshot taken when the transfer was
        // opened; it says nothing about who owns the certificate *now*.
        // Without this the holder of a stale accepted transfer could move a
        // certificate that had since changed hands.
        if cert.owner != transfer.from_owner {
            panic!("Certificate owner has changed since this transfer was initiated");
        }

        // A revoked, expired, suspended or frozen certificate must not move.
        if cert.status != CertificateStatus::Active {
            panic!("Can only transfer active certificates");
        }

        let previous_owner = cert.owner.clone();
        let new_owner = transfer.to_owner.clone();

        // Remove certificate from old owner's index
        Self::remove_cert_id(
            &env,
            DataKey::OwnerCertIds(previous_owner),
            transfer.certificate_id.clone(),
        );

        // Add certificate to new owner's index
        Self::append_cert_id(
            &env,
            DataKey::OwnerCertIds(new_owner.clone()),
            transfer.certificate_id.clone(),
        );

        // Update certificate ownership
        cert.owner = new_owner;

        // Revoke if required
        if transfer.require_revocation {
            cert.status = CertificateStatus::Revoked;
            let reason = String::from_str(&env, "Transferred to new owner");
            cert.revocation_reason = Some(reason.clone());

            // Emit and publish revocation event for indexers
            CertificateRevokedEvent {
                topic_id: transfer.certificate_id.clone(),
                id: transfer.certificate_id.clone(),
                reason,
            }
            .publish(&env);
        }

        Self::set_persistent(
            &env,
            &DataKey::Certificate(transfer.certificate_id.clone()),
            &cert,
        );

        // Update transfer status
        transfer.status = TransferStatus::Completed;
        transfer.completed_at = Some(env.ledger().timestamp());

        Self::set_persistent(&env, &DataKey::Transfer(transfer_id.clone()), &transfer);

        // Close any sibling transfers so none can be completed afterwards.
        Self::cancel_other_open_transfers(
            &env,
            transfer.certificate_id.clone(),
            transfer_id.clone(),
        );

        // Emit a completion event for off-chain systems
        TransferCompletedEvent {
            topic_transfer_id: transfer_id.clone(),
            transfer_id,
            certificate_id: cert.id,
            from_owner: transfer.from_owner,
            to_owner: cert.owner,
        }
        .publish(&env);
    }

    /// Reject a pending certificate transfer
    pub fn reject_transfer(env: Env, transfer_id: String, to_owner: Address) {
        Self::assert_not_paused(&env);
        to_owner.require_auth();

        let mut transfer: CertificateTransfer = env
            .storage()
            .persistent()
            .get(&DataKey::Transfer(transfer_id.clone()))
            .expect("Transfer not found");

        if transfer.to_owner != to_owner {
            panic!("Only intended recipient can reject transfer");
        }

        if transfer.status != TransferStatus::Pending {
            panic!("Transfer is not pending");
        }

        transfer.status = TransferStatus::Rejected;

        Self::set_persistent(&env, &DataKey::Transfer(transfer_id.clone()), &transfer);

        // Remove from pending transfers
        let pending = Self::get_pending_transfers(&env, to_owner.clone());
        let mut updated_pending = Vec::<String>::new(&env);
        for tid in pending.iter() {
            if tid != transfer_id {
                updated_pending.push_back(tid);
            }
        }
        Self::set_persistent(&env, &DataKey::PendingTransfers(to_owner), &updated_pending);
    }

    /// Cancel a pending certificate transfer
    pub fn cancel_transfer(env: Env, transfer_id: String, from_owner: Address) {
        Self::assert_not_paused(&env);
        from_owner.require_auth();

        let mut transfer: CertificateTransfer = env
            .storage()
            .persistent()
            .get(&DataKey::Transfer(transfer_id.clone()))
            .expect("Transfer not found");

        if transfer.from_owner != from_owner {
            panic!("Only initiator can cancel transfer");
        }

        if transfer.status != TransferStatus::Pending {
            panic!("Transfer is not pending");
        }

        transfer.status = TransferStatus::Cancelled;

        Self::set_persistent(&env, &DataKey::Transfer(transfer_id.clone()), &transfer);

        // Remove from pending transfers
        let pending = Self::get_pending_transfers(&env, transfer.to_owner.clone());
        let mut updated_pending = Vec::<String>::new(&env);
        for tid in pending.iter() {
            if tid != transfer_id {
                updated_pending.push_back(tid);
            }
        }
        Self::set_persistent(
            &env,
            &DataKey::PendingTransfers(transfer.to_owner),
            &updated_pending,
        );
    }

    /// Get transfer history for a certificate
    /// True when the certificate already has a Pending or Accepted transfer.
    ///
    /// Completed, Rejected and Cancelled transfers are closed and do not
    /// block a new one.
    fn has_open_transfer(env: &Env, certificate_id: String) -> bool {
        let history = Self::get_transfer_history(env, certificate_id);
        for transfer_id in history.iter() {
            if let Some(existing) = env
                .storage()
                .persistent()
                .get::<DataKey, CertificateTransfer>(&DataKey::Transfer(transfer_id.clone()))
            {
                if existing.status == TransferStatus::Pending
                    || existing.status == TransferStatus::Accepted
                {
                    return true;
                }
            }
        }
        false
    }

    /// Cancels every other open transfer for a certificate.
    ///
    /// Belt and braces alongside the `initiate_transfer` guard: records
    /// created before that guard existed can still be sitting in storage, and
    /// leaving them Accepted would keep the double-move path open.
    fn cancel_other_open_transfers(env: &Env, certificate_id: String, keep: String) {
        let history = Self::get_transfer_history(env, certificate_id);
        for transfer_id in history.iter() {
            if transfer_id == keep {
                continue;
            }
            if let Some(mut other) = env
                .storage()
                .persistent()
                .get::<DataKey, CertificateTransfer>(&DataKey::Transfer(transfer_id.clone()))
            {
                if other.status == TransferStatus::Pending
                    || other.status == TransferStatus::Accepted
                {
                    other.status = TransferStatus::Cancelled;
                    Self::set_persistent(env, &DataKey::Transfer(transfer_id.clone()), &other);
                }
            }
        }
    }

    fn get_transfer_history(env: &Env, certificate_id: String) -> Vec<String> {
        env.storage()
            .persistent()
            .get(&DataKey::CertificateTransfers(certificate_id))
            .unwrap_or(Vec::<String>::new(env))
    }

    /// Get pending transfers for an address
    fn get_pending_transfers(env: &Env, address: Address) -> Vec<String> {
        env.storage()
            .persistent()
            .get(&DataKey::PendingTransfers(address))
            .unwrap_or(Vec::<String>::new(env))
    }

    /// Get total transfer count
    fn get_transfer_count(env: &Env) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::TransferCount)
            .unwrap_or(0)
    }

    /// Get transfer details (only the participants or the admin may view it).
    pub fn get_transfer(env: Env, transfer_id: String, caller: Address) -> CertificateTransfer {
        caller.require_auth();
        let transfer: CertificateTransfer = env
            .storage()
            .persistent()
            .get(&DataKey::Transfer(transfer_id))
            .expect("Transfer not found");
        // Either participant (from/to owner) or the admin may view a transfer.
        // A single combined check is required: calling `assert_admin_or` twice in
        // sequence only passes for the admin, since each call panics unless the
        // caller is that exact address, which rejects legitimate participants.
        Self::assert_admin_or_either(&env, &caller, &transfer.from_owner, &transfer.to_owner);
        transfer
    }

    /// Get transfer history for a certificate (owner/admin only).
    ///
    /// Returns the transfer IDs in the order they were initiated. Resolve each
    /// ID with [`Self::get_transfer`] for its parties, timestamps, fee and memo
    /// (`CertificateTransfer`); there is no separate history-entry type (#1548).
    pub fn get_transfer_history_public(
        env: Env,
        certificate_id: String,
        caller: Address,
    ) -> Vec<String> {
        caller.require_auth();
        let cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(certificate_id.clone()))
            .expect("Certificate not found");
        Self::assert_admin_or(&env, &caller, &cert.owner);
        Self::get_transfer_history(&env, certificate_id)
    }

    /// Get pending transfers for an address (the address itself or admin only).
    pub fn get_pending_transfers_public(
        env: Env,
        address: Address,
        caller: Address,
    ) -> Vec<String> {
        caller.require_auth();
        Self::assert_admin_or(&env, &caller, &address);
        Self::get_pending_transfers(&env, address)
    }

    /// Authorization check: allow `caller` only when it is `allowed` or the
    /// contract admin. Mirrors the `get_pending_request` access pattern.
    fn assert_admin_or(env: &Env, caller: &Address, allowed: &Address) {
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        if caller != allowed && caller != &admin {
            panic!("Not authorized to view this data");
        }
    }

    /// Authorization check for data with two authorized parties: allow `caller`
    /// only when it is `a`, `b`, or the contract admin. Used by `get_transfer`
    /// so either the sending or receiving owner (as well as the admin) can view
    /// the transfer, in a single combined check.
    fn assert_admin_or_either(env: &Env, caller: &Address, a: &Address, b: &Address) {
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        if caller != a && caller != b && caller != &admin {
            panic!("Not authorized to view this data");
        }
    }

    /// Get total transfer count (public wrapper)
    pub fn get_transfer_count_public(env: Env) -> u32 {
        Self::get_transfer_count(&env)
    }

    // --- Multisig Functions ---

    #[allow(clippy::too_many_arguments)] // Soroban contract entry points cannot use struct params
    pub fn init_multisig_config(
        env: Env,
        issuer: Address,
        threshold: u32,
        signers: Vec<Address>,
        max_signers: u32,
        admin: Address,
    ) {
        Self::assert_not_paused(&env);
        admin.require_auth();
        multisig_common::validate_signer_vector(&signers, threshold, max_signers);
        if env
            .storage()
            .persistent()
            .has(&DataKey::MultisigConfig(issuer.clone()))
        {
            panic!("Multisig config already exists for this issuer");
        }
        Self::set_persistent(
            &env,
            &DataKey::MultisigConfig(issuer.clone()),
            &MultisigConfig {
                threshold,
                signers,
                max_signers,
            },
        );
        Self::set_persistent(&env, &DataKey::IssuerAdmin(issuer), &admin);
    }

    pub fn update_multisig_config(
        env: Env,
        issuer: Address,
        new_threshold: Option<u32>,
        new_signers: Option<Vec<Address>>,
        new_max_signers: Option<u32>,
    ) {
        Self::assert_not_paused(&env);
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::IssuerAdmin(issuer.clone()))
            .expect("Issuer admin not found");
        admin.require_auth();

        let mut config: MultisigConfig = env
            .storage()
            .persistent()
            .get(&DataKey::MultisigConfig(issuer.clone()))
            .expect("Multisig config not found");

        if let Some(signers) = new_signers {
            config.signers = signers;
        }
        if let Some(threshold) = new_threshold {
            config.threshold = threshold;
        }
        if let Some(max_signers) = new_max_signers {
            config.max_signers = max_signers;
        }
        multisig_common::validate_signer_vector(
            &config.signers,
            config.threshold,
            config.max_signers,
        );

        Self::set_persistent(&env, &DataKey::MultisigConfig(issuer.clone()), &config);
        // Drop approvals from addresses no longer in the signer set so a
        // reduced threshold cannot be satisfied by stale votes (#1536).
        Self::scrub_pending_request_approvals(&env, &issuer, &config.signers);
    }

    pub fn update_issuer_admin(env: Env, issuer: Address, new_admin: Address) {
        Self::assert_not_paused(&env);
        let current_admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::IssuerAdmin(issuer.clone()))
            .expect("Issuer admin not found");
        current_admin.require_auth();
        new_admin.require_auth();

        Self::set_persistent(&env, &DataKey::IssuerAdmin(issuer), &new_admin);
    }

    pub fn propose_certificate(
        env: Env,
        request_id: String,
        issuer: Address,
        recipient: Address,
        metadata: String,
        expiration_days: u32,
    ) -> PendingRequest {
        // This guard must stay inside the function body and run before any
        // other work: the fix for #569 was once committed at `impl`-block
        // level, outside this function, which stopped the crate compiling
        // (#612) and silently left proposals unauthenticated.
        Self::assert_not_paused(&env);
        issuer.require_auth();
        let config: MultisigConfig = env
            .storage()
            .persistent()
            .get(&DataKey::MultisigConfig(issuer.clone()))
            .expect("Issuer does not have multisig configuration");
        if env
            .storage()
            .persistent()
            .has(&DataKey::PendingRequest(request_id.clone()))
        {
            panic!("Request already exists");
        }

        let request = PendingRequest {
            id: request_id.clone(),
            issuer: issuer.clone(),
            recipient: recipient.clone(),
            metadata: metadata.clone(),
            proposer: issuer.clone(),
            approvals: Vec::new(&env),
            rejections: Vec::new(&env),
            rejection_reason: None,
            created_at: env.ledger().timestamp(),
            expires_at: env.ledger().timestamp() + (expiration_days as u64 * 24 * 60 * 60),
            status: RequestStatus::Pending,
        };

        Self::set_persistent(&env, &DataKey::PendingRequest(request_id.clone()), &request);

        Self::append_request_id(&env, DataKey::IssuerRequestIds(issuer), request_id.clone());

        for signer in config.signers.iter() {
            Self::append_request_id(&env, DataKey::SignerRequestIds(signer), request_id.clone());
        }

        request
    }

    pub fn approve_request(env: Env, request_id: String, approver: Address) -> SignatureResult {
        Self::assert_not_paused(&env);
        approver.require_auth();
        let mut request: PendingRequest = env
            .storage()
            .persistent()
            .get(&DataKey::PendingRequest(request_id.clone()))
            .expect("Request not found");

        if env.ledger().timestamp() > request.expires_at {
            request.status = RequestStatus::Expired;
            Self::set_persistent(&env, &DataKey::PendingRequest(request_id), &request);
            return SignatureResult {
                success: false,
                message: String::from_str(&env, "Expired"),
                final_status: OptionalRequestStatus::Some(RequestStatus::Expired),
            };
        }

        if request.status != RequestStatus::Pending {
            return SignatureResult {
                success: false,
                message: String::from_str(&env, "Not pending"),
                final_status: OptionalRequestStatus::Some(request.status),
            };
        }

        let config: MultisigConfig = env
            .storage()
            .persistent()
            .get(&DataKey::MultisigConfig(request.issuer.clone()))
            .expect("Config not found");
        if !config.signers.contains(&approver) {
            return SignatureResult {
                success: false,
                message: String::from_str(&env, "Approver is not an authorized signer"),
                final_status: OptionalRequestStatus::Some(request.status),
            };
        }

        if request.approvals.contains(&approver) {
            return SignatureResult {
                success: false,
                message: String::from_str(&env, "Request already approved by this signer"),
                final_status: OptionalRequestStatus::Some(request.status),
            };
        }

        request.approvals.push_back(approver);

        // Only approvals from the current signer set count (#1536).
        let mut valid = 0u32;
        for a in request.approvals.iter() {
            if config.signers.contains(&a) {
                valid += 1;
            }
        }
        if valid >= config.threshold {
            request.status = RequestStatus::Approved;
        }

        Self::set_persistent(&env, &DataKey::PendingRequest(request_id), &request);
        SignatureResult {
            success: true,
            message: String::from_str(&env, "Approved"),
            final_status: OptionalRequestStatus::Some(request.status),
        }
    }

    pub fn reject_request(
        env: Env,
        request_id: String,
        rejector: Address,
        reason: Option<String>,
    ) -> SignatureResult {
        Self::assert_not_paused(&env);
        rejector.require_auth();
        let mut request: PendingRequest = env
            .storage()
            .persistent()
            .get(&DataKey::PendingRequest(request_id.clone()))
            .expect("Request not found");

        if request.status != RequestStatus::Pending {
            return SignatureResult {
                success: false,
                message: String::from_str(&env, "Not pending"),
                final_status: OptionalRequestStatus::Some(request.status),
            };
        }

        let config: MultisigConfig = env
            .storage()
            .persistent()
            .get(&DataKey::MultisigConfig(request.issuer.clone()))
            .expect("Config not found");

        // Verify the rejector is an authorized signer
        if !config.signers.contains(&rejector) {
            return SignatureResult {
                success: false,
                message: String::from_str(&env, "Rejector is not an authorized signer"),
                final_status: OptionalRequestStatus::Some(request.status),
            };
        }

        if !request.rejections.contains(&rejector) {
            request.rejections.push_back(rejector);
            if reason.is_some() {
                request.rejection_reason = reason;
            }
        }

        let remaining_eligible_approvers = config
            .signers
            .len()
            .saturating_sub(request.rejections.len());
        if remaining_eligible_approvers < config.threshold {
            request.status = RequestStatus::Rejected;
        }

        Self::set_persistent(&env, &DataKey::PendingRequest(request_id), &request);
        SignatureResult {
            success: true,
            message: String::from_str(&env, "Rejected"),
            final_status: OptionalRequestStatus::Some(request.status),
        }
    }

    pub fn issue_approved_certificate(env: Env, request_id: String) -> bool {
        Self::assert_not_paused(&env);
        let mut request: PendingRequest = env
            .storage()
            .persistent()
            .get(&DataKey::PendingRequest(request_id.clone()))
            .expect("Request not found");
        if request.status != RequestStatus::Approved {
            return false;
        }
        request.issuer.require_auth();

        // Issue the actual certificate
        Self::issue_certificate(
            env.clone(),
            request.id.clone(),
            request.issuer.clone(),
            request.recipient.clone(),
            request.metadata.clone(),
            Some(request.expires_at),
        );

        request.status = RequestStatus::Issued;
        Self::set_persistent(&env, &DataKey::PendingRequest(request_id), &request);
        true
    }

    /// Read `issuer`'s multisig configuration on behalf of `caller` (#1553).
    ///
    /// `issuer` selects which configuration to load and `caller` is the party
    /// reading it, mirroring [`Self::get_pending_request`]. `caller` must
    /// authorize the call and must be either that issuer or the contract
    /// admin, so the admin can inspect any issuer's configuration.
    pub fn get_multisig_config(env: Env, issuer: Address, caller: Address) -> MultisigConfig {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        if caller != issuer && caller != admin {
            panic!("Not authorized to view this multisig config");
        }
        env.storage()
            .persistent()
            .get(&DataKey::MultisigConfig(issuer))
            .expect("Multisig.config not found")
    }

    pub fn get_pending_request(env: Env, request_id: String, caller: Address) -> PendingRequest {
        caller.require_auth();
        let request: PendingRequest = env
            .storage()
            .persistent()
            .get(&DataKey::PendingRequest(request_id))
            .expect("Request not found");
        // Only the issuer, proposer, or an authorized signer may read the request
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        let is_authorized = caller == request.issuer
            || caller == request.proposer
            || caller == admin
            || env
                .storage()
                .persistent()
                .get::<_, MultisigConfig>(&DataKey::MultisigConfig(request.issuer.clone()))
                .is_some_and(|c| c.signers.contains(&caller));
        if !is_authorized {
            panic!("Not authorized to view this request");
        }
        request
    }

    pub fn is_expired(env: Env, request_id: String) -> bool {
        let request: PendingRequest = env
            .storage()
            .persistent()
            .get(&DataKey::PendingRequest(request_id))
            .expect("Request not found");
        env.ledger().timestamp() > request.expires_at
    }

    pub fn get_pending_requests_for_issuer(
        env: Env,
        issuer: Address,
        pagination: Pagination,
    ) -> PaginatedResult {
        Self::paginate_requests(
            &env,
            Self::get_request_ids(&env, DataKey::IssuerRequestIds(issuer)),
            pagination,
        )
    }

    pub fn get_pending_requests_for_signer(
        env: Env,
        signer: Address,
        pagination: Pagination,
    ) -> PaginatedResult {
        Self::paginate_requests(
            &env,
            Self::get_request_ids(&env, DataKey::SignerRequestIds(signer)),
            pagination,
        )
    }

    pub fn cancel_request(env: Env, request_id: String, requester: Address) -> bool {
        Self::assert_not_paused(&env);
        requester.require_auth();
        let mut request: PendingRequest = env
            .storage()
            .persistent()
            .get(&DataKey::PendingRequest(request_id.clone()))
            .expect("Request not found");
        if request.proposer != requester {
            panic!("Only proposer can cancel");
        }
        if request.status != RequestStatus::Pending {
            panic!("Only pending requests can be cancelled");
        }
        request.status = RequestStatus::Cancelled;
        Self::set_persistent(&env, &DataKey::PendingRequest(request_id), &request);
        true
    }

    /// Upgrade the contract WASM. Only callable by the stored admin (i.e. AdminMultisigContract).
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        admin.require_auth();

        // Bump version counter and record the new wasm hash
        let mut ver: ContractVersion = env
            .storage()
            .persistent()
            .get(&DataKey::ContractVersion)
            .unwrap_or(ContractVersion {
                version: 0,
                last_wasm_hash: new_wasm_hash.clone(),
            });
        ver.version += 1;
        ver.last_wasm_hash = new_wasm_hash.clone();
        Self::set_persistent(&env, &DataKey::ContractVersion, &ver);

        #[allow(deprecated)]
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    /// Get the current contract version info
    pub fn get_version(env: Env) -> ContractVersion {
        env.storage()
            .persistent()
            .get(&DataKey::ContractVersion)
            .unwrap_or(ContractVersion {
                version: 0,
                last_wasm_hash: BytesN::from_array(&env, &[0u8; 32]),
            })
    }

    /// Fixed part of `VerificationReport::total_cost`. Unitless score — see
    /// [`VerificationReport::total_cost`]; **not** a fee (#1366).
    pub const BATCH_VERIFY_BASE_SCORE: u64 = 100;
    /// Per-ID part of `VerificationReport::total_cost`. Unitless score — see
    /// [`VerificationReport::total_cost`]; **not** a fee (#1366).
    pub const BATCH_VERIFY_SCORE_PER_ID: u64 = 50;

    /// Batch verify multiple certificates.
    ///
    /// The returned `total_cost` is an abstract, unitless work score intended
    /// only for client-side rate limiting / quota accounting. It is unrelated
    /// to Soroban resource usage or the network fee the transaction pays and
    /// must not be presented to users as a cost estimate (#1366).
    pub fn batch_verify_certificates(env: Env, ids: Vec<String>) -> VerificationReport {
        const MAX_BATCH_SIZE: u32 = 100;
        if ids.len() > MAX_BATCH_SIZE {
            panic!("Exceeded max batch size");
        }

        let mut results = Vec::<VerificationResult>::new(&env);
        let mut successful: u32 = 0;
        let mut failed: u32 = 0;

        for id in ids.iter() {
            let key = DataKey::Certificate(id.clone());
            if let Some(cert) = env.storage().persistent().get::<_, Certificate>(&key) {
                persistent::bump_ttl_on_get(&env, &key);
                let is_expired_by_time = cert
                    .expires_at
                    .is_some_and(|exp| env.ledger().timestamp() >= exp);

                let is_revoked = cert.status != CertificateStatus::Active || is_expired_by_time;

                if !is_revoked {
                    successful += 1;
                } else {
                    failed += 1;
                }

                results.push_back(VerificationResult {
                    id: id.clone(),
                    exists: true,
                    revoked: is_revoked,
                });
            } else {
                failed += 1;
                results.push_back(VerificationResult {
                    id: id.clone(),
                    exists: false,
                    revoked: false,
                });
            }
        }

        // Abstract work score, not a fee — see `VerificationReport::total_cost`.
        let total_cost =
            Self::BATCH_VERIFY_BASE_SCORE + (Self::BATCH_VERIFY_SCORE_PER_ID * ids.len() as u64);

        VerificationReport {
            total: ids.len(),
            successful,
            failed,
            total_cost,
            results,
        }
    }

    /// Set certificate expiry (only admin can call)
    pub fn set_certificate_expiry(env: Env, id: String, expiry_time: u64, admin: Address) {
        Self::assert_not_paused(&env);
        let stored_admin: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Admin)
            .expect("Contract not initialized");
        admin.require_auth();

        if admin != stored_admin {
            panic!("Only admin can set certificate expiry");
        }

        let mut cert: Certificate = env
            .storage()
            .persistent()
            .get(&DataKey::Certificate(id.clone()))
            .expect("Certificate not found");

        if cert.status != CertificateStatus::Active {
            panic!("Can only set expiry for active certificates");
        }

        if expiry_time <= env.ledger().timestamp() {
            panic!("Expiry time must be in the future");
        }

        cert.expires_at = Some(expiry_time);
        Self::set_persistent(&env, &DataKey::Certificate(id), &cert);
    }

    /// Get certificate expiry time
    pub fn get_certificate_expiry(env: Env, id: String) -> Option<u64> {
        if let Some(cert) = env
            .storage()
            .persistent()
            .get::<_, Certificate>(&DataKey::Certificate(id))
        {
            cert.expires_at
        } else {
            None
        }
    }

    /// Get all certificates issued by a given issuer (paginated)
    pub fn get_certificates_by_issuer(
        env: Env,
        issuer: Address,
        pagination: Pagination,
    ) -> CertPaginatedResult {
        let ids: Vec<String> = env
            .storage()
            .persistent()
            .get(&DataKey::IssuerCertIds(issuer))
            .unwrap_or(Vec::<String>::new(&env));
        Self::paginate_certificates(&env, ids, pagination)
    }

    /// Get all certificates owned by a given address (paginated)
    pub fn get_certificates_by_owner(
        env: Env,
        owner: Address,
        pagination: Pagination,
    ) -> CertPaginatedResult {
        let ids: Vec<String> = env
            .storage()
            .persistent()
            .get(&DataKey::OwnerCertIds(owner))
            .unwrap_or(Vec::<String>::new(&env));
        Self::paginate_certificates(&env, ids, pagination)
    }

    /// Page numbers are 1-indexed: the first page is `1` (a `page` of `0` is
    /// normalized to the first page). Returns the zero-based start index for a
    /// page. Shared by every paginated view in the contract so certificate and
    /// request listings stay consistent with each other.
    fn page_start_index(page: u32, limit: u32) -> u32 {
        page.saturating_sub(1).saturating_mul(limit)
    }

    /// Hard ceiling on `Pagination::limit` for certificate listings. Without
    /// this, a caller could pass e.g. `u32::MAX` and force a single
    /// invocation to walk the entire certificate list, exhausting the
    /// transaction's compute budget.
    const MAX_PAGE_SIZE: u32 = 100;

    fn paginate_certificates(
        env: &Env,
        cert_ids: Vec<String>,
        pagination: Pagination,
    ) -> CertPaginatedResult {
        if pagination.limit > Self::MAX_PAGE_SIZE {
            panic!("Pagination limit exceeds maximum allowed");
        }

        let total = cert_ids.len();
        let mut page_data = Vec::<Certificate>::new(env);

        if pagination.limit == 0 {
            return CertPaginatedResult {
                data: page_data,
                total,
                page: pagination.page,
                limit: pagination.limit,
                has_next: false,
            };
        }

        let start = Self::page_start_index(pagination.page, pagination.limit);
        let end = total.min(start.saturating_add(pagination.limit));
        let mut index = start;
        while index < end {
            if let Some(id) = cert_ids.get(index) {
                if let Some(cert) = env
                    .storage()
                    .persistent()
                    .get::<_, Certificate>(&DataKey::Certificate(id))
                {
                    page_data.push_back(cert);
                }
            }
            index += 1;
        }

        CertPaginatedResult {
            data: page_data,
            total,
            page: pagination.page,
            limit: pagination.limit,
            has_next: end < total,
        }
    }


    /// Remove approvals on pending requests for `issuer` that are not in
    /// `current_signers`. Does not auto-approve; threshold is re-checked on
    /// the next `approve_request`.
    fn scrub_pending_request_approvals(
        env: &Env,
        issuer: &Address,
        current_signers: &soroban_sdk::Vec<Address>,
    ) {
        let request_ids = Self::get_request_ids(env, DataKey::IssuerRequestIds(issuer.clone()));
        for request_id in request_ids.iter() {
            let key = DataKey::PendingRequest(request_id.clone());
            let Some(mut request) = env
                .storage()
                .persistent()
                .get::<_, PendingRequest>(&key)
            else {
                continue;
            };
            if request.status != RequestStatus::Pending {
                continue;
            }
            let mut kept = soroban_sdk::Vec::<Address>::new(env);
            for approver in request.approvals.iter() {
                if current_signers.contains(&approver) {
                    kept.push_back(approver);
                }
            }
            if kept.len() != request.approvals.len() {
                request.approvals = kept;
                Self::set_persistent(env, &key, &request);
            }
        }
    }

    fn append_cert_id(env: &Env, key: DataKey, cert_id: String) {
        let mut ids: Vec<String> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(Vec::<String>::new(env));
        if !ids.contains(&cert_id) {
            ids.push_back(cert_id);
            Self::set_persistent(env, &key, &ids);
        }
    }

    fn remove_cert_id(env: &Env, key: DataKey, cert_id: String) {
        let ids: Vec<String> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(Vec::<String>::new(env));

        let mut updated = Vec::<String>::new(env);

        for id in ids.iter() {
            if id != cert_id {
                updated.push_back(id);
            }
        }

        Self::set_persistent(env, &key, &updated);
    }

    fn append_request_id(env: &Env, key: DataKey, request_id: String) {
        let mut request_ids = Self::get_request_ids(env, key.clone());

        if !request_ids.contains(&request_id) {
            request_ids.push_back(request_id);
            Self::set_persistent(env, &key, &request_ids);
        }
    }

    fn get_request_ids(env: &Env, key: DataKey) -> Vec<String> {
        env.storage()
            .persistent()
            .get(&key)
            .unwrap_or(Vec::<String>::new(env))
    }

    fn paginate_requests(
        env: &Env,
        request_ids: Vec<String>,
        pagination: Pagination,
    ) -> PaginatedResult {
        if pagination.limit > Self::MAX_PAGE_SIZE {
            panic!("Pagination limit exceeds maximum allowed");
        }

        let mut all_requests = Vec::<PendingRequest>::new(env);

        for request_id in request_ids.iter() {
            if let Some(request) = env
                .storage()
                .persistent()
                .get::<_, PendingRequest>(&DataKey::PendingRequest(request_id))
            {
                all_requests.push_back(request);
            }
        }

        let total = all_requests.len();
        let mut page_data = Vec::<PendingRequest>::new(env);

        if pagination.limit == 0 {
            return PaginatedResult {
                data: page_data,
                total,
                page: pagination.page,
                limit: pagination.limit,
                has_next: false,
            };
        }

        // Page is 1-indexed. Calculate start index (0-indexed)
        let start = Self::page_start_index(pagination.page, pagination.limit);
        let end = total.min(start.saturating_add(pagination.limit));

        let mut index = start;
        while index < end {
            if let Some(request) = all_requests.get(index) {
                page_data.push_back(request);
            }
            index += 1;
        }

        PaginatedResult {
            data: page_data,
            total,
            page: pagination.page,
            limit: pagination.limit,
            has_next: end < total,
        }
    }
}
