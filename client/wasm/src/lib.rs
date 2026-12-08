//! The taker client's protocol logic. JavaScript handles the page, the network and the wallet, and every decision that
//! touches funds or secrets is made here, in the Rust the maker and CLI already test.
//!
//! Arguments and results are JSON, with amounts as strings. A signing nonce never leaves this module.

// `deny` and not `forbid`, only because the clock's macro below exports a symbol, which counts as unsafe.
#![deny(unsafe_code)]

/// The browser's clock, which the Nostr library asks for by a linker symbol on this target.
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
mod clock {
    use std::time::Duration;

    use universal_time::{define_time_provider, Instant, MonotonicClock, SystemTime, WallClock};

    struct Browser;

    fn now() -> Duration {
        Duration::from_millis(js_sys::Date::now() as u64)
    }

    impl WallClock for Browser {
        fn system_time(&self) -> SystemTime {
            SystemTime::from_unix_duration(now())
        }
    }

    impl MonotonicClock for Browser {
        fn instant(&self) -> Instant {
            Instant::from_ticks(now())
        }
    }

    define_time_provider!(Browser);
}

use std::str::FromStr;

use liq2any_chain::evm::{from_hex, to_hex, Address as EvmAddress};
use liq2any_chain::liquid::{
    build_swap_spend, keypair_from, lbtc, random32, read_output, sign_keypath, usdt, use_network, Coin, NetworkConfig,
    SecretCoin, LIQUID_MAINNET_GENESIS, MAINNET_MAX_PER_SWAP, MAINNET_USDT,
};
use liq2any_chain::polygon::{approve_call, claim_call, lock_call, lock_id as id_of, refund_call, Lock, State as LockState};
use liq2any_chain::swap::{answer_claim_with, EarlyRefund, swap_address, swap_output, taker_fee_address, SignedClaim, TakerClaim};
use liq2any_rfq::messages::{self as msg, Body, Envelope, MakerTerms, Offer, Pair, PriceTier, Quote, Request};
use liq2any_rfq::rules::{check_envelope, check_quote, check_quote_offered, check_terms, TakerRules};
use liq2any_rfq::wrap;
use liq2any_swapkey::{
    aggregate_bytes, aggregate_from, nonce_bytes, nonce_from, point_of, polygon_address_of, polygon_value, share_bytes,
    share_from, SwapOutput,
};
use nostr::prelude::{Event, Keys, PublicKey as NostrKey, SecretKey as NostrSecret};
use serde::Deserialize;
use serde_json::{json, Value};
use simplicityhl::elements::encode::{deserialize, serialize_hex};
use simplicityhl::elements::secp256k1_zkp::{Keypair, Message, Secp256k1, SecretKey};
use simplicityhl::elements::{Address, AddressParams, AssetId, BlockHash, OutPoint, Sequence, Transaction, TxOut};
use wasm_bindgen::prelude::wasm_bindgen;

type Res<T> = Result<T, String>;

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Res<Vec<u8>> {
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return Err("bad hex".into());
    }
    (0..s.len() / 2).map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|e| e.to_string())).collect()
}

fn arr<const N: usize>(s: &str) -> Res<[u8; N]> {
    unhex(s)?.try_into().map_err(|_| format!("expected {N} bytes"))
}

fn parse<T: for<'a> Deserialize<'a>>(text: &str) -> Res<T> {
    serde_json::from_str(text).map_err(|e| format!("bad arguments: {e}"))
}

fn tx(text: &str) -> Res<Transaction> {
    deserialize(&unhex(text)?).map_err(|e| format!("bad transaction: {e}"))
}

fn secret(text: &str) -> Res<SecretKey> {
    SecretKey::from_slice(&arr::<32>(text)?).map_err(|e| e.to_string())
}

fn genesis(text: &str) -> Res<BlockHash> {
    // The page's configuration can be edited, so this is checked here too: mainnet's genesis goes with mainnet's assets and
    // addresses, and with nothing else.
    let on_mainnet = usdt().to_string() == MAINNET_USDT;
    if (text == LIQUID_MAINNET_GENESIS) != on_mainnet {
        return Err("refusing to run: the genesis and the chosen network don't match".into());
    }
    BlockHash::from_str(text).map_err(|e| e.to_string())
}

/// Select Liquid mainnet: its addresses, Tether's USDt and L-BTC. Called once at startup, before anything else.
#[wasm_bindgen]
pub fn use_mainnet() -> Result<(), String> {
    use_network(NetworkConfig::mainnet());
    if usdt().to_string() != MAINNET_USDT {
        return Err("another network was already chosen".into());
    }
    Ok(())
}

/// Testnet is the built-in default. This selects regtest's assets, and is only used by tests.
#[wasm_bindgen]
pub fn use_regtest(usdt_id: &str, lbtc_id: &str) -> Result<(), String> {
    use_network(NetworkConfig {
        params: &AddressParams::ELEMENTS,
        usdt: AssetId::from_str(usdt_id).map_err(|e| e.to_string())?,
        lbtc: AssetId::from_str(lbtc_id).map_err(|e| e.to_string())?,
    });
    Ok(())
}

// ---- Swap keys ----

/// Fresh secrets for one swap, and what may be told to the maker about them.
#[wasm_bindgen]
pub fn new_swap_secrets() -> Result<String, String> {
    let lock_secret = random32()?;
    let taker_sk = random32()?;
    let blinding_key = random32()?;
    secret(&hex(&lock_secret))?;
    secret(&hex(&blinding_key))?;
    let key = keypair_from(&taker_sk)?;
    let point = point_of(&lock_secret).map_err(|e| e.to_string())?;
    Ok(json!({
        "lock_secret": hex(&lock_secret),
        "taker_sk": hex(&taker_sk),
        "blinding_key": hex(&blinding_key),
        "lock_point": hex(&point),
        "lock_address": EvmAddress(polygon_address_of(&point).map_err(|e| e.to_string())?).checksummed(),
        "taker_key": hex(&key.public_key().serialize()),
    })
    .to_string())
}

/// L→P without a wallet (docs/design.md section 3.2.1): a fresh key that sends one swap's claim, and its address, where the maker's
/// gas drop goes. It never holds the USDT0: the claim pays the lock's recipient, whoever sends it.
#[wasm_bindgen]
pub fn new_claim_key() -> Result<String, String> {
    let bytes = random32()?;
    let key = liq2any_chain::evm::SecretKeyEvm::from_slice(&bytes).map_err(|e| e.to_string())?;
    Ok(json!({ "claim_key": hex(&bytes), "claim_address": liq2any_chain::evm::address_of(&key).checksummed() }).to_string())
}

#[derive(Deserialize)]
struct TxArgs {
    key: String,
    chain_id: u64,
    nonce: u64,
    max_priority_fee_per_gas: String,
    max_fee_per_gas: String,
    gas: u64,
    to: String,
    value: String,
    data: String,
}

/// A claim key's transaction, signed (EIP-1559) and ready for `eth_sendRawTransaction`: the claim itself, or the sweep of what is left
/// of the drop. Amounts are decimal strings. Returns the raw transaction as 0x-hex.
#[wasm_bindgen]
pub fn sign_polygon_tx(args: &str) -> Result<String, String> {
    let a: TxArgs = serde_json::from_str(args).map_err(|e| e.to_string())?;
    let amount = |name: &str, v: &str| v.parse::<u128>().map_err(|_| format!("{name} is not a whole number"));
    let key = liq2any_chain::evm::SecretKeyEvm::from_slice(&from_hex(&a.key)?).map_err(|e| e.to_string())?;
    let tx = liq2any_chain::evm::Tx {
        chain_id: a.chain_id,
        nonce: a.nonce,
        max_priority_fee_per_gas: amount("max_priority_fee_per_gas", &a.max_priority_fee_per_gas)?,
        max_fee_per_gas: amount("max_fee_per_gas", &a.max_fee_per_gas)?,
        gas: a.gas,
        to: EvmAddress::parse(&a.to)?,
        value: amount("value", &a.value)?,
        data: from_hex(&a.data)?,
    };
    Ok(format!("0x{}", to_hex(&tx.sign(&key)?)))
}

/// What a claim reveals on Polygon for this secret.
#[wasm_bindgen]
pub fn revealed_value(lock_secret: &str) -> Result<String, String> {
    Ok(hex(&polygon_value(&arr(lock_secret)?).map_err(|e| e.to_string())?))
}

/// The point as the Polygon escrow locks to it: its address, from the point's compressed form.
#[wasm_bindgen]
pub fn lock_address(lock_point: &str) -> Result<String, String> {
    Ok(EvmAddress(polygon_address_of(&arr(lock_point)?).map_err(|e| e.to_string())?).checksummed())
}

#[derive(Deserialize)]
struct SwapArgs {
    direction: String,
    maker_key: String,
    taker_key: String,
    blinding_key: String,
    lock_height: u32,
}

impl SwapArgs {
    fn output(&self) -> Res<SwapOutput> {
        let taker_funds = match self.direction.as_str() {
            "L2P" => true,
            "P2L" => false,
            _ => return Err("an unknown direction".into()),
        };
        swap_output(&arr(&self.maker_key)?, &arr(&self.taker_key)?, taker_funds, self.lock_height)
    }
}

