#![cfg(test)]
//! Regression tests for #1549 (CRL repointing backfill), #1550 (admin
//! proposal rejection) and #1551 (circuit breakers for the CRL, multisig and
//! admin-multisig contracts).

extern crate std;

use super::admin_multisig::{
    AdminAction, AdminMultisigContract, AdminMultisigContractClient, AdminProposalStatus,
};
use super::multisig::{MultisigCertificateContract, MultisigCertificateContractClient};
use super::*;
use crate::crl::{CRLContract, CRLContractClient, RevocationReason};
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    vec, Address, Env, IntoVal, String, Vec,
};

// ─── #1549: repointing the CRL backfills earlier revocations ────────────────

struct Wired<'a> {
    env: Env,
    issuer: Address,
    owner: Address,
    cert: CertificateContractClient<'a>,
    cert_id: Address,
    old_crl: CRLContractClient<'a>,
}

fn new_crl<'a>(env: &Env, issuer: &Address, cert_id: &Address) -> CRLContractClient<'a> {
    let id = env.register(CRLContract, ());
    let crl = CRLContractClient::new(env, &id);
    crl.initialize(issuer, cert_id);
    crl
}

fn wired<'a>() -> Wired<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let owner = Address::generate(&env);
    let cert_id = env.register(CertificateContract, ());
    let cert = CertificateContractClient::new(&env, &cert_id);
    cert.initialize(&admin);
    cert.add_issuer(&issuer);
    let old_crl = new_crl(&env, &issuer, &cert_id);
    cert.set_crl_contract(&old_crl.address);
    Wired {
        env,
        issuer,
        owner,
        cert,
        cert_id,
        old_crl,
    }
}

fn issue_and_revoke(w: &Wired, id: &str) -> String {
    let id = String::from_str(&w.env, id);
    w.cert.issue_certificate(
        &id,
        &w.issuer,
        &w.owner,
        &String::from_str(&w.env, "ipfs://x"),
        &None,
    );
    w.cert
        .revoke_certificate(&id, &String::from_str(&w.env, "Key Compromise"));
    id
}

#[test]
fn repointing_opens_a_backfill_for_mirrored_revocations() {
    let w = wired();
    let a = issue_and_revoke(&w, "c-a");
    let b = issue_and_revoke(&w, "c-b");
    assert!(w.old_crl.is_revoked(&a) && w.old_crl.is_revoked(&b));
    assert!(!w.cert.get_crl_backfill_status().pending);

    let fresh = new_crl(&w.env, &w.issuer, &w.cert_id);
    w.cert.set_crl_contract(&fresh.address);

    // The new CRL does not know about the earlier revocations yet...
    assert!(!fresh.is_revoked(&a));
    let status = w.cert.get_crl_backfill_status();
    assert!(status.pending);
    assert_eq!((status.cursor, status.total), (0, 2));

    // ...until the backfill replays them.
    assert_eq!(w.cert.backfill_crl_revocations(&50), 2);
    assert!(fresh.is_revoked(&a) && fresh.is_revoked(&b));
    assert_eq!(
        fresh.get_revocation_info(&a).unwrap().reason,
        RevocationReason::KeyCompromise as u32
    );
    assert!(!w.cert.get_crl_backfill_status().pending);

    // Nothing left to do.
    assert!(w.cert.try_backfill_crl_revocations(&50).is_err());
}

#[test]
fn backfill_is_resumable_in_batches_and_skips_already_listed() {
    let w = wired();
    for i in 0..5 {
        issue_and_revoke(&w, &std::format!("batch-{i}"));
    }
    let fresh = new_crl(&w.env, &w.issuer, &w.cert_id);
    w.cert.set_crl_contract(&fresh.address);

    // A revocation made after the switch goes straight into the new CRL...
    let late = issue_and_revoke(&w, "late");
    assert!(fresh.is_revoked(&late));

    assert_eq!(w.cert.backfill_crl_revocations(&2), 2);
    let s = w.cert.get_crl_backfill_status();
    assert!(s.pending);
    assert_eq!((s.cursor, s.total), (2, 6));

    assert_eq!(w.cert.backfill_crl_revocations(&2), 2);
    // ...and the last batch skips it instead of panicking on a duplicate.
    assert_eq!(w.cert.backfill_crl_revocations(&50), 1);
    assert!(!w.cert.get_crl_backfill_status().pending);
    assert_eq!(fresh.get_revoked_count(), 6);
}

