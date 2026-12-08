//! The one-transaction trade (docs/lbtc.md section 3) against a real node: blinded coins on both sides, the taker signing first and
//! the maker last, and the race between the trade and the taker's cancel, which only one of them can win.
//!
//!   ELEMENTSD=~/bin/elementsd ELEMENTS_CLI=~/bin/elements-cli cargo test --test trade -- --ignored --nocapture

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::time::{Duration, Instant};

use liq2any_chain::esplora::*;
use liq2any_chain::liquid::*;
use liq2any_chain::trade::{build, check_signed, maker_check, secrets_open, sign, trade_fee, Side, Terms};
use serde_json::Value as Json;
use simplicityhl::elements::encode::serialize_hex;
use simplicityhl::elements::secp256k1_zkp::SecretKey;
use simplicityhl::elements::{AddressParams, AssetId, BlockHash, Transaction};

struct Node {
    child: Child,
    rpc: Rpc,
    dir: PathBuf,
}

impl Drop for Node {
    fn drop(&mut self) {
        let _ = self.rpc.call(&["stop"]);
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

// A throwaway regtest node in its own directory and port, as tests/confidential.rs starts one.
fn start() -> Node {
    let port = 41_000 + (std::process::id() % 5_000) as u16;
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("trade-{port}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let daemon = std::env::var("ELEMENTSD").unwrap_or_else(|_| "elementsd".into());
    let cli = std::env::var("ELEMENTS_CLI").unwrap_or_else(|_| "elements-cli".into());
    let base: Vec<String> = [
        "-chain=liquidregtest",
        "-rpcuser=t",
        "-rpcpassword=t",
        &format!("-rpcport={port}"),
    ]
    .map(String::from)
    .to_vec();
    let child = Command::new(daemon)
        .arg(format!("-datadir={}", dir.display()))
        .args([
            "-listen=0",
            "-txindex=1",
            "-validatepegin=0",
            "-fallbackfee=0.00001",
            "-initialfreecoins=2100000000",
        ])
        .args([
            "-anyonecanspendaremine=1",
            "-evbparams=simplicity:-1:::",
            "-printtoconsole=0",
            "-acceptdiscountct=1",
            "-creatediscountct=1",
        ])
        .args(&base)
        .stdout(Stdio::null())
        .spawn()
        .expect("start elementsd");
    let rpc = Rpc { cli, args: base };
    let t = Instant::now();
    while rpc.call(&["getblockcount"]).is_err() {
        assert!(t.elapsed() < Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(200));
    }
    rpc.call(&["createwallet", "w"]).unwrap();
    rpc.call(&["rescanblockchain"]).unwrap();
    Node { child, rpc, dir }
}

fn wallet() -> Wallet {
    Wallet {
        key: keypair_from(&random32().unwrap()).unwrap(),
        blinding: SecretKey::from_slice(&random32().unwrap()).unwrap(),
    }
}

#[test]
#[ignore = "needs elementsd"]
fn a_trade_confirms_whole_and_a_cancel_or_the_trade_wins_the_race() {
    let node = start();
    let mine = |n: u32| {
        let a = node.rpc.call(&["getnewaddress"]).unwrap();
        node.rpc
            .call(&["generatetoaddress", &n.to_string(), &a])
            .unwrap();
    };
    let fund = |a: &str, sats: u64, label: &str| {
        let amount = format!("{}.{:08}", sats / 100_000_000, sats % 100_000_000);
        node.rpc
            .call(&[
                "sendtoaddress",
                a,
                &amount,
                "",
                "",
                "false",
                "false",
                "1",
                "UNSET",
                "false",
                label,
            ])
            .unwrap();
    };
    mine(1);
    let issued: Json = serde_json::from_str(
        &node
            .rpc
            .call(&["issueasset", "100000", "0", "false"])
            .unwrap(),
    )
    .unwrap();
    let usdt_id = issued["asset"].as_str().unwrap().to_string();
    mine(1);
    let info: Json = serde_json::from_str(&node.rpc.call(&["getsidechaininfo"]).unwrap()).unwrap();
    use_network(NetworkConfig {
        params: &AddressParams::ELEMENTS,
        usdt: AssetId::from_str(&usdt_id).unwrap(),
        lbtc: AssetId::from_str(info["pegged_asset"].as_str().unwrap()).unwrap(),
    });
    let chain = Esplora::Node(node.rpc.clone());
    let genesis = BlockHash::from_str(&chain.genesis().unwrap()).unwrap();
    let accepts = |tx: &Transaction| -> Json {
        serde_json::from_str(
            &node
                .rpc
                .call(&["testmempoolaccept", &format!("[\"{}\"]", serialize_hex(tx))])
                .unwrap(),
        )
        .unwrap()
    };

    // The taker's one-time key holds 1,000 USDt and a little L-BTC for a cancel; the maker holds L-BTC. All blinded.
    let (taker_w, maker_w) = (wallet(), wallet());
    fund(
        &taker_w.address().to_string(),
        1_000 * 100_000_000,
        &usdt_id,
    );
    fund(&taker_w.address().to_string(), 1_000, "bitcoin");
    fund(&maker_w.address().to_string(), 5_000_000, "bitcoin");
    mine(1);
    let taker_coins = chain
        .secret_coins(&taker_w.address(), &taker_w.blinding)
        .unwrap();
    let maker_coins = chain
        .secret_coins(&maker_w.address(), &maker_w.blinding)
        .unwrap();
    assert_eq!((taker_coins.len(), maker_coins.len()), (2, 1));
    // What the maker gives in its quote: its coins' secrets, which the taker checks open the coins on chain.
    assert!(maker_coins
        .iter()
        .all(|c| secrets_open(&c.coin.out, &c.secrets)));
    let wrong = simplicityhl::elements::TxOutSecrets {
        value: maker_coins[0].secrets.value + 1,
        ..maker_coins[0].secrets
    };
    assert!(!secrets_open(&maker_coins[0].coin.out, &wrong));
    println!("    ok: the maker's coin secrets open its blinded coins, and a false amount doesn't");

    let taker = Side {
        coins: taker_coins.clone(),
        pay_to: taker_w.address(),
        change_to: taker_w.address(),
    };
    let maker = Side {
        coins: maker_coins.clone(),
        pay_to: maker_w.address(),
        change_to: maker_w.address(),
    };
    // 3 inputs; the maker's payment, the taker's, the taker's L-BTC change, the maker's L-BTC change: 4 blinded outputs.
    let terms = Terms {
        give_asset: usdt(),
        give: 1_000 * 100_000_000,
        get_asset: lbtc(),
        get: 1_600_000,
        fee: trade_fee(3, 4),
    };
    let keys = |w: Wallet| {
        move |s: &simplicityhl::elements::Script| {
            (*s == w.address().script_pubkey()).then_some(w.key)
        }
    };

    // The taker builds and signs first; the maker checks and signs last.
    let (mut tx, utxos) = build(&terms, &taker, &maker).unwrap();
    let taker_outpoints: Vec<_> = taker.coins.iter().map(|c| c.coin.outpoint).collect();
    let maker_outpoints: Vec<_> = maker.coins.iter().map(|c| c.coin.outpoint).collect();
    sign(
        &mut tx,
        &utxos,
        &taker_outpoints,
        keys(taker_w.clone()),
        genesis,
    )
    .unwrap();
    // The maker verifies the taker's signatures before it signs (audit C-1): a real one passes, anything else doesn't.
    check_signed(&tx, &utxos, &maker_outpoints, genesis).expect("the taker's real signatures verify");
    let with_witness = |change: &dyn Fn(&mut Vec<Vec<u8>>)| {
        let mut bad = tx.clone();
        let mut items: Vec<Vec<u8>> = bad.input[0].witness.script_witness.iter().map(|i| i.to_vec()).collect();
        change(&mut items);
        bad.input[0].witness.script_witness = simplicityhl::elements::Witness::from_slice(&items);
        bad
    };
    for (what, bad) in [
        ("garbage", with_witness(&|w| w[0] = vec![7; 65])),
        ("one bit flipped", with_witness(&|w| w[0][10] ^= 1)),
        ("SIGHASH_ALL dropped, so another sighash", with_witness(&|w| { w[0].pop(); })),
        ("ANYONECANPAY", with_witness(&|w| w[0][64] = 0x81)),
        ("an annex added", with_witness(&|w| w.push(vec![0x50]))),
        ("none", with_witness(&|w| w.clear())),
    ] {
        assert!(check_signed(&bad, &utxos, &maker_outpoints, genesis).is_err(), "{what} passed as the taker's signature");
    }
    let mut other_terms = tx.clone();
    other_terms.output[0].nonce = other_terms.output[1].nonce;
    assert!(check_signed(&other_terms, &utxos, &maker_outpoints, genesis).is_err(), "a signature for another transaction passed");
    assert!(check_signed(&tx, &utxos, &[], genesis).is_err(), "the maker's unsigned inputs passed as signed");
    let half = accepts(&tx);
    assert!(
        !half[0]["allowed"].as_bool().unwrap(),
        "half-signed it can't go: {half}"
    );
    maker_check(&tx, &terms, &maker, &[maker_w.blinding]).unwrap();
    sign(
        &mut tx,
        &utxos,
        &maker_outpoints,
        keys(maker_w.clone()),
        genesis,
    )
    .unwrap();
    let decoded: Json = serde_json::from_str(
        &node
            .rpc
            .call(&["decoderawtransaction", &serialize_hex(&tx)])
            .unwrap(),
    )
    .unwrap();
    println!(
        "    trade: {} inputs, {} outputs, vsize {}, discountvsize {}, fee {} (at most {} offered)",
        tx.input.len(),
        tx.output.len(),
        decoded["vsize"],
        decoded["discountvsize"],
        tx.output.last().unwrap().value.explicit().unwrap(),
        terms.fee
    );
    let txid = chain.broadcast(&tx).expect("the node accepts the trade");
    mine(1);
    let got = chain
        .secret_coins(&taker_w.address(), &taker_w.blinding)
        .unwrap();
    let sum = |cs: &[SecretCoin], a: AssetId| {
        cs.iter()
            .filter(|c| c.secrets.asset == a)
            .map(|c| c.secrets.value)
            .sum::<u64>()
    };
    assert_eq!(
        sum(&got, lbtc()),
        1_600_000 + 1_000,
        "the L-BTC bought, and its own L-BTC back"
    );
    assert_eq!(sum(&got, usdt()), 0);
    let maker_now = chain
        .secret_coins(&maker_w.address(), &maker_w.blinding)
        .unwrap();
    assert_eq!(sum(&maker_now, usdt()), 1_000 * 100_000_000);
    // The maker paid Liquid's floor for this very transaction, not the most it offered.
    let paid = match tx.output.last().unwrap().value {
        simplicityhl::elements::confidential::Value::Explicit(v) => v,
        _ => panic!("the fee isn't explicit"),
    };
    assert_eq!(paid, decoded["discountvsize"].as_u64().unwrap().div_ceil(10), "0.1 sat per discount vbyte, as the node counts it");
    assert!(paid < terms.fee);
    assert_eq!(sum(&maker_now, lbtc()), 5_000_000 - 1_600_000 - paid);
    println!(
        "    ok: trade {} confirmed whole: each side got exactly its terms, the maker paid the fee",
        &txid.to_string()[..12]
    );

    // The race. A second trade the other way, signed by the taker; then its cancel spends the taker's coin back to itself.
    let maker2 = Side {
        coins: maker_now.clone(),
        pay_to: maker_w.address(),
        change_to: maker_w.address(),
    };
    let taker2 = Side {
        coins: got.clone(),
        pay_to: taker_w.address(),
        change_to: taker_w.address(),
    };
    let terms2 = Terms {
        give_asset: lbtc(),
        give: 1_000_000,
        get_asset: usdt(),
        get: 600 * 100_000_000,
        fee: trade_fee(got.len() + maker_now.len(), 4),
    };
    let (mut tx2, utxos2) = build(&terms2, &taker2, &maker2).unwrap();
    let t2: Vec<_> = taker2.coins.iter().map(|c| c.coin.outpoint).collect();
    let m2: Vec<_> = maker2.coins.iter().map(|c| c.coin.outpoint).collect();
    sign(&mut tx2, &utxos2, &t2, keys(taker_w.clone()), genesis).unwrap();
    maker_check(&tx2, &terms2, &maker2, &[maker_w.blinding]).unwrap();
    sign(&mut tx2, &utxos2, &m2, keys(maker_w.clone()), genesis).unwrap();
    let cancel = sweep_lbtc_with(&got, &taker_w.address(), keys(taker_w.clone()), genesis).unwrap();
    let cancel_vsize: Json = serde_json::from_str(
        &node
            .rpc
            .call(&["decoderawtransaction", &serialize_hex(&cancel)])
            .unwrap(),
    )
    .unwrap();
    // The cancel first: the trade is then refused, and can't replace it.
    chain.broadcast(&cancel).expect("the cancel goes first");
    let late = accepts(&tx2);
    assert!(
        !late[0]["allowed"].as_bool().unwrap(),
        "the trade after the cancel is refused: {late}"
    );
    println!(
        "    ok: the cancel ({} discount vbytes) went first, so the trade is refused: {}",
        cancel_vsize["discountvsize"], late[0]["reject-reason"]
    );
    mine(1);
    assert!(
        chain.broadcast(&tx2).is_err(),
        "and stays invalid once the cancel confirms"
    );

    // The other order: the trade first, then the cancel is refused.
    let back = chain
        .secret_coins(&taker_w.address(), &taker_w.blinding)
        .unwrap();
    let maker_now = chain
        .secret_coins(&maker_w.address(), &maker_w.blinding)
        .unwrap();
    let taker3 = Side {
        coins: back.clone(),
        pay_to: taker_w.address(),
        change_to: taker_w.address(),
    };
    let maker3 = Side {
        coins: maker_now.clone(),
        pay_to: maker_w.address(),
        change_to: maker_w.address(),
    };
    let terms3 = Terms {
        fee: trade_fee(back.len() + maker_now.len(), 4),
        ..terms2
    };
    let (mut tx3, utxos3) = build(&terms3, &taker3, &maker3).unwrap();
    sign(
        &mut tx3,
        &utxos3,
        &back.iter().map(|c| c.coin.outpoint).collect::<Vec<_>>(),
        keys(taker_w.clone()),
        genesis,
    )
    .unwrap();
    sign(
        &mut tx3,
        &utxos3,
        &maker_now
            .iter()
            .map(|c| c.coin.outpoint)
            .collect::<Vec<_>>(),
        keys(maker_w.clone()),
        genesis,
    )
    .unwrap();
    chain.broadcast(&tx3).expect("the trade goes first");
    let cancel3 =
        sweep_lbtc_with(&back, &taker_w.address(), keys(taker_w.clone()), genesis).unwrap();
    let late = accepts(&cancel3);
    assert!(
        !late[0]["allowed"].as_bool().unwrap(),
        "the cancel after the trade is refused: {late}"
    );
    println!(
        "    ok: the trade went first, so the cancel is refused: {}",
        late[0]["reject-reason"]
    );
    mine(1);
}