/// A Liquid address someone gave us to be paid at: for this network, and confidential. An address for another network has the
/// same script, so a payment to it would land, but only that other network's wallet could spend it.
fn payout_address(address: &str) -> Res<Address> {
    let a = Address::from_str(address.trim()).map_err(|_| "This isn't a Liquid address.".to_string())?;
    if *a.params != *liq2any_chain::liquid::network().params {
        return Err("This address is for another network.".into());
    }
    if !a.is_blinded() {
        return Err("Use a confidential address, so the amount stays hidden.".into());
    }
    Ok(a)
}

/// The most one swap may move on mainnet, in USDT0 base units: the page's Max where no maker or wallet sets a smaller one.
#[wasm_bindgen]
pub fn mainnet_max_per_swap() -> String {
    MAINNET_MAX_PER_SWAP.to_string()
}

/// What is wrong with an address to be paid at, or nothing.
#[wasm_bindgen]
pub fn address_problem(address: &str) -> String {
    payout_address(address).err().unwrap_or_default()
}

/// An address's plain form, without its blinding key, which is what an explorer's address page shows.
#[wasm_bindgen]
pub fn plain_address(address: &str) -> Result<String, String> {
    let a = Address::from_str(address).map_err(|e| format!("bad Liquid address: {e}"))?;
    Ok(a.to_unconfidential().to_string())
}

/// The script an address pays, as hex: what coins at it are read by.
#[wasm_bindgen]
pub fn address_script(address: &str) -> Result<String, String> {
    let a = Address::from_str(address).map_err(|e| format!("bad Liquid address: {e}"))?;
    Ok(hex(a.script_pubkey().as_bytes()))
}

/// The addresses of a swap, derived here and never taken from the maker.
#[wasm_bindgen]
pub fn swap_info(args: &str) -> Result<String, String> {
    let a: SwapArgs = parse(args)?;
    let output = a.output()?;
    let blinding = secret(&a.blinding_key)?;
    let address = swap_address(&output, &blinding);
    let fee = taker_fee_address(&arr(&a.taker_key)?, &blinding)?;
    Ok(json!({
        "address": address.to_string(),
        "plain_address": address.to_unconfidential().to_string(),
        "script": hex(address.script_pubkey().as_bytes()),
        "fee_address": fee.to_string(),
        "plain_fee_address": fee.to_unconfidential().to_string(),
        "fee_script": hex(fee.script_pubkey().as_bytes()),
        "cmr": hex(&output.cmr()),
    })
    .to_string())
}

// ---- Reading coins ----

/// Each output of this transaction paying this script, as read with this key. Nothing on-chain checks the asset or amount,
/// so `usdt` and `amount` here are what the client relies on. A label in a range proof that doesn't open the asset
/// commitment isn't read at all.
#[wasm_bindgen]
pub fn read_coins(tx_hex: &str, script: &str, blinding_key: &str) -> Result<String, String> {
    let t = tx(tx_hex)?;
    let spk = unhex(script)?;
    let key = secret(blinding_key)?;
    let found: Vec<Value> = t
        .output
        .iter()
        .enumerate()
        .filter(|(_, o)| o.script_pubkey.as_bytes() == spk.as_slice())
        .filter_map(|(vout, o)| {
            read_output(o, &key).map(|s| {
                json!({
                    "vout": vout,
                    "amount": s.value.to_string(),
                    "is_usdt": s.asset == usdt(),
                    "is_lbtc": s.asset == lbtc(),
                    "asset": s.asset.to_string(),
                    "hidden": !o.asset.is_explicit() && !o.value.is_explicit(),
                })
            })
        })
        .collect();
    Ok(Value::Array(found).to_string())
}

/// What a block explorer needs to show one output in the clear: value, asset, value blinder and asset blinder, as Esplora's
/// `#blinded=` link takes them (client/src/driver/blinding.js). Anyone with the link can read this output.
#[wasm_bindgen]
pub fn explorer_blinders(tx_hex: &str, vout: u32, blinding_key: &str) -> Result<String, String> {
    let t = tx(tx_hex)?;
    let out = t.output.get(vout as usize).ok_or("no such output")?;
    let s = read_output(out, &secret(blinding_key)?).ok_or("can't read this output")?;
    Ok(format!("{},{},{},{}", s.value, s.asset, s.value_bf, s.asset_bf))
}

/// Which parent transactions a transaction spends, in input order.
#[wasm_bindgen]
pub fn parents_of(tx_hex: &str) -> Result<String, String> {
    let t = tx(tx_hex)?;
    let list: Vec<String> = t.input.iter().map(|i| i.previous_output.txid.to_string()).collect();
    Ok(json!(list).to_string())
}

/// The outputs spent by a transaction, from its parents in input order. The parents' ids are checked, so a lying API can't
/// change what gets signed.
fn spent_from(t: &Transaction, parents: &[String]) -> Res<Vec<TxOut>> {
    if parents.len() != t.input.len() {
        return Err("one parent transaction is needed per input".into());
    }
    t.input
        .iter()
        .zip(parents)
        .map(|(i, p)| {
            let parent = tx(p)?;
            if parent.txid() != i.previous_output.txid {
                return Err("a parent transaction doesn't match its input".to_string());
            }
            parent
                .output
                .get(i.previous_output.vout as usize)
                .cloned()
                .ok_or("an input's output is missing".to_string())
        })
        .collect()
}

fn secret_coin(tx_hex: &str, vout: u32, key: &SecretKey) -> Res<SecretCoin> {
    let t = tx(tx_hex)?;
    let out = t.output.get(vout as usize).ok_or("no such output")?.clone();
    let secrets = read_output(&out, key).ok_or("this output can't be read")?;
    Ok(SecretCoin { coin: Coin { outpoint: OutPoint::new(t.txid(), vout), out, height: None }, secrets })
}

// ---- L to P: signing the maker's claim ----

#[derive(Deserialize)]
struct OfferArgs {
    swap: SwapArgs,
    taker_sk: String,
    lock_point: String,
    coin_tx: String,
    coin_vout: u32,
    claim_tx: String,
    maker_nonce: String,
    parents: Vec<String>,
    genesis: String,
}

/// Check the maker's claim of our coin, and sign it, locked to our point. The maker can't use this until we reveal the secret
/// on Polygon, which pays us first. The nonce is made and used in this one call.
#[wasm_bindgen]
pub fn answer_claim_offer(args: &str) -> Result<String, String> {
    let a: OfferArgs = parse(args)?;
    let claim = tx(&a.claim_tx)?;
    let coin = OutPoint::new(tx(&a.coin_tx)?.txid(), a.coin_vout);
    let utxos = spent_from(&claim, &a.parents)?;
    let (nonce, share) = answer_claim_with(
        &keypair_from(&arr(&a.taker_sk)?)?,
        &a.swap.output()?,
        &coin,
        &arr(&a.lock_point)?,
        &nonce_from(&unhex(&a.maker_nonce)?).map_err(|e| e.to_string())?,
        &claim,
        &utxos,
        genesis(&a.genesis)?,
    )?;
    Ok(json!({ "nonce": hex(&nonce_bytes(&nonce)), "share": hex(&share_bytes(&share)) }).to_string())
}

// ---- P to L: our claim of the maker's coin ----

#[derive(Deserialize)]
struct ClaimArgs {
    swap: SwapArgs,
    taker_sk: String,
    lock_point: String,
    coin_tx: String,
    coin_vout: u32,
    fee_tx: String,
    fee_vout: u32,
    to_address: String,
    genesis: String,
}

enum Stage {
    Started(TakerClaim),
    Signed(SignedClaim),
    Empty,
}

/// One signing session. Its nonce is held here and used once, and a page reload simply abandons the session.
#[wasm_bindgen]
pub struct ClaimSession {
    stage: Stage,
    key: Keypair,
    output: SwapOutput,
    point: [u8; 33],
    tx: String,
    nonce: String,
}

#[wasm_bindgen]
impl ClaimSession {
    #[wasm_bindgen(constructor)]
    pub fn new(args: &str) -> Result<ClaimSession, String> {
        let a: ClaimArgs = parse(args)?;
        let blinding = secret(&a.swap.blinding_key)?;
        let output = a.swap.output()?;
        let key = keypair_from(&arr(&a.taker_sk)?)?;
        let genesis = genesis(&a.genesis)?;
        let coin = secret_coin(&a.coin_tx, a.coin_vout, &blinding)?;
        let fee = secret_coin(&a.fee_tx, a.fee_vout, &blinding)?;
        let to = payout_address(&a.to_address)?;
        let (claim, utxos) = build_swap_spend(&coin, &fee, &to, 0, Sequence::MAX)?;
        let tx_hex = serialize_hex(&claim);
        let started = TakerClaim::start_with(&key, &output, claim, utxos, genesis)?;
        let nonce = hex(&nonce_bytes(&started.nonce()));
        Ok(ClaimSession {
            stage: Stage::Started(started),
            key,
            output,
            point: arr(&a.lock_point)?,
            tx: tx_hex,
            nonce,
        })
    }

    pub fn tx(&self) -> String {
        self.tx.clone()
    }

    pub fn nonce(&self) -> String {
        self.nonce.clone()
    }

