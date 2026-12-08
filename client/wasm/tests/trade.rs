//! The page's trade exports (docs/lbtc.md), natively, on parent transactions made here: the trade builds, signs the taker's
//! inputs and passes the maker's own check; a maker's coin that doesn't open with the secrets it gave is refused; and the cancel
//! spends exactly what the trade spends, paying the taker's own address.

use std::str::FromStr;

use liq2any_chain::liquid::{lbtc, usdt, Wallet};
use liq2any_client_wasm::*;
use serde_json::{json, Value};
use simplicityhl::elements::confidential::{Asset, Nonce, Value as CValue};
use simplicityhl::elements::encode::{deserialize, serialize_hex};
use simplicityhl::elements::secp256k1_zkp::SecretKey;
use simplicityhl::elements::{Address, AssetId, LockTime, Transaction, TxOut};

const GENESIS: &str = "a771da8e52ee6ad581ed1e9a99825e5b3b7992225534eaa2ae23244fe26ab1c1";

// A parent transaction paying these explicit outputs.
fn parent(outs: &[(AssetId, u64, &Address)]) -> Transaction {
    Transaction {
        version: 2,
        lock_time: LockTime::ZERO,
        input: vec![],
        output: outs
            .iter()
            .map(|(asset, value, to)| TxOut { asset: Asset::Explicit(*asset), value: CValue::Explicit(*value), nonce: Nonce::Null, script_pubkey: to.script_pubkey(), witness: Default::default() })
            .collect(),
    }
}

fn wallet(n: u8) -> Wallet {
    Wallet { key: liq2any_chain::liquid::keypair_from(&[n; 32]).unwrap(), blinding: SecretKey::from_slice(&[n + 50; 32]).unwrap() }
}

