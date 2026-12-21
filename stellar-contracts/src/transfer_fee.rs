use crate::types::DataKey;
use soroban_sdk::{Address, Env};

/// Stores the fee configuration. The caller must already have authenticated
/// as the contract's real admin (see `CertificateContract::set_fee_config`,
/// which loads the stored admin via `require_admin` before calling this) —
/// this function intentionally takes no `admin` parameter of its own, so it
/// can never be tricked into trusting a caller-supplied address instead of
/// the contract's actual admin.
pub fn set_fee_config(env: &Env, fee_token: Address, fee_recipient: Address) {
    env.storage().instance().set(&DataKey::FeeToken, &fee_token);
    env.storage()
        .instance()
        .set(&DataKey::FeeRecipient, &fee_recipient);
}

pub fn get_fee_config(env: &Env) -> Option<(Address, Address)> {
    let fee_token: Address = env.storage().instance().get(&DataKey::FeeToken)?;
    let fee_recipient: Address = env.storage().instance().get(&DataKey::FeeRecipient)?;
    Some((fee_token, fee_recipient))
}