#[test]
fn first_crl_configuration_opens_no_backfill() {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let cert_id = env.register(CertificateContract, ());
    let cert = CertificateContractClient::new(&env, &cert_id);
    cert.initialize(&admin);
    let crl = new_crl(&env, &admin, &cert_id);
    cert.set_crl_contract(&crl.address);
    assert!(!cert.get_crl_backfill_status().pending);
}

#[test]
fn set_crl_contract_rejects_unchanged_address() {
    let w = wired();
    assert!(w.cert.try_set_crl_contract(&w.old_crl.address).is_err());
}

#[test]
fn backfill_limits_and_admin_only() {
    let w = wired();
    issue_and_revoke(&w, "lim");
    let fresh = new_crl(&w.env, &w.issuer, &w.cert_id);
    w.cert.set_crl_contract(&fresh.address);
    assert!(w.cert.try_backfill_crl_revocations(&0).is_err());
    assert!(w.cert.try_backfill_crl_revocations(&51).is_err());

    let stranger = Address::generate(&w.env);
    w.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &w.cert_id,
            fn_name: "backfill_crl_revocations",
            args: (10u32,).into_val(&w.env),
            sub_invokes: &[],
        },
    }]);
    assert!(w.cert.try_backfill_crl_revocations(&10).is_err());
    w.env.mock_all_auths();
    assert!(w.cert.get_crl_backfill_status().pending);
}

#[test]
fn backfill_by_ids_handles_legacy_revocations_and_rejects_live_certs() {
    let w = wired();
    let revoked = issue_and_revoke(&w, "legacy");
    let live = String::from_str(&w.env, "live");
    w.cert.issue_certificate(
        &live,
        &w.issuer,
        &w.owner,
        &String::from_str(&w.env, "ipfs://y"),
        &None,
    );
    let fresh = new_crl(&w.env, &w.issuer, &w.cert_id);
    w.cert.set_crl_contract(&fresh.address);

    assert_eq!(
        w.cert
            .backfill_crl_certificates(&vec![&w.env, revoked.clone()]),
        1
    );
    assert!(fresh.is_revoked(&revoked));
    // Re-running is a no-op rather than a duplicate-revocation panic.
    assert_eq!(w.cert.backfill_crl_certificates(&vec![&w.env, revoked]), 0);
    // A certificate that is not revoked in the source of truth is refused.
    assert!(w
        .cert
        .try_backfill_crl_certificates(&vec![&w.env, live.clone()])
        .is_err());
    assert!(!fresh.is_revoked(&live));
}

// ─── #1550: admin proposals can be voted down ───────────────────────────────

struct Gov<'a> {
    env: Env,
    client: AdminMultisigContractClient<'a>,
    s: std::vec::Vec<Address>,
}

/// 2-of-4 signers, 10-ledger window.
fn gov<'a>() -> Gov<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(AdminMultisigContract, ());
    let client = AdminMultisigContractClient::new(&env, &id);
    let s: std::vec::Vec<Address> = (0..4).map(|_| Address::generate(&env)).collect();
    let mut signers = Vec::new(&env);
    for a in &s {
        signers.push_back(a.clone());
    }
    client.init_admin_multisig(&2, &signers, &10);
    Gov { env, client, s }
}

// A generic, always-proposable action these tests use purely to exercise
// propose/reject/pause mechanics; they never approve it to execution.
// `AdminAction::Other` is intentionally rejected at propose time (see
// `admin_multisig_test::test_other_action_is_rejected_at_proposal`), so it
// can't stand in for "any action" here.
fn other(env: &Env, _text: &str) -> AdminAction {
    AdminAction::RemoveIssuer(Address::generate(env))
}

#[test]
fn rejections_mark_proposal_rejected_once_threshold_unreachable() {
    let g = gov();
    let id = String::from_str(&g.env, "p1");
    g.client.propose_action(&id, &g.s[0], &other(&g.env, "x"));

    // 3 eligible approvers (s1..s3); one rejection leaves 2 = threshold.
    assert_eq!(
        g.client.reject_action(&id, &g.s[1]),
        AdminProposalStatus::Pending
    );
    // A second rejection leaves only 1 possible approval < 2.
    assert_eq!(
        g.client.reject_action(&id, &g.s[2]),
        AdminProposalStatus::Rejected
    );

    let p = g.client.get_proposal(&id, &g.s[0]);
    assert_eq!(p.status, AdminProposalStatus::Rejected);
    assert_eq!(g.client.get_proposal_rejections(&id, &g.s[0]).len(), 2);

    // A rejected proposal is terminal.
    assert!(g.client.try_approve_action(&id, &g.s[3]).is_err());
    assert!(g.client.try_reject_action(&id, &g.s[3]).is_err());
    assert!(g.client.try_cancel_proposal(&id, &g.s[0]).is_err());
}

