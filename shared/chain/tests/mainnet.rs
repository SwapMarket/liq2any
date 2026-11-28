//! Choosing mainnet, now that the escrow is deployed. In a process of its own, because the first choice is for good: once
//! mainnet is chosen here, nothing in this process can switch to a test network.
use liq2any_chain::liquid::{Net, LIQUID_MAINNET_GENESIS, MAINNET_MAX_PER_SWAP, POLYGON_MAINNET_CHAIN_ID};
use liq2any_chain::polygon;

#[test]
fn mainnet_at_the_cap_uses_the_pinned_escrow_and_usdt0() {
    let (l, p) = (LIQUID_MAINNET_GENESIS, POLYGON_MAINNET_CHAIN_ID);
    assert_eq!(polygon::enter("mainnet", false, &[MAINNET_MAX_PER_SWAP, 1], l, p, None), Ok(Net::Mainnet));
    let ids = polygon::ids();
    assert_eq!(ids.chain_id, 137);
    assert_eq!(ids.escrow.to_string(), "0x6279706fC4aA57E79b6278fc6Fc06354B151125f");
    assert_eq!(ids.token, polygon::MAINNET_TOKEN);
    assert!(polygon::enter("testnet", false, &[1], l, p, None).is_err(), "and it stays mainnet");
}