    /// Our share, given the maker's nonce. The session can't sign anything else after this.
    pub fn sign(&mut self, maker_nonce: &str) -> Result<String, String> {
        let Stage::Started(claim) = std::mem::replace(&mut self.stage, Stage::Empty) else {
            return Err("this session has already signed".into());
        };
        let nonce = nonce_from(&unhex(maker_nonce)?).map_err(|e| e.to_string())?;
        let (share, signed) = claim.sign(&self.key, &self.output, &self.point, &nonce)?;
        self.stage = Stage::Signed(signed);
        Ok(hex(&share_bytes(&share)))
    }

    /// What to keep while waiting for the maker's share. The nonce is used up by now, so this can't sign anything else.
    pub fn signed_state(&self) -> Result<String, String> {
        let Stage::Signed(signed) = &self.stage else {
            return Err("this session hasn't signed".into());
        };
        Ok(json!({
            "tx": serialize_hex(&signed.tx),
            "message": hex(&signed.message),
            "aggregate": hex(&aggregate_bytes(&signed.aggregate)),
            "share": hex(&share_bytes(&signed.share)),
            "maker_nonce": hex(&nonce_bytes(&signed.maker_nonce)),
        })
        .to_string())
    }
}

#[derive(Deserialize)]
struct FinishArgs {
    swap: SwapArgs,
    taker_sk: String,
    lock_point: String,
    lock_secret: String,
    signed: SignedState,
    parents: Vec<String>,
    maker_share: String,
    genesis: String,
}

#[derive(Deserialize)]
struct SignedState {
    tx: String,
    message: String,
    aggregate: String,
    share: String,
    maker_nonce: String,
}

/// The finished claim, once the maker's share checks out. **Publishing it reveals the secret to the maker.**
#[wasm_bindgen]
pub fn finish_claim(args: &str) -> Result<String, String> {
    let a: FinishArgs = parse(args)?;
    let t = tx(&a.signed.tx)?;
    let utxos = spent_from(&t, &a.parents)?;
    let signed = SignedClaim {
        tx: t,
        utxos,
        message: arr(&a.signed.message)?,
        aggregate: aggregate_from(&unhex(&a.signed.aggregate)?).map_err(|e| e.to_string())?,
        share: share_from(&unhex(&a.signed.share)?).map_err(|e| e.to_string())?,
        maker_nonce: nonce_from(&unhex(&a.signed.maker_nonce)?).map_err(|e| e.to_string())?,
    };
    let done = signed.finish(
        &keypair_from(&arr(&a.taker_sk)?)?,
        &a.swap.output()?,
        &arr(&a.swap.maker_key)?,
        share_from(&unhex(&a.maker_share)?).map_err(|e| e.to_string())?,
        &arr(&a.lock_point)?,
        &arr(&a.lock_secret)?,
        genesis(&a.genesis)?,
    )?;
    Ok(serialize_hex(&done))
}

// ---- L to P: our refund ----

#[derive(Deserialize)]
struct RefundArgs {
    swap: SwapArgs,
    taker_sk: String,
    coin_tx: String,
    coin_vout: u32,
    fee_tx: String,
    fee_vout: u32,
    to_address: String,
    genesis: String,
}

/// Take back a coin we funded, through the refund leaf. Any coin at the address can come back this way, whatever it holds.
#[wasm_bindgen]
pub fn build_refund(args: &str) -> Result<String, String> {
    let a: RefundArgs = parse(args)?;
    let blinding = secret(&a.swap.blinding_key)?;
    let output = a.swap.output()?;
    let key = keypair_from(&arr(&a.taker_sk)?)?;
    let genesis = genesis(&a.genesis)?;
    let coin = secret_coin(&a.coin_tx, a.coin_vout, &blinding)?;
    let fee = secret_coin(&a.fee_tx, a.fee_vout, &blinding)?;
    let to = payout_address(&a.to_address)?;
    let (t, utxos) = build_swap_spend(&coin, &fee, &to, a.swap.lock_height, Sequence::ZERO)?;
    let digest = output.refund_sighash(&t, &utxos, 0, genesis).map_err(|e| e.to_string())?;
    let signature = *Secp256k1::new().sign_schnorr_no_aux_rand(&Message::from_digest(digest), &key).as_ref();
    let mut t = output.finalize_refund(t, &utxos, 0, genesis, signature).map_err(|e| e.to_string())?;
    sign_keypath(&mut t, &utxos, 1, &key, genesis)?;
    Ok(serialize_hex(&t))
}

// ---- L to P: an early refund, if the maker agrees ----

/// Its nonce is held here and used once. A reload abandons it, and the maker will sign a fresh one.
#[wasm_bindgen]
pub struct EarlyRefundSession {
    started: Option<EarlyRefund>,
    key: Keypair,
    output: SwapOutput,
    maker_key: [u8; 33],
    genesis: BlockHash,
    tx: String,
    nonce: String,
}

#[wasm_bindgen]
impl EarlyRefundSession {
    #[wasm_bindgen(constructor)]
    pub fn new(args: &str) -> Result<EarlyRefundSession, String> {
        let a: RefundArgs = parse(args)?;
        let blinding = secret(&a.swap.blinding_key)?;
        let output = a.swap.output()?;
        let key = keypair_from(&arr(&a.taker_sk)?)?;
        let genesis = genesis(&a.genesis)?;
        let coin = secret_coin(&a.coin_tx, a.coin_vout, &blinding)?;
        let fee = secret_coin(&a.fee_tx, a.fee_vout, &blinding)?;
        let to = payout_address(&a.to_address)?;
        // No lock height, because this spend doesn't wait for one. The maker's share is for exactly these outputs.
        let (t, utxos) = build_swap_spend(&coin, &fee, &to, 0, Sequence::MAX)?;
        let tx = serialize_hex(&t);
        let started = EarlyRefund::start_with(&key, &output, t, utxos, genesis)?;
        let nonce = hex(&nonce_bytes(&started.nonce()));
        Ok(EarlyRefundSession { started: Some(started), key, output, maker_key: arr(&a.swap.maker_key)?, genesis, tx, nonce })
    }

    #[wasm_bindgen(getter)]
    pub fn tx(&self) -> String {
        self.tx.clone()
    }

    #[wasm_bindgen(getter)]
    pub fn nonce(&self) -> String {
        self.nonce.clone()
    }

    /// The finished refund, ready to send. A bad share from the maker is an error here, before anything is published.
    pub fn finish(&mut self, maker_nonce: &str, maker_share: &str) -> Result<String, String> {
        let started = self.started.take().ok_or("this session has already been used")?;
        let (mut t, utxos) = started.finish(
            &self.key,
            &self.output,
            &self.maker_key,
            &nonce_from(&unhex(maker_nonce)?).map_err(|e| e.to_string())?,
            share_from(&unhex(maker_share)?).map_err(|e| e.to_string())?,
        )?;
        sign_keypath(&mut t, &utxos, 1, &self.key, self.genesis)?;
        Ok(serialize_hex(&t))
    }
}

// ---- Nostr ----

fn keys(sk: &str) -> Res<Keys> {
    Ok(Keys::new(NostrSecret::from_hex(sk).map_err(|e| e.to_string())?))
}

fn pubkey(text: &str) -> Res<NostrKey> {
    NostrKey::from_hex(text).map_err(|e| e.to_string())
}

/// A throwaway identity. A taker has no reputation to keep, and a new key per swap links nothing.
#[wasm_bindgen]
pub fn new_nostr_key() -> Result<String, String> {
    let k = Keys::generate();
    Ok(json!({ "secret": k.secret_key().to_secret_hex(), "public": k.public_key().to_hex() }).to_string())
}

#[wasm_bindgen]
pub fn wrap_message(sk: &str, to: &str, id: &str, network: &str, body: &str, now: u64) -> Result<String, String> {
    let body: Body = parse(body)?;
    let envelope = Envelope { v: msg::VERSION, id: id.to_string(), network: network.to_string(), sent_at: now, body };
    let (event, rumor) = wrap::wrap(&keys(sk)?, &pubkey(to)?, &envelope, now).map_err(|e| format!("{e:?}"))?;
    Ok(json!({ "event": serde_json::from_str::<Value>(&event.as_json()).map_err(|e| e.to_string())?, "rumor_id": rumor })
        .to_string())
}

/// Open a message, checking every layer, the network and its age. `null` for anything that fails: anyone can send us anything.
#[wasm_bindgen]
pub fn unwrap_message(sk: &str, event: &str, network: &str, now: u64) -> Result<String, String> {
    let k = keys(sk)?;
    let Ok(event) = Event::from_json(event) else { return Ok("null".into()) };
    let Ok(got) = wrap::unwrap(&k, &event) else { return Ok("null".into()) };
    if check_envelope(&got.envelope, network, now).is_err() {
        return Ok("null".into());
    }
    Ok(json!({
        "sender": got.sender.to_hex(),
        "rumor_id": got.rumor_id,
        "id": got.envelope.id,
        "body": serde_json::to_value(&got.envelope.body).map_err(|e| e.to_string())?,
    })
    .to_string())
}

/// A Liquid transaction's id, which doesn't depend on hearing back from whoever it was sent to.
#[wasm_bindgen]
pub fn tx_id(hex: &str) -> Result<String, String> {
    Ok(tx(hex)?.txid().to_string())
}