#[test]
fn a_trade_builds_signs_and_passes_the_makers_check_and_its_cancel_spends_the_same_coins() {
    let key: Value = serde_json::from_str(&new_trade_key().unwrap()).unwrap();
    let one_time = Address::from_str(key["address"].as_str().unwrap()).unwrap();
    assert!(one_time.is_blinded(), "the one-time address is confidential");
    let (me, maker) = (wallet(1), wallet(2));
    // The taker sent 1,000 L-USDt and 100 sats of L-BTC; the maker holds 0.02 L-BTC.
    let ours = parent(&[(usdt(), 100_000_000_000, &one_time), (lbtc(), 100, &one_time)]);
    let theirs = parent(&[(lbtc(), 2_000_000, &maker.address())]);
    let maker_coin = json!({ "txid": theirs.txid().to_string(), "vout": 0, "asset": lbtc().to_string(), "value": "2000000", "asset_bf": "00".repeat(32), "value_bf": "00".repeat(32) });
    let get = trade_get("buy", "100000000000", &(60_804u64 * 100_000_000).to_string(), 25).unwrap();
    assert_eq!(get, "1640527");
    let args = |coin: &Value| {
        json!({
            "secret": key["secret"], "blinding": key["blinding"],
            "coins": [{ "tx": serialize_hex(&ours), "vout": 0 }, { "tx": serialize_hex(&ours), "vout": 1 }],
            "maker_coins": [coin], "maker_parents": [serialize_hex(&theirs)], "maker_pay_to": maker.address().to_string(), "maker_change_to": maker.address().to_string(),
            "to": me.address().to_string(), "side": "buy", "give": "100000000000", "get": get, "fee": "112", "genesis": GENESIS,
        })
        .to_string()
    };
    let built: Value = serde_json::from_str(&build_trade(&args(&maker_coin)).unwrap()).unwrap();
    let tx: Transaction = deserialize(&hex(built["tx"].as_str().unwrap())).unwrap();
    assert_eq!(tx.txid().to_string(), built["txid"]);
    assert!(tx.input[..2].iter().all(|i| !i.witness.script_witness.is_empty()), "the taker's inputs are signed");
    assert!(tx.input[2].witness.script_witness.is_empty(), "the maker's is left for the maker");
    // The maker's own check, with its key, accepts it.
    let terms = liq2any_chain::trade::Terms { give_asset: usdt(), give: 100_000_000_000, get_asset: lbtc(), get: 1_640_527, fee: 112 };
    let maker_side = liq2any_chain::trade::Side {
        coins: vec![liq2any_chain::liquid::SecretCoin {
            coin: liq2any_chain::liquid::Coin { outpoint: tx.input[2].previous_output, out: theirs.output[0].clone(), height: None },
            secrets: simplicityhl::elements::TxOutSecrets::new(lbtc(), simplicityhl::elements::confidential::AssetBlindingFactor::zero(), 2_000_000, simplicityhl::elements::confidential::ValueBlindingFactor::zero()),
        }],
        pay_to: maker.address(),
        change_to: maker.address(),
    };
    liq2any_chain::trade::maker_check(&tx, &terms, &maker_side, &[maker.blinding]).unwrap();
    // The maker, from what the message carries (the seed, the taker's coins and signatures, never the transaction), builds the
    // very transaction the page signed.
    let named = |c: &Value, parent: &Transaction| {
        let s = liq2any_chain::trade::secrets_from_text(c["asset"].as_str().unwrap(), c["value"].as_str().unwrap().parse().unwrap(), c["asset_bf"].as_str().unwrap(), c["value_bf"].as_str().unwrap()).unwrap();
        liq2any_chain::trade::named_coin(parent, c["vout"].as_u64().unwrap() as u32, s).unwrap()
    };
    let taker_side = liq2any_chain::trade::Side { coins: built["coins"].as_array().unwrap().iter().map(|c| named(c, &ours)).collect(), pay_to: me.address(), change_to: me.address() };
    let seed: [u8; 32] = hex(built["seed"].as_str().unwrap()).try_into().unwrap();
    let sigs: Vec<Vec<u8>> = built["signatures"].as_array().unwrap().iter().map(|s| hex(s.as_str().unwrap())).collect();
    let (again, _) = liq2any_chain::trade::rebuild(&terms, &taker_side, &maker_side, &seed, &sigs, built["txid"].as_str().unwrap()).unwrap();
    assert_eq!(again, tx);
    assert!(serde_json::to_string(&built["coins"]).unwrap().len() < 1_000, "a few hundred bytes a coin");
    // The explorer's `#blinded=` data opens exactly the outputs paying the taker: value, asset, value and asset blinders, in the
    // reversed hex Esplora reads.
    let groups: Vec<&str> = built["blinders"].as_str().unwrap().split(',').collect();
    let paid: Vec<TxOut> = tx.output.iter().filter(|o| o.script_pubkey == me.address().script_pubkey()).cloned().collect();
    assert_eq!(groups.len(), 4 * paid.len());
    for (g, out) in groups.chunks(4).zip(paid) {
        let s = liq2any_chain::trade::secrets_from_text(g[1], g[0].parse().unwrap(), g[3], g[2]).unwrap();
        assert!(liq2any_chain::trade::secrets_open(&out, &s), "the link's blinders open the taker's output");
    }
    // What the taker gets goes to its own address, read with its own key.
    let got = tx.output.iter().filter(|o| o.script_pubkey == me.address().script_pubkey()).filter_map(|o| o.unblind(&simplicityhl::elements::secp256k1_zkp::Secp256k1::new(), me.blinding).ok()).map(|s| (s.asset, s.value)).collect::<Vec<_>>();
    assert!(got.contains(&(lbtc(), 1_640_527)) && got.contains(&(lbtc(), 100)), "{got:?}");

    // A maker's coin that doesn't open with the secrets it gave: refused, nothing built.
    let mut lying = maker_coin.clone();
    lying["value"] = "2000001".into();
    assert!(build_trade(&args(&lying)).unwrap_err().contains("doesn't open"));
    let mut elsewhere = maker_coin.clone();
    elsewhere["txid"] = "ab".repeat(32).into();
    assert!(build_trade(&args(&elsewhere)).is_err(), "a parent that isn't the one named");

    // The cancel: the same two coins, all of it to the taker's own address.
    let cancel: Value = serde_json::from_str(&build_trade_cancel(&json!({ "secret": key["secret"], "blinding": key["blinding"], "coins": [{ "tx": serialize_hex(&ours), "vout": 0 }, { "tx": serialize_hex(&ours), "vout": 1 }], "to": me.address().to_string(), "genesis": GENESIS }).to_string()).unwrap()).unwrap();
    let cancel: Transaction = deserialize(&hex(cancel["tx"].as_str().unwrap())).unwrap();
    let spent = |t: &Transaction| t.input.iter().map(|i| i.previous_output).collect::<Vec<_>>();
    assert!(spent(&cancel).iter().all(|o| spent(&tx).contains(o)), "it spends what the trade spends");
    assert!(cancel.output.iter().filter(|o| !o.is_fee()).all(|o| o.script_pubkey == me.address().script_pubkey()), "all to the taker");
}

#[test]
fn the_feed_and_the_checks_for_the_page() {
    let mut feed = BookFeed::new();
    let first: Vec<String> = serde_json::from_str(&feed.opened(1_000.0)).unwrap();
    assert!(first[0].contains("163840"));
    assert_eq!(feed.live(1_000.0), "null", "not live before any book");
    assert_eq!(feed.tick(2_100.0), json!({ "send": "{\"event\":\"ping\",\"cid\":2100}" }).to_string());
    assert_eq!(feed.tick(9_000.0), json!({ "reconnect": true }).to_string(), "silent too long");
    assert_eq!(trade_get("short", "1", "1", 0).unwrap_err(), "a trade is \"buy\" or \"sell\", not \"short\"");
    let prepare = json!({ "side": "buy", "give": "100" }).to_string();
    let ready = |until: u64| json!({ "give": "100", "fee": "112", "valid_until": until, "coins": [], "pay_to": "a", "change_to": "a" }).to_string();
    assert_eq!(check_trade_ready(&prepare, &ready(1_050), 1_000).unwrap(), "Malformed(\"the maker's coins\")");
    assert_eq!(check_trade_ready(&prepare, &ready(999), 1_000).unwrap(), "QuoteExpired");
}

fn hex(s: &str) -> Vec<u8> {
    (0..s.len() / 2).map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).unwrap()).collect()
}