#[test]
fn rejection_rules() {
    let g = gov();
    let id = String::from_str(&g.env, "p2");
    g.client.propose_action(&id, &g.s[0], &other(&g.env, "y"));

    // The proposer cancels rather than rejects.
    assert!(g.client.try_reject_action(&id, &g.s[0]).is_err());
    // A signer cannot reject twice, nor approve after rejecting.
    g.client.reject_action(&id, &g.s[1]);
    assert!(g.client.try_reject_action(&id, &g.s[1]).is_err());
    assert!(g.client.try_approve_action(&id, &g.s[1]).is_err());

    // A signer who approved cannot then reject.
    let id2 = String::from_str(&g.env, "p3");
    g.client.propose_action(
        &id2,
        &g.s[0],
        &AdminAction::UpdateConfig(
            3,
            Vec::from_array(
                &g.env,
                [
                    g.s[0].clone(),
                    g.s[1].clone(),
                    g.s[2].clone(),
                    g.s[3].clone(),
                ],
            ),
            10,
        ),
    );
    g.client.approve_action(&id2, &g.s[2]);
    assert!(g.client.try_reject_action(&id2, &g.s[2]).is_err());

    // Non-signers cannot vote.
    let outsider = Address::generate(&g.env);
    assert!(g.client.try_reject_action(&id, &outsider).is_err());
}

#[test]
fn proposal_can_still_pass_after_a_rejection() {
    let g = gov();
    let id = String::from_str(&g.env, "p4");
    let mut signers = Vec::new(&g.env);
    for a in &g.s {
        signers.push_back(a.clone());
    }
    g.client
        .propose_action(&id, &g.s[0], &AdminAction::UpdateConfig(2, signers, 20));
    g.client.reject_action(&id, &g.s[1]);
    g.client.approve_action(&id, &g.s[2]);
    assert_eq!(
        g.client.approve_action(&id, &g.s[3]),
        AdminProposalStatus::Executed
    );
    assert_eq!(g.client.get_config().proposal_window, 20);
}

#[test]
fn rejecting_after_the_window_records_expiry() {
    let g = gov();
    let id = String::from_str(&g.env, "p5");
    g.client.propose_action(&id, &g.s[0], &other(&g.env, "z"));
    g.env.ledger().with_mut(|l| l.sequence_number += 11);
    assert_eq!(
        g.client.reject_action(&id, &g.s[1]),
        AdminProposalStatus::Expired
    );
    assert_eq!(
        g.client.get_proposal(&id, &g.s[0]).status,
        AdminProposalStatus::Expired
    );
}

// ─── #1551: circuit breakers ────────────────────────────────────────────────

#[test]
fn crl_pause_blocks_revocations_and_metadata_until_unpaused() {
    let w = wired();
    let crl = &w.old_crl;
    crl.pause(&w.issuer);
    assert!(crl.is_paused());

    let id = String::from_str(&w.env, "paused-1");
    assert!(crl
        .try_revoke_certificate(&w.issuer, &id, &RevocationReason::KeyCompromise, &None)
        .is_err());
    assert!(crl.try_update_crl_metadata(&Some(1u64), &None).is_err());

    // A certificate-contract revocation mirrors atomically, so it reverts too
    // and the two ledgers stay consistent.
    w.cert.issue_certificate(
        &id,
        &w.issuer,
        &w.owner,
        &String::from_str(&w.env, "ipfs://z"),
        &None,
    );
    assert!(w
        .cert
        .try_revoke_certificate(&id, &String::from_str(&w.env, "Key Compromise"))
        .is_err());
    assert_eq!(
        w.cert.get_certificate(&id).unwrap().status,
        CertificateStatus::Active
    );

    crl.unpause(&w.issuer);
    assert!(!crl.is_paused());
    w.cert
        .revoke_certificate(&id, &String::from_str(&w.env, "Key Compromise"));
    assert!(crl.is_revoked(&id));
}

#[test]
fn crl_pause_is_issuer_or_admin_only() {
    let w = wired();
    let stranger = Address::generate(&w.env);
    assert!(w.old_crl.try_pause(&stranger).is_err());

    let admin = Address::generate(&w.env);
    w.old_crl.set_admin(&admin);
    w.old_crl.pause(&admin);
    assert!(w.old_crl.is_paused());
    assert!(w.old_crl.try_unpause(&stranger).is_err());
    w.old_crl.unpause(&admin);
    assert!(!w.old_crl.is_paused());
}