/// A maker's offer, with its author, or `null` if it is unsigned, expired or for another network.
#[wasm_bindgen]
pub fn read_offer(event: &str, network: &str, now: u64) -> Result<String, String> {
    let Ok(event) = Event::from_json(event) else { return Ok("null".into()) };
    let Some(offer) = wrap::read_offer(&event, network, now) else { return Ok("null".into()) };
    let offer: Offer = offer;
    Ok(json!({ "maker": event.pubkey.to_hex(), "created_at": event.created_at.as_secs(), "offer": offer }).to_string())
}

#[derive(Deserialize)]
struct RulesArgs {
    network: String,
    usdt_asset: String,
    chain_id: u64,
    escrow: String,
    token: String,
    l2p_min_blocks: u32,
    l2p_max_blocks: u32,
    p2l_min_blocks: u32,
    p2l_max_blocks: u32,
    l2p_min_window_secs: u64,
    l2p_max_window_secs: u64,
    p2l_max_window_secs: u64,
    max_spread_bps: u32,
}

impl RulesArgs {
    fn rules(self) -> TakerRules {
        TakerRules {
            network: self.network,
            usdt_asset: self.usdt_asset,
            chain_id: self.chain_id,
            escrow: self.escrow.to_ascii_lowercase(),
            token: self.token.to_ascii_lowercase(),
            template_version: msg::TEMPLATE_VERSION,
            l2p_min_blocks: self.l2p_min_blocks,
            l2p_max_blocks: self.l2p_max_blocks,
            p2l_min_blocks: self.p2l_min_blocks,
            p2l_max_blocks: self.p2l_max_blocks,
            l2p_min_window_secs: self.l2p_min_window_secs,
            l2p_max_window_secs: self.l2p_max_window_secs,
            p2l_max_window_secs: self.p2l_max_window_secs,
            max_spread_bps: self.max_spread_bps,
        }
    }
}

fn pair(direction: &str) -> Res<Pair> {
    match direction {
        "L2P" => Ok(msg::L2P),
        "P2L" => Ok(msg::P2L),
        _ => Err("an unknown direction".into()),
    }
}

/// `""` if the quote is acceptable, or why it isn't: against the taker's own limits, and against `prices`, the maker's offer for
/// this direction, which it must not quote worse than.
#[wasm_bindgen]
pub fn quote_problem(rules: &str, request: &str, quote: &str, prices: &str, now: u64) -> Result<String, String> {
    let r: RulesArgs = parse(rules)?;
    let (request, quote, prices): (Request, Quote, Vec<PriceTier>) = (parse(request)?, parse(quote)?, parse(prices)?);
    let checked = check_quote(&r.rules(), &request, &quote, now).and_then(|()| check_quote_offered(&prices, &request, &quote));
    Ok(checked.err().map_or(String::new(), |e| format!("{e:?}")))
}

/// `""` if the terms are acceptable, or why they aren't. This is the last check before funding, with `tip` from our own chain view.
#[wasm_bindgen]
pub fn terms_problem(
    rules: &str,
    direction: &str,
    quote: &str,
    accept_rumor: &str,
    terms: &str,
    tip: u32,
) -> Result<String, String> {
    let r: RulesArgs = parse(rules)?;
    let (quote, terms): (Quote, MakerTerms) = (parse(quote)?, parse(terms)?);
    Ok(check_terms(&r.rules(), pair(direction)?, &quote, accept_rumor, &terms, tip).err().map_or(String::new(), |e| format!("{e:?}")))
}

// ---- Polygon ----
//
// The page sends these through the taker's own wallet, as `{to, data, value}`, and reads the chain with `eth_call`. The
// encoding is the shared code the maker signs with, so the two can't drift apart.

fn evm(text: &str) -> Res<EvmAddress> {
    EvmAddress::parse(text.trim())
}

fn amount(text: &str) -> Res<u128> {
    text.parse().map_err(|_| format!("bad amount {text:?}"))
}

fn data(bytes: &[u8]) -> String {
    format!("0x{}", to_hex(bytes))
}

/// What is wrong with a Polygon address to be paid at, or nothing. A mixed-case address must carry its checksum, and the
/// zero address would burn what it is sent.
#[wasm_bindgen]
pub fn polygon_address_problem(address: &str) -> String {
    match evm(address) {
        Err(_) if address.trim().len() == 42 && address.trim().starts_with("0x") => {
            "This address's checksum is wrong. Copy it again from your wallet.".into()
        }
        Err(_) => "This isn't a Polygon address.".into(),
        Ok(a) if a == EvmAddress::ZERO => "That is the zero address, which nobody can spend from.".into(),
        Ok(_) => String::new(),
    }
}

/// The checksummed form of an address.
#[wasm_bindgen]
pub fn checksummed(address: &str) -> Result<String, String> {
    Ok(evm(address)?.checksummed())
}

/// The escrow's id for a lock: by who made it, and the address it locks to.
#[wasm_bindgen]
pub fn lock_id(initiator: &str, lock_address: &str) -> Result<String, String> {
    Ok(format!("0x{}", hex(&id_of(&evm(initiator)?, &evm(lock_address)?))))
}

fn id(text: &str) -> Res<[u8; 32]> {
    arr(text.strip_prefix("0x").unwrap_or(text))
}

/// Calldata for `locks(id)`, which `parse_lock` reads.
#[wasm_bindgen]
pub fn locks_call(lock_id: &str) -> Result<String, String> {
    Ok(data(&liq2any_chain::evm::calldata("locks(bytes32)", &[liq2any_chain::evm::Word::Bytes32(id(lock_id)?)])))
}

/// A lock, as `locks(id)` returns it. Amounts are strings; `state` is none, open, claimed or refunded.
#[wasm_bindgen]
pub fn parse_lock(result: &str) -> Result<String, String> {
    let l = Lock::decode(&from_hex(result.strip_prefix("0x").unwrap_or(result))?)?;
    let state = match l.state {
        LockState::None => "none",
        LockState::Open => "open",
        LockState::Claimed => "claimed",
        LockState::Refunded => "refunded",
    };
    Ok(json!({
        "initiator": l.initiator.checksummed(),
        "deadline_time": l.deadline_time,
        "state": state,
        "long_leg": l.long_leg,
        "extended": l.extended,
        "recipient": l.recipient.checksummed(),
        "deadline_block": l.deadline_block,
        "lock_address": l.lock_address.checksummed(),
        "gas_drop": l.gas_drop.to_string(),
        "amount": l.amount.to_string(),
        "revealed": hex(&l.revealed),
    })
    .to_string())
}

/// Calldata for a token's `balanceOf`, `isBlocked` or `allowance`. Each returns one word.
#[wasm_bindgen]
pub fn token_call(what: &str, who: &str, spender: &str) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    let who = Word::Address(evm(who)?);
    Ok(data(&match what {
        "balance" => calldata("balanceOf(address)", &[who]),
        "blocked" => calldata("isBlocked(address)", &[who]),
        "allowance" => calldata("allowance(address,address)", &[who, Word::Address(evm(spender)?)]),
        _ => return Err(format!("unknown token call {what:?}")),
    }))
}

/// P→L: lock the taker's USDT0 to the point, for the maker, as a long leg with no gas drop.
#[wasm_bindgen]
pub fn build_lock_call(
    lock_address: &str,
    recipient: &str,
    amount_units: &str,
    deadline_time: u64,
    deadline_block: u64,
) -> Result<String, String> {
    Ok(data(&lock_call(
        &evm(lock_address)?,
        &evm(recipient)?,
        amount(amount_units)?,
        deadline_time,
        deadline_block,
        true,
        &EvmAddress::ZERO,
    )))
}

/// L→P: claim the maker's lock. **This carries the secret's value.** The caller simulates first, and sends only after that.
#[wasm_bindgen]
pub fn build_claim_call(lock_id: &str, revealed: &str) -> Result<String, String> {
    Ok(data(&claim_call(&id(lock_id)?, &arr(revealed)?)))
}

/// P→L: take back our lock after its deadlines. Anyone may send this, and it can only pay the initiator.
#[wasm_bindgen]
pub fn build_refund_call(lock_id: &str) -> Result<String, String> {
    Ok(data(&refund_call(&id(lock_id)?)))
}

/// Let the escrow take this much of the taker's USDT0, for its lock.
#[wasm_bindgen]
pub fn build_approve_call(spender: &str, amount_units: &str) -> Result<String, String> {
    Ok(data(&approve_call(&evm(spender)?, amount(amount_units)?)))
}

/// `transfer(to, amount)` on the token, for the test networks' faucet tab: a wallet that doesn't list the stand-in token can
/// still send it on, to a maker's address for instance.
#[wasm_bindgen]
pub fn build_transfer_call(to: &str, amount_units: &str) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    Ok(data(&calldata("transfer(address,uint256)", &[Word::Address(evm(to)?), Word::Uint(amount(amount_units)?)])))
}

/// Test networks only: the stand-in token's own faucet, which mints up to 1,000 to whoever calls it.
#[wasm_bindgen]
pub fn build_faucet_call(amount_units: &str) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    Ok(data(&calldata("faucet(uint256)", &[Word::Uint(amount(amount_units)?)])))
}

