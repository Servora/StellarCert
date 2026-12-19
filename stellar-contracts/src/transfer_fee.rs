use soroban_sdk::{
    contracttype, Address, Env,
};

#[contracttype]
pub enum DataKey {
    FeeToken,
    FeeRecipient,
}

pub fn set_fee_config(
    env: Env,
    admin: Address,
    fee_token: Address,
    fee_recipient: Address,
) {
    admin.require_auth();

    env.storage().instance().set(&DataKey::FeeToken, &fee_token);
    env.storage()
        .instance()
        .set(&DataKey::FeeRecipient, &fee_recipient);
}
