#![cfg(test)]
//! Regression tests for #1552 (re-binding the CRL to a redeployed certificate
//! contract) and #1553 (`get_multisig_config` takes a distinct `caller`).

extern crate std;

use super::*;
use crate::crl::{CRLContract, CRLContractClient, RevocationReason};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Events as _, MockAuth, MockAuthInvoke},
    vec, xdr, Address, Env, IntoVal, Map, String, Symbol, TryFromVal, Val,
};

// ─── #1552: CRLContract::set_cert_contract ──────────────────────────────────

#[contract]
struct ExistsStub;

#[contractimpl]
impl ExistsStub {
    pub fn certificate_exists(_env: Env, _id: String) -> bool {
        true
    }
}

#[contract]
struct MissingStub;

#[contractimpl]
impl MissingStub {
    pub fn certificate_exists(_env: Env, _id: String) -> bool {
        false
    }
}

struct Crl<'a> {
    env: Env,
    id: Address,
    client: CRLContractClient<'a>,
    issuer: Address,
    old_cert: Address,
}

fn crl<'a>() -> Crl<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let issuer = Address::generate(&env);
    let old_cert = env.register(ExistsStub, ());
    let id = env.register(CRLContract, ());
    let client = CRLContractClient::new(&env, &id);
    client.initialize(&issuer, &old_cert);
    Crl {
        env,
        id,
        client,
        issuer,
        old_cert,
    }
}

#[test]
fn set_cert_contract_rebinds_and_is_readable() {
    let c = crl();
    assert_eq!(c.client.get_cert_contract(), c.old_cert);

    let new_cert = c.env.register(ExistsStub, ());
    c.client.set_cert_contract(&new_cert);
    assert_eq!(c.client.get_cert_contract(), new_cert);
}

#[test]
fn revocations_verify_against_the_new_contract() {
    let c = crl();
    let id = String::from_str(&c.env, "cert-1");

    // The new certificate contract does not know this certificate, so a
    // direct revocation must now be checked against it and fail.
    let new_cert = c.env.register(MissingStub, ());
    c.client.set_cert_contract(&new_cert);
    assert!(c
        .client
        .try_revoke_certificate(&c.issuer, &id, &RevocationReason::KeyCompromise, &None)
        .is_err());
    assert!(!c.client.is_revoked(&id));
}