// ---- USDT0's bridge, from Polygon mainnet (docs/design.md section 6.3) ----
//
// The Polygon OFT's `quoteSend` and `send`, for one hop to another USDT0 chain: `SendParam` with the recipient as bytes32, no
// minimum below the amount (the OFT takes no fee, docs/assumptions.md section 1.4), and empty extraOptions, composeMsg and oftCmd,
// so the OFT's enforced options apply. The tuple is dynamic, so its three empty `bytes` follow its seven head words.

const QUOTE_SEND: &str = "quoteSend((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),bool)";
const OFT_SEND: &str = "send((uint32,bytes32,uint256,uint256,bytes,bytes,bytes),(uint256,uint256),address)";

fn abi_word(value: u128) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[16..].copy_from_slice(&value.to_be_bytes());
    w
}

fn address_word(a: &EvmAddress) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[12..].copy_from_slice(&a.0);
    w
}

fn one_hop_send_param(dst_eid: u32, to: &EvmAddress, amount: u128) -> Vec<u8> {
    let mut out = Vec::with_capacity(10 * 32);
    for w in [
        abi_word(u128::from(dst_eid)),
        address_word(to),
        abi_word(amount),
        abi_word(amount),
        abi_word(7 * 32),
        abi_word(8 * 32),
        abi_word(9 * 32),
        abi_word(0),
        abi_word(0),
        abi_word(0),
    ] {
        out.extend_from_slice(&w);
    }
    out
}

fn bridge_recipient(to: &str) -> Res<EvmAddress> {
    let to = evm(to)?;
    if to == EvmAddress::ZERO {
        return Err("the zero address".into());
    }
    Ok(to)
}

/// `quoteSend(sendParam, false)`: what the LayerZero fee is, in POL, for sending `amount_units` to `to` on chain `dst_eid`.
#[wasm_bindgen]
pub fn build_oft_quote_call(dst_eid: u32, to: &str, amount_units: &str) -> Result<String, String> {
    let mut out = liq2any_chain::evm::selector(QUOTE_SEND).to_vec();
    out.extend_from_slice(&abi_word(2 * 32));
    out.extend_from_slice(&abi_word(0));
    out.extend(one_hop_send_param(dst_eid, &bridge_recipient(to)?, amount(amount_units)?));
    Ok(data(&out))
}

/// `send(sendParam, (nativeFee, 0), refund)`, sent with `nativeFee` as its value. Any of the fee LayerZero doesn't use goes back
/// to `refund`, the sender.
#[wasm_bindgen]
pub fn build_oft_send_call(dst_eid: u32, to: &str, amount_units: &str, native_fee_wei: &str, refund: &str) -> Result<String, String> {
    let mut out = liq2any_chain::evm::selector(OFT_SEND).to_vec();
    out.extend_from_slice(&abi_word(4 * 32));
    out.extend_from_slice(&abi_word(amount(native_fee_wei)?));
    out.extend_from_slice(&abi_word(0));
    out.extend_from_slice(&address_word(&evm(refund)?));
    out.extend(one_hop_send_param(dst_eid, &bridge_recipient(to)?, amount(amount_units)?));
    Ok(data(&out))
}

// ---- Two hops, to the Legacy Mesh (Tron, Solana, TON), through Arbitrum's MultiHop Composer (design section 6.7) ----
//
// No peer joins the Polygon OFT to the Legacy Mesh, so hop 1 sends to the composer on Arbitrum with hop 2's `SendParam`,
// ABI-encoded, as the compose message; the composer sends it on through the mesh's Arbitrum adapter, paying with the native value
// hop 1 carried for the compose (docs/assumptions.md section 5.1; the composer's source on Sourcify, chain 42161). Recipients
// arrive here already as 32 bytes, made by the page from each chain's own address format.

const QUOTE_OFT: &str = "quoteOFT((uint32,bytes32,uint256,uint256,bytes,bytes,bytes))";
/// Arbitrum's EID, where the composer is.
const ARBITRUM_EID: u32 = 30110;
/// USDT0's MultiHop Composer there, pinned so no caller can point hop 1 anywhere else.
const COMPOSER: &str = "0x759BA420bF1ded1765F18C2DC3Fc57A1964A2Ad1";
/// Gas added to the Polygon OFT's enforced 100,000 for lzReceive and for lzCompose on Arbitrum, to 200,000 and 600,000: what the
/// two-hop sends from Polygon carried in LayerZero Scan's feed, 2026-11-30 (25 of them, all delivered).
const HOP1_RECEIVE_GAS: u128 = 100_000;
const HOP1_COMPOSE_GAS: u128 = 500_000;

fn bytes32(text: &str) -> Res<[u8; 32]> {
    let b = from_hex(text.trim())?;
    let w: [u8; 32] = b.try_into().map_err(|_| "a recipient must be 32 bytes".to_string())?;
    if w == [0u8; 32] {
        return Err("the zero recipient".into());
    }
    Ok(w)
}

fn padded(b: &[u8]) -> Vec<u8> {
    let mut out = abi_word(b.len() as u128).to_vec();
    out.extend_from_slice(b);
    out.resize(32 + b.len().div_ceil(32) * 32, 0);
    out
}

/// The tuple `SendParam`, encoded in place (a dynamic tuple, so a caller puts an offset to it in its own head).
fn send_param(dst_eid: u32, to: &[u8; 32], amount: u128, min: u128, options: &[u8], compose: &[u8]) -> Vec<u8> {
    let (options, compose) = (padded(options), padded(compose));
    let mut out = Vec::new();
    for w in [abi_word(u128::from(dst_eid)), *to, abi_word(amount), abi_word(min)] {
        out.extend_from_slice(&w);
    }
    let first = 7 * 32;
    out.extend_from_slice(&abi_word(first as u128));
    out.extend_from_slice(&abi_word((first + options.len()) as u128));
    out.extend_from_slice(&abi_word((first + options.len() + compose.len()) as u128));
    out.extend(options);
    out.extend(compose);
    out.extend_from_slice(&abi_word(0));
    out
}

/// Hop 2's `SendParam` from Arbitrum's adapter, with no minimum: the composer sets it to 0 and the amount to what arrived anyway.
fn hop2(dst_eid: u32, to: &str, amount: u128, options: &str) -> Res<Vec<u8>> {
    Ok(send_param(dst_eid, &bytes32(to)?, amount, 0, &from_hex(options.trim())?, &[]))
}

/// Hop 1's executor options: type 3, then lzReceive (worker 1, 17 bytes: type 1, gas) and lzCompose (worker 1, 35 bytes: type 3,
/// index 0, gas, value), the value being what hop 2 costs on Arbitrum, in ETH wei.
fn hop1_options(hop2_fee: u128) -> Vec<u8> {
    let mut out = vec![0, 3, 1, 0, 17, 1];
    out.extend_from_slice(&HOP1_RECEIVE_GAS.to_be_bytes());
    out.extend_from_slice(&[1, 0, 35, 3, 0, 0]);
    out.extend_from_slice(&HOP1_COMPOSE_GAS.to_be_bytes());
    out.extend_from_slice(&hop2_fee.to_be_bytes());
    out
}

/// Hop 1's `SendParam`: to the composer, the whole amount (the Polygon OFT takes nothing), hop 2 as the compose message.
fn hop1(dst_eid: u32, to: &str, amount: u128, options: &str, hop2_fee: u128) -> Res<Vec<u8>> {
    let mut compose = abi_word(32).to_vec();
    compose.extend(hop2(dst_eid, to, amount, options)?);
    Ok(send_param(ARBITRUM_EID, &address_word(&evm(COMPOSER)?), amount, amount, &hop1_options(hop2_fee), &compose))
}

// ---- Into Polygon through the Legacy Mesh: from Tron, Solana or TON to the composer, which sends on to Polygon through USDT0's
// Arbitrum OFT (its `lzCompose` routes a message from the mesh adapter to `OFT_MESH`). The compose message and hop 1's options are
// the same bytes on every source chain; each chain wraps them its own way. As in the sends seen on LayerZero Scan, 2026-12-01: hop 2
// is `(30109, wallet, amount, min, 0x0003, "", "")`, where the composer then sets the amount to what arrived and the minimum to 0.

/// Polygon's EID, where hop 2 lands.
const POLYGON_EID: u32 = 30109;
/// Hop 2's options in those sends: type 3 and nothing else (USDT0's enforced options apply).
const HOP2_IN_OPTIONS: [u8; 2] = [0, 3];

/// The compose message into Polygon: hop 2's `SendParam`, ABI-encoded as one tuple.
fn compose_in(wallet: &str, amount: u128, min: u128) -> Res<Vec<u8>> {
    let mut out = abi_word(32).to_vec();
    out.extend(send_param(POLYGON_EID, &address_word(&evm(wallet)?), amount, min, &HOP2_IN_OPTIONS, &[]));
    Ok(out)
}

/// Hop 1's `SendParam` from a mesh chain to the composer: `min` is what arrives on Arbitrum after the mesh's 0.03%.
fn hop1_in(wallet: &str, amount: u128, min: u128, hop2_fee: u128) -> Res<Vec<u8>> {
    Ok(send_param(ARBITRUM_EID, &address_word(&evm(COMPOSER)?), amount, min, &hop1_options(hop2_fee), &compose_in(wallet, amount, min)?))
}