fn multisig<'a>() -> (
    Env,
    MultisigCertificateContractClient<'a>,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(MultisigCertificateContract, ());
    let client = MultisigCertificateContractClient::new(&env, &id);
    let admin = Address::generate(&env);
    client.initialize(&admin);
    let issuer = Address::generate(&env);
    let signer = Address::generate(&env);
    (env, client, admin, issuer, signer)
}

#[test]
fn multisig_pause_blocks_mutations() {
    let (env, client, admin, issuer, signer) = multisig();
    let signers = vec![&env, signer.clone(), Address::generate(&env)];
    client.init_multisig_config(&issuer, &1, &signers, &5, &admin);

    client.pause();
    assert!(client.is_paused());
    let req = String::from_str(&env, "req-1");
    assert!(client
        .try_propose_certificate(
            &req,
            &issuer,
            &Address::generate(&env),
            &String::from_str(&env, "m"),
            &30
        )
        .is_err());
    assert!(client
        .try_update_multisig_config(&issuer, &Some(2u32), &None, &None)
        .is_err());
    assert!(client
        .try_update_issuer_admin(&issuer, &Address::generate(&env))
        .is_err());
    let other_issuer = Address::generate(&env);
    assert!(client
        .try_init_multisig_config(&other_issuer, &1, &signers, &5, &admin)
        .is_err());
    // Reads still work.
    assert_eq!(client.get_multisig_config(&issuer, &issuer).threshold, 1);

    client.unpause();
    assert!(!client.is_paused());
    client.propose_certificate(
        &req,
        &issuer,
        &Address::generate(&env),
        &String::from_str(&env, "m"),
        &30,
    );
}

#[test]
fn multisig_pause_is_admin_only() {
    let (env, client, _admin, _issuer, _signer) = multisig();
    let stranger = Address::generate(&env);
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "pause",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_pause().is_err());
    env.mock_all_auths();
    assert!(!client.is_paused());
}

#[test]
fn admin_multisig_any_signer_pauses_only_threshold_unpauses() {
    let g = gov();
    let outsider = Address::generate(&g.env);
    assert!(g.client.try_pause(&outsider).is_err());

    g.client.pause(&g.s[3]);
    assert!(g.client.is_paused());

    // Ordinary governance is halted while paused...
    let blocked = String::from_str(&g.env, "blocked");
    assert!(g
        .client
        .try_propose_action(&blocked, &g.s[0], &other(&g.env, "x"))
        .is_err());
    assert!(g
        .client
        .try_set_admin_certificate_contract(&g.s[0], &Address::generate(&g.env))
        .is_err());

    // ...but an Unpause proposal can be raised and needs the threshold.
    let un = String::from_str(&g.env, "unpause");
    g.client.propose_action(&un, &g.s[0], &AdminAction::Unpause);
    assert_eq!(
        g.client.approve_action(&un, &g.s[1]),
        AdminProposalStatus::Pending
    );
    assert!(g.client.is_paused());
    assert_eq!(
        g.client.approve_action(&un, &g.s[2]),
        AdminProposalStatus::Executed
    );
    assert!(!g.client.is_paused());

    g.client
        .propose_action(&blocked, &g.s[0], &other(&g.env, "x"));
}

#[test]
fn proposals_raised_before_pause_cannot_be_approved_while_paused() {
    let g = gov();
    let id = String::from_str(&g.env, "pre");
    let mut signers = Vec::new(&g.env);
    for a in &g.s {
        signers.push_back(a.clone());
    }
    g.client
        .propose_action(&id, &g.s[0], &AdminAction::UpdateConfig(2, signers, 30));
    g.client.pause(&g.s[1]);
    assert!(g.client.try_approve_action(&id, &g.s[2]).is_err());
    // Rejecting stays possible so a malicious proposal can still be voted down.
    g.client.reject_action(&id, &g.s[2]);
}

// ─── #1548: transfer history is resolved through `get_transfer` ─────────────

#[test]
fn transfer_history_ids_resolve_to_full_transfers() {
    let w = wired();
    let id = String::from_str(&w.env, "t-1");
    w.cert.issue_certificate(
        &id,
        &w.issuer,
        &w.owner,
        &String::from_str(&w.env, "ipfs://t"),
        &None,
    );
    let to = Address::generate(&w.env);
    let transfer_id = String::from_str(&w.env, "xfer-1");
    w.cert
        .initiate_transfer(&transfer_id, &id, &w.owner, &to, &false, &0u64, &None);
    let history = w.cert.get_transfer_history_public(&id, &w.owner);
    assert_eq!(history, vec![&w.env, transfer_id.clone()]);
    let transfer = w.cert.get_transfer(&history.get(0).unwrap(), &w.owner);
    assert_eq!(transfer.to_owner, to);
}