#[test]
fn only_the_new_contract_can_mirror_after_rebinding() {
    let c = crl();
    let new_cert = c.env.register(ExistsStub, ());
    c.client.set_cert_contract(&new_cert);

    let id = String::from_str(&c.env, "cert-2");
    let args = (
        c.issuer.clone(),
        id.clone(),
        RevocationReason::KeyCompromise,
        None::<String>,
    );

    // The old certificate contract authorizing the mirror is no longer enough.
    c.env.mock_auths(&[MockAuth {
        address: &c.old_cert,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "revoke_certificate_mirrored",
            args: args.clone().into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    assert!(c
        .client
        .try_revoke_certificate_mirrored(&c.issuer, &id, &RevocationReason::KeyCompromise, &None)
        .is_err());

    // The newly bound contract can.
    c.env.mock_auths(&[MockAuth {
        address: &new_cert,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "revoke_certificate_mirrored",
            args: args.into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    c.client
        .revoke_certificate_mirrored(&c.issuer, &id, &RevocationReason::KeyCompromise, &None);
    assert!(c.client.is_revoked(&id));
}

#[test]
fn existing_revocations_survive_rebinding() {
    let c = crl();
    let id = String::from_str(&c.env, "cert-3");
    c.client
        .revoke_certificate(&c.issuer, &id, &RevocationReason::Superseded, &None);
    let count = c.client.get_revoked_count();

    let new_cert = c.env.register(ExistsStub, ());
    c.client.set_cert_contract(&new_cert);

    assert!(c.client.is_revoked(&id));
    assert_eq!(c.client.get_revoked_count(), count);
}

#[test]
fn set_cert_contract_requires_issuer_auth() {
    let c = crl();
    let new_cert = c.env.register(ExistsStub, ());
    let stranger = Address::generate(&c.env);

    c.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "set_cert_contract",
            args: (new_cert.clone(),).into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    assert!(c.client.try_set_cert_contract(&new_cert).is_err());

    c.env.mock_all_auths();
    assert_eq!(c.client.get_cert_contract(), c.old_cert);
}

#[test]
fn set_cert_contract_rejects_same_and_self() {
    let c = crl();
    assert!(c.client.try_set_cert_contract(&c.old_cert).is_err());
    assert!(c.client.try_set_cert_contract(&c.id).is_err());
    assert_eq!(c.client.get_cert_contract(), c.old_cert);
}

#[test]
fn set_cert_contract_emits_event() {
    let c = crl();
    let new_cert = c.env.register(ExistsStub, ());
    c.client.set_cert_contract(&new_cert);

    let emitted = c.env.events().all().filter_by_contract(&c.id);
    let events = emitted.events();
    assert_eq!(events.len(), 1, "exactly one event");
    let xdr::ContractEventBody::V0(body) = &events[0].body;

    let topics: std::vec::Vec<Val> = std::vec![
        Symbol::new(&c.env, "crl").into_val(&c.env),
        Symbol::new(&c.env, "cert_ctr").into_val(&c.env),
    ];
    let expected_topics: std::vec::Vec<xdr::ScVal> = topics
        .iter()
        .map(|t| xdr::ScVal::try_from_val(&c.env, t).unwrap())
        .collect();
    assert_eq!(body.topics.as_vec(), expected_topics.as_slice());

    let mut payload = Map::<Symbol, Val>::new(&c.env);
    payload.set(
        Symbol::new(&c.env, "old_contract"),
        c.old_cert.into_val(&c.env),
    );
    payload.set(
        Symbol::new(&c.env, "new_contract"),
        new_cert.into_val(&c.env),
    );
    payload.set(Symbol::new(&c.env, "updated_by"), c.issuer.into_val(&c.env));
    let payload: Val = payload.into_val(&c.env);
    assert_eq!(
        body.data,
        xdr::ScVal::try_from_val(&c.env, &payload).unwrap()
    );
}

// ─── #1553: CertificateContract::get_multisig_config(issuer, caller) ─────────

struct Cert<'a> {
    env: Env,
    id: Address,
    client: CertificateContractClient<'a>,
    admin: Address,
    issuer: Address,
}

fn cert<'a>() -> Cert<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let issuer = Address::generate(&env);
    let id = env.register(CertificateContract, ());
    let client = CertificateContractClient::new(&env, &id);
    client.initialize(&admin);
    let signers = vec![&env, Address::generate(&env), Address::generate(&env)];
    client.init_multisig_config(&issuer, &2, &signers, &5, &admin);
    Cert {
        env,
        id,
        client,
        admin,
        issuer,
    }
}

#[test]
fn issuer_can_read_own_multisig_config() {
    let c = cert();
    let cfg = c.client.get_multisig_config(&c.issuer, &c.issuer);
    assert_eq!(cfg.threshold, 2);
    assert_eq!(cfg.signers.len(), 2);
}

#[test]
fn admin_can_read_any_issuers_multisig_config() {
    let c = cert();
    // Previously unreachable: the admin passes the *issuer* to select the
    // config and itself as the caller.
    let cfg = c.client.get_multisig_config(&c.issuer, &c.admin);
    assert_eq!(cfg.max_signers, 5);
}

#[test]
fn stranger_cannot_read_multisig_config() {
    let c = cert();
    let stranger = Address::generate(&c.env);
    assert!(c
        .client
        .try_get_multisig_config(&c.issuer, &stranger)
        .is_err());
}

#[test]
fn caller_must_authorize_reading_multisig_config() {
    let c = cert();
    // The admin is named as caller but does not sign: rejected.
    let other = Address::generate(&c.env);
    c.env.mock_auths(&[MockAuth {
        address: &other,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "get_multisig_config",
            args: (c.issuer.clone(), c.admin.clone()).into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    assert!(c
        .client
        .try_get_multisig_config(&c.issuer, &c.admin)
        .is_err());
}