/// The pieces a non-EVM chain wraps: `{"to": composer as 32 bytes, "options": hop 1's, "compose": the compose message}`, hex.
/// `extra_receive` adds lzReceive gas to hop 1's options, as Tron's and TON's sends of this kind did; Solana's carried only the
/// compose option (2026-12-01).
#[wasm_bindgen]
pub fn mesh_in_parts(wallet: &str, amount_units: &str, min_units: &str, hop2_fee_wei: &str, extra_receive: bool) -> Result<String, String> {
    let (units, min, fee) = (amount(amount_units)?, amount(min_units)?, amount(hop2_fee_wei)?);
    let mut options = hop1_options(fee);
    if !extra_receive {
        options.drain(2..2 + 3 + 17);
    }
    Ok(format!(
        r#"{{"to":"{}","options":"{}","compose":"{}"}}"#,
        data(&address_word(&evm(COMPOSER)?)),
        data(&options),
        data(&compose_in(wallet, units, min)?)
    ))
}

/// On a mesh chain's EVM-like OFT (Tron's), `quoteSend(hop1, false)`: both hops' fee in that chain's coin, its first word.
#[wasm_bindgen]
pub fn build_mesh_in_quote_call(wallet: &str, amount_units: &str, min_units: &str, hop2_fee_wei: &str) -> Result<String, String> {
    let mut out = liq2any_chain::evm::selector(QUOTE_SEND).to_vec();
    out.extend_from_slice(&abi_word(2 * 32));
    out.extend_from_slice(&abi_word(0));
    out.extend(hop1_in(wallet, amount(amount_units)?, amount(min_units)?, amount(hop2_fee_wei)?)?);
    Ok(data(&out))
}

/// There, `send(hop1, (nativeFee, 0), refund)`, sent with `nativeFee` as its value. `refund` is the sender's 20 bytes, as hex.
#[wasm_bindgen]
pub fn build_mesh_in_send_call(
    wallet: &str,
    amount_units: &str,
    min_units: &str,
    hop2_fee_wei: &str,
    native_fee: &str,
    refund: &str,
) -> Result<String, String> {
    let mut out = liq2any_chain::evm::selector(OFT_SEND).to_vec();
    out.extend_from_slice(&abi_word(4 * 32));
    out.extend_from_slice(&abi_word(amount(native_fee)?));
    out.extend_from_slice(&abi_word(0));
    out.extend_from_slice(&address_word(&evm(refund)?));
    out.extend(hop1_in(wallet, amount(amount_units)?, amount(min_units)?, amount(hop2_fee_wei)?)?);
    Ok(data(&out))
}

/// On Arbitrum's mesh adapter, `quoteSend(hop2, false)`: hop 2's fee in ETH wei, its first word. `options` is hop 2's own
/// executor options ("0x" for none; for Solana, the rent of a new token account).
#[wasm_bindgen]
pub fn build_mesh_quote_call(dst_eid: u32, to: &str, amount_units: &str, options: &str) -> Result<String, String> {
    let mut out = liq2any_chain::evm::selector(QUOTE_SEND).to_vec();
    out.extend_from_slice(&abi_word(2 * 32));
    out.extend_from_slice(&abi_word(0));
    out.extend(hop2(dst_eid, to, amount(amount_units)?, options)?);
    Ok(data(&out))
}

/// On the same adapter, `quoteOFT(hop2)`: (limit, fee details, receipt); what arrives is the receipt's second word, word 4.
#[wasm_bindgen]
pub fn build_mesh_oft_quote_call(dst_eid: u32, to: &str, amount_units: &str) -> Result<String, String> {
    let mut out = liq2any_chain::evm::selector(QUOTE_OFT).to_vec();
    out.extend_from_slice(&abi_word(32));
    out.extend(hop2(dst_eid, to, amount(amount_units)?, "0x")?);
    Ok(data(&out))
}

/// On the Polygon OFT, `quoteSend(hop1, false)`: both hops' fee in POL wei, hop 2's at `hop2_fee_wei` ETH.
#[wasm_bindgen]
pub fn build_two_hop_quote_call(dst_eid: u32, to: &str, amount_units: &str, options: &str, hop2_fee_wei: &str) -> Result<String, String> {
    let mut out = liq2any_chain::evm::selector(QUOTE_SEND).to_vec();
    out.extend_from_slice(&abi_word(2 * 32));
    out.extend_from_slice(&abi_word(0));
    out.extend(hop1(dst_eid, to, amount(amount_units)?, options, amount(hop2_fee_wei)?)?);
    Ok(data(&out))
}

/// `send(hop1, (nativeFee, 0), refund)`, sent with `nativeFee` as its value; what LayerZero doesn't use of it goes back to `refund`.
#[wasm_bindgen]
pub fn build_two_hop_send_call(
    dst_eid: u32,
    to: &str,
    amount_units: &str,
    options: &str,
    hop2_fee_wei: &str,
    native_fee_wei: &str,
    refund: &str,
) -> Result<String, String> {
    let mut out = liq2any_chain::evm::selector(OFT_SEND).to_vec();
    out.extend_from_slice(&abi_word(4 * 32));
    out.extend_from_slice(&abi_word(amount(native_fee_wei)?));
    out.extend_from_slice(&abi_word(0));
    out.extend_from_slice(&address_word(&evm(refund)?));
    out.extend(hop1(dst_eid, to, amount(amount_units)?, options, amount(hop2_fee_wei)?)?);
    Ok(data(&out))
}

/// The composer's and the adapter's one-argument calls: `credits(eid)` (what the mesh can pay out there), and, by a hop-1
/// message's guid, `failedMessages(guid)` (stored when hop 2 failed), `refund(guid)` (back to the sender on Polygon) and
/// `retry(guid)` (hop 2 again).
#[wasm_bindgen]
pub fn build_mesh_call(what: &str, arg: &str) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    let guid = || -> Res<Word> { Ok(Word::Bytes32(bytes32(arg)?)) };
    let (sig, word) = match what {
        "credits" => ("credits(uint32)", Word::Uint(u128::from(arg.parse::<u32>().map_err(|_| format!("bad eid {arg:?}"))?))),
        "failed" => ("failedMessages(bytes32)", guid()?),
        "refund" => ("refund(bytes32)", guid()?),
        "retry" => ("retry(bytes32)", guid()?),
        _ => return Err(format!("no mesh call {what:?}")),
    };
    Ok(data(&calldata(sig, &[word])))
}

// ---- EURC on Base: USDC swapped on Aerodrome Slipstream, as sol2base and eth2base do (design section 6.7) ----
// Both calls take a tuple of static fields, encoded in place. A tick spacing is a small positive int24, so it encodes as a uint.

/// `quoteExactInputSingle((tokenIn, tokenOut, amountIn, tickSpacing, 0))` on Aerodrome's QuoterV2, read with `eth_call`.
#[wasm_bindgen]
pub fn build_aero_quote_call(token_in: &str, token_out: &str, amount_units: &str, tick_spacing: u32) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    Ok(data(&calldata(
        "quoteExactInputSingle((address,address,uint256,int24,uint160))",
        &[
            Word::Address(evm(token_in)?),
            Word::Address(evm(token_out)?),
            Word::Uint(amount(amount_units)?),
            Word::Uint(u128::from(tick_spacing)),
            Word::Uint(0),
        ],
    )))
}

/// `exactInputSingle((tokenIn, tokenOut, tickSpacing, recipient, deadline, amountIn, amountOutMinimum, 0))` on Aerodrome's router.
#[wasm_bindgen]
pub fn build_aero_swap_call(
    token_in: &str,
    token_out: &str,
    tick_spacing: u32,
    recipient: &str,
    deadline: u64,
    amount_in: &str,
    min_out: &str,
) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    let recipient = evm(recipient)?;
    if recipient == EvmAddress::ZERO {
        return Err("the zero address".into());
    }
    Ok(data(&calldata(
        "exactInputSingle((address,address,int24,address,uint256,uint256,uint256,uint160))",
        &[
            Word::Address(evm(token_in)?),
            Word::Address(evm(token_out)?),
            Word::Uint(u128::from(tick_spacing)),
            Word::Address(recipient),
            Word::Uint(u128::from(deadline)),
            Word::Uint(amount(amount_in)?),
            Word::Uint(amount(min_out)?),
            Word::Uint(0),
        ],
    )))
}

// ---- EURC without custody (design section 6.7): USDT0 to USDC on Uniswap v3 on Polygon, Circle's CCTP V2 to Base with its
// forwarding hook, as eth2base and sol2base do, then a swap on Base. Polygon: SwapRouter02 and QuoterV2; their structs have no
// deadline. Each call is checked against cast.

/// `quoteExactInputSingle((tokenIn, tokenOut, amountIn, fee, 0))` on Uniswap's QuoterV2.
#[wasm_bindgen]
pub fn build_uni_quote_call(token_in: &str, token_out: &str, amount_units: &str, fee: u32) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    Ok(data(&calldata(
        "quoteExactInputSingle((address,address,uint256,uint24,uint160))",
        &[Word::Address(evm(token_in)?), Word::Address(evm(token_out)?), Word::Uint(amount(amount_units)?), Word::Uint(u128::from(fee)), Word::Uint(0)],
    )))
}

/// `exactInputSingle((tokenIn, tokenOut, fee, recipient, amountIn, amountOutMinimum, 0))` on SwapRouter02.
#[wasm_bindgen]
pub fn build_uni_swap_call(token_in: &str, token_out: &str, fee: u32, recipient: &str, amount_in: &str, min_out: &str) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    Ok(data(&calldata(
        "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))",
        &[
            Word::Address(evm(token_in)?),
            Word::Address(evm(token_out)?),
            Word::Uint(u128::from(fee)),
            Word::Address(evm(recipient)?),
            Word::Uint(amount(amount_in)?),
            Word::Uint(amount(min_out)?),
            Word::Uint(0),
        ],
    )))
}

/// `depositForBurnWithHook(amount, destinationDomain, mintRecipient, burnToken, 0, maxFee, minFinalityThreshold, hookData)` on
/// TokenMessengerV2. The hook is Circle's forwarding service's: 32 bytes, "cctp-forward", version 0, nothing more (eth2base).
#[wasm_bindgen]
pub fn build_cctp_burn_call(
    amount_units: &str,
    destination_domain: u32,
    mint_recipient: &str,
    burn_token: &str,
    max_fee: &str,
    min_finality: u32,
) -> Result<String, String> {
    let recipient = evm(mint_recipient)?;
    if recipient == EvmAddress::ZERO {
        return Err("the zero address".into());
    }
    let mut hook = [0u8; 32];
    hook[..12].copy_from_slice(b"cctp-forward");
    let mut out = liq2any_chain::evm::selector(
        "depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
    )
    .to_vec();
    for w in [
        abi_word(amount(amount_units)?),
        abi_word(u128::from(destination_domain)),
        address_word(&recipient),
        address_word(&evm(burn_token)?),
        [0u8; 32],
        abi_word(amount(max_fee)?),
        abi_word(u128::from(min_finality)),
        abi_word(8 * 32),
        abi_word(32),
        hook,
    ] {
        out.extend_from_slice(&w);
    }
    Ok(data(&out))
}

/// `permit(owner, spender, value, deadline, v, r, s)` from a 65-byte signature (r, s, v), for CoW Protocol to run before its
/// settlement, so the swap needs no approval transaction and no gas from the taker.
#[wasm_bindgen]
pub fn build_permit_call(owner: &str, spender: &str, value: &str, deadline: u64, signature: &str) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, from_hex, Word};
    let sig = from_hex(signature.trim())?;
    if sig.len() != 65 {
        return Err("a signature is 65 bytes".into());
    }
    let v = match sig[64] {
        0 | 1 => sig[64] + 27,
        x => x,
    };
    let (r, s): ([u8; 32], [u8; 32]) = (sig[..32].try_into().expect("32"), sig[32..64].try_into().expect("32"));
    Ok(data(&calldata(
        "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)",
        &[
            Word::Address(evm(owner)?),
            Word::Address(evm(spender)?),
            Word::Uint(amount(value)?),
            Word::Uint(u128::from(deadline)),
            Word::Uint(u128::from(v)),
            Word::Bytes32(r),
            Word::Bytes32(s),
        ],
    )))
}

// ---- Delivering a verified LayerZero message: EndpointV2's `lzReceive` has no caller check, so anyone may deliver a message its
// verifiers approved and its executor didn't (assumptions section 5.4). Checked 2026-12-01 against a delivered USDT0 message to
// Polygon: the executor passed Scan's origin, guid and payload as they are, with no extra data, and the endpoint's stored hash read
// zero once it was delivered.

fn nonce_of(text: &str) -> Res<u128> {
    text.trim().parse::<u64>().map(u128::from).map_err(|_| format!("bad nonce {text:?}"))
}

/// `inboundPayloadHash(receiver, srcEid, sender, nonce)` on the destination's endpoint: set when the message is verified, cleared
/// when it is delivered.
#[wasm_bindgen]
pub fn build_inbound_hash_call(receiver: &str, src_eid: u32, sender: &str, nonce: &str) -> Result<String, String> {
    use liq2any_chain::evm::{calldata, Word};
    Ok(data(&calldata(
        "inboundPayloadHash(address,uint32,bytes32,uint64)",
        &[Word::Address(evm(receiver)?), Word::Uint(u128::from(src_eid)), Word::Bytes32(bytes32(sender)?), Word::Uint(nonce_of(nonce)?)],
    )))
}

/// keccak-256 of guid ‖ message: what the endpoint stores for a verified message until it is delivered.
#[wasm_bindgen]
pub fn lz_payload_hash(guid: &str, message: &str) -> Result<String, String> {
    let mut b = bytes32(guid)?.to_vec();
    b.extend(from_hex(message.trim())?);
    Ok(data(&liq2any_chain::evm::keccak256(&b)))
}

/// `lzReceive((srcEid, sender, nonce), receiver, guid, message, "")`: delivers it, run by whoever sends it.
#[wasm_bindgen]
pub fn build_lz_receive_call(src_eid: u32, sender: &str, nonce: &str, receiver: &str, guid: &str, message: &str) -> Result<String, String> {
    let message = padded(&from_hex(message.trim())?);
    let mut out = liq2any_chain::evm::selector("lzReceive((uint32,bytes32,uint64),address,bytes32,bytes,bytes)").to_vec();
    for w in [abi_word(u128::from(src_eid)), bytes32(sender)?, abi_word(nonce_of(nonce)?), address_word(&evm(receiver)?), bytes32(guid)?] {
        out.extend_from_slice(&w);
    }
    let first = 7 * 32;
    out.extend_from_slice(&abi_word(first as u128));
    out.extend_from_slice(&abi_word((first + message.len()) as u128));
    out.extend(message);
    out.extend_from_slice(&abi_word(0));
    Ok(data(&out))
}

/// keccak-256 of a text's UTF-8 bytes, as 0x-hex: the hash CoW Protocol's order signs for its app data, computed here rather than
/// taken from CoW's quote.
#[wasm_bindgen]
pub fn keccak_text(text: &str) -> String {
    data(&liq2any_chain::evm::keccak256(text.as_bytes()))
}

// ---- Trades on Liquid: L-BTC against L-USDt in one transaction (docs/lbtc.md) ----
// The page keeps a one-time key for the taker's coins, reads Bitfinex's book through `BookFeed`, prices live with `trade_get`,
// builds and signs the trade with `build_trade`, and cancels with `build_trade_cancel`. What arrives, and any change, pays the
// taker's own address, so nothing stays on the one-time key.

/// A one-time key for a trade's coins: `{ secret, blinding, address }`, the address confidential. Kept like a swap's keys.
#[wasm_bindgen]
pub fn new_trade_key() -> Result<String, String> {
    let (key, blinding) = (random32()?, random32()?);
    let w = liq2any_chain::liquid::Wallet { key: keypair_from(&key)?, blinding: SecretKey::from_slice(&blinding).map_err(|e| e.to_string())? };
    Ok(json!({ "secret": hex(&key), "blinding": hex(&blinding), "address": w.address().to_string() }).to_string())
}

fn trade_side(side: &str) -> Res<msg::TradeSide> {
    match side {
        "buy" => Ok(msg::TradeSide::Buy),
        "sell" => Ok(msg::TradeSide::Sell),
        _ => Err(format!("a trade is \"buy\" or \"sell\", not {side:?}")),
    }
}

/// What the trade pays the taker, in base units, from Bitfinex's mid and the maker's spread: the same function the maker runs.
#[wasm_bindgen]
pub fn trade_get(side: &str, give: &str, mid: &str, spread_bps: u32) -> Result<String, String> {
    let n = |s: &str| s.parse::<u64>().map_err(|_| format!("{s:?} isn't a whole number"));
    liq2any_rfq::rules::trade_get(trade_side(side)?, n(give)?, n(mid)?, spread_bps).map(|g| g.to_string()).ok_or_else(|| "nothing to trade at that price".into())
}

/// A maker's trade offer from its event, or `null`: `{ maker, created_at, offer }`.
#[wasm_bindgen]
pub fn read_trade_offer(event: &str, network: &str, now: u64) -> Result<String, String> {
    let Ok(event) = Event::from_json(event) else { return Ok("null".into()) };
    let Some(offer) = wrap::read_trade_offer(&event, network, now) else { return Ok("null".into()) };
    Ok(json!({ "maker": event.pubkey.to_hex(), "created_at": event.created_at.as_secs(), "offer": offer }).to_string())
}

/// The taker's check of a maker's firm offer against its request: the reason it fails, or "".
#[wasm_bindgen]
pub fn check_trade_ready(prepare: &str, ready: &str, now: u64) -> Result<String, String> {
    let p: msg::TradePrepare = parse(prepare)?;
    let r: msg::TradeReady = parse(ready)?;
    Ok(liq2any_rfq::rules::check_trade_ready(&p, &r, now).err().map(|e| format!("{e:?}")).unwrap_or_default())
}

#[derive(Deserialize)]
struct ParentCoin {
    tx: String,
    vout: u32,
}

#[derive(Deserialize)]
struct TradeArgs {
    secret: String,
    blinding: String,
    /// The one-time key's coins, by their parent transactions.
    coins: Vec<ParentCoin>,
    /// The maker's coins as its firm offer gives them, and their parent transactions in the same order.
    maker_coins: Vec<msg::TradeCoin>,
    maker_parents: Vec<String>,
    maker_pay_to: String,
    maker_change_to: String,
    /// The taker's own address: what it gets, and its change, go there.
    to: String,
    side: String,
    give: String,
    get: String,
    fee: String,
    genesis: String,
}

fn one_time(secret_hex: &str, blinding_hex: &str) -> Res<liq2any_chain::liquid::Wallet> {
    Ok(liq2any_chain::liquid::Wallet { key: keypair_from(&arr(secret_hex)?)?, blinding: secret(blinding_hex)? })
}

/// The trade, built from a fresh seed and signed by the taker over everything: `{ tx, txid, seed, coins, signatures }`. The
/// maker gets the seed, the taker's coins with their secrets and the signatures, not the transaction, and builds the same one
/// (`trade::rebuild`). Each of the maker's coins must open with the secrets its offer gave, against the parent transaction read
/// from the chain, or nothing is built.
#[wasm_bindgen]
pub fn build_trade(args: &str) -> Result<String, String> {
    use liq2any_chain::trade::{build_secrets, explorer_blinders, named_coin, secrets_from_text, sign, Side, Terms};
    let a: TradeArgs = parse(args)?;
    let w = one_time(&a.secret, &a.blinding)?;
    let coins: Vec<SecretCoin> = a.coins.iter().map(|c| secret_coin(&c.tx, c.vout, &w.blinding)).collect::<Res<_>>()?;
    if a.maker_coins.len() != a.maker_parents.len() {
        return Err("one parent transaction is needed per maker's coin".into());
    }
    let mut maker_coins = vec![];
    for (c, parent) in a.maker_coins.iter().zip(&a.maker_parents) {
        let t = tx(parent)?;
        if t.txid().to_string() != c.txid {
            return Err("a maker's coin's parent isn't the transaction it names".into());
        }
        let secrets = secrets_from_text(&c.asset, c.value.0, &c.asset_bf, &c.value_bf)?;
        maker_coins.push(named_coin(&t, c.vout, secrets).map_err(|_| "a maker's coin doesn't open with the secrets it gave".to_string())?);
    }
    let n = |s: &str| s.parse::<u64>().map_err(|_| format!("{s:?} isn't a whole number"));
    let (give_asset, get_asset) = match trade_side(&a.side)? {
        msg::TradeSide::Buy => (usdt(), lbtc()),
        msg::TradeSide::Sell => (lbtc(), usdt()),
    };
    let terms = Terms { give_asset, give: n(&a.give)?, get_asset, get: n(&a.get)?, fee: n(&a.fee)? };
    let to = payout_address(&a.to)?;
    let taker = Side { coins: coins.clone(), pay_to: to.clone(), change_to: to };
    let maker = Side { coins: maker_coins, pay_to: payout_address(&a.maker_pay_to)?, change_to: payout_address(&a.maker_change_to)? };
    let seed = random32()?;
    let (mut t, utxos, secrets) = build_secrets(&terms, &taker, &maker, &seed)?;
    // The taker's own outputs, for an explorer link that shows them in the clear: the page has no key to the taker's address.
    let blinders = explorer_blinders(&t, &secrets, &taker.pay_to.script_pubkey());
    let mine: Vec<OutPoint> = coins.iter().map(|c| c.coin.outpoint).collect();
    let script = w.address().script_pubkey();
    sign(&mut t, &utxos, &mine, |s| (*s == script).then_some(w.key), genesis(&a.genesis)?)?;
    let shown: Vec<msg::TradeCoin> = coins
        .iter()
        .map(|c| msg::TradeCoin {
            txid: c.coin.outpoint.txid.to_string(),
            vout: c.coin.outpoint.vout,
            asset: c.secrets.asset.to_string(),
            value: msg::Units(c.secrets.value),
            asset_bf: c.secrets.asset_bf.to_string(),
            value_bf: c.secrets.value_bf.to_string(),
        })
        .collect();
    let signatures: Vec<String> = t.input[..coins.len()].iter().map(|i| i.witness.script_witness.iter().next().map(hex).unwrap_or_default()).collect();
    Ok(json!({ "tx": serialize_hex(&t), "txid": t.txid().to_string(), "seed": hex(&seed), "coins": shown, "signatures": signatures, "blinders": blinders }).to_string())
}

#[derive(Deserialize)]
struct CancelArgs {
    secret: String,
    blinding: String,
    coins: Vec<ParentCoin>,
    to: String,
    genesis: String,
}

/// The cancel: every coin of the one-time key, paid to the taker's own address, with the fee from its L-BTC at Liquid's floor of
/// 0.1 sat per discount vbyte of this very transaction (`trade::refund`). It spends what the trade spends, so once a node has it the
/// trade can't go, and the other way round. Also how the coins come back if no trade is made. `{ tx, txid }`, or `{ need }`: the
/// sats of L-BTC to send to the one-time address first, when it holds too little to pay the fee.
#[wasm_bindgen]
pub fn build_trade_cancel(args: &str) -> Result<String, String> {
    use liq2any_chain::trade::{explorer_blinders, refund, refund_fee_needed};
    let a: CancelArgs = parse(args)?;
    let w = one_time(&a.secret, &a.blinding)?;
    let coins: Vec<SecretCoin> = a.coins.iter().map(|c| secret_coin(&c.tx, c.vout, &w.blinding)).collect::<Res<_>>()?;
    let to = payout_address(&a.to)?;
    let script = w.address().script_pubkey();
    let key_for = |s: &simplicityhl::elements::Script| (*s == script).then_some(w.key);
    let g = genesis(&a.genesis)?;
    match refund(&coins, &to, key_for, g) {
        Ok((t, secrets)) => Ok(json!({ "tx": serialize_hex(&t), "txid": t.txid().to_string(), "blinders": explorer_blinders(&t, &secrets, &to.script_pubkey()) }).to_string()),
        Err(e) if e.contains("for its fee") => Ok(json!({ "need": refund_fee_needed(&coins, &to, &key_for, g)?.to_string() }).to_string()),
        Err(e) => Err(e),
    }
}

/// Bitfinex's book for the page, as the maker keeps it (`liq2any_rfq::book::Feed`): the page opens the WebSocket, passes every
/// message and a tick with its clock in milliseconds, and does what comes back (`{"send": text}` or `{"reconnect": true}`).
#[wasm_bindgen]
pub struct BookFeed(liq2any_rfq::book::Feed);

#[wasm_bindgen]
impl BookFeed {
    #[wasm_bindgen(constructor)]
    pub fn new() -> BookFeed {
        BookFeed(liq2any_rfq::book::Feed::new(Default::default()))
    }

    /// A new connection: the messages to send first, as a JSON list.
    pub fn opened(&mut self, local: f64) -> String {
        json!(self.0.opened(local as u64)).to_string()
    }

    fn todo(d: Option<liq2any_rfq::book::Do>) -> String {
        match d {
            Some(liq2any_rfq::book::Do::Send(text)) => json!({ "send": text }).to_string(),
            Some(liq2any_rfq::book::Do::Reconnect) => json!({ "reconnect": true }).to_string(),
            None => "null".into(),
        }
    }

    pub fn text(&mut self, local: f64, text: &str) -> String {
        Self::todo(self.0.on_text(local as u64, text))
    }

    pub fn tick(&mut self, local: f64) -> String {
        Self::todo(self.0.on_tick(local as u64))
    }

    /// The book now, if live: `{ at, mid, bid, ask }` in base units (L-USDt per BTC) with Bitfinex's time, or `null`.
    /// What a trade of `give` makes now, from the live book walked for its size (`rules::trade_quote`): `{ at, price, rate, get }`,
    /// base units, `rate` being the price with the spread, or `null` if the book isn't live or can't fill it.
    pub fn quote(&self, side: &str, give: &str, spread_bps: u32, local: f64) -> Result<String, String> {
        let local = local as u64;
        let side = trade_side(side)?;
        let give = give.parse::<u64>().map_err(|_| format!("{give:?} isn't a whole number"))?;
        let (Some(top), Some(at)) = (self.0.live(local), self.0.bitfinex_now(local)) else { return Ok("null".into()) };
        let Some((price, get)) = liq2any_rfq::rules::trade_quote(side, give, top, spread_bps) else { return Ok("null".into()) };
        let bps = u128::from(spread_bps);
        let rate = u128::from(price) * if side == msg::TradeSide::Buy { 10_000 + bps } else { 10_000 - bps } / 10_000;
        Ok(json!({ "at": at, "price": price.to_string(), "rate": rate.to_string(), "get": get.to_string() }).to_string())
    }

    pub fn live(&self, local: f64) -> String {
        let local = local as u64;
        let (Some(top), Some(at)) = (self.0.live(local), self.0.bitfinex_now(local)) else { return "null".into() };
        let Some(mid) = top.mid() else { return "null".into() };
        json!({ "at": at, "mid": mid.to_string(), "bid": top.bids[0].0.to_string(), "ask": top.asks[0].0.to_string() }).to_string()
    }
}

impl Default for BookFeed {
    fn default() -> Self {
        Self::new()
    }
}
