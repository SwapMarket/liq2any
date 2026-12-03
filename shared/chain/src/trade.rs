//! One Liquid transaction trading one asset for another between a taker and a maker, with no lock and no secret: it confirms whole
//! or not at all (docs/lbtc.md section 3). The taker builds it and signs first; the maker checks what it can see, signs last and
//! broadcasts. No input signals RBF, so a taker's cancel and the trade can't replace each other: the first a node sees wins.
//!
//! Inputs are the taker's coins, then the maker's. Outputs are, in order: the maker's payment, the taker's payment, the taker's
//! change, the maker's change in each asset, and the explicit L-BTC fee, which the maker pays (the user's decision). Every output
//! but the fee is blinded; the last blinded one balances the blinding factors, which is why the builder needs the maker's inputs'
//! secrets, which the maker gives with its quote.

use simplicityhl::elements::confidential::{
    Asset, AssetBlindingFactor, Value, ValueBlindingFactor,
};
use simplicityhl::elements::secp256k1_zkp::{Keypair, Secp256k1, SecretKey};
use simplicityhl::elements::{
    Address, AssetId, BlockHash, LockTime, OutPoint, Sequence, Transaction, TxOut, TxOutSecrets,
};

use crate::liquid::{input, lbtc, sign_keypath, verify_keypath, SecretCoin};

type Res<T> = Result<T, String>;
/// What a side gets back, per asset.
type Change = Vec<(AssetId, u64)>;

/// What both sides agreed: the taker gives `give` of `give_asset` and gets `get` of `get_asset`. The maker pays the fee.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Terms {
    pub give_asset: AssetId,
    pub give: u64,
    pub get_asset: AssetId,
    pub get: u64,
    pub fee: u64,
}

/// One side: its coins (with their secrets) and where it is paid and takes change, both confidential addresses.
#[derive(Clone, Debug)]
pub struct Side {
    pub coins: Vec<SecretCoin>,
    pub pay_to: Address,
    pub change_to: Address,
}

/// The fee for a trade of this shape, at 0.2 sat per discount vbyte, as the wallet's payments are sized.
pub fn trade_fee(inputs: usize, blinded_outputs: usize) -> u64 {
    (60 + 60 * inputs as u64 + 80 * blinded_outputs as u64) / 5
}

fn total(coins: &[SecretCoin], asset: AssetId) -> Res<u64> {
    coins
        .iter()
        .filter(|c| c.secrets.asset == asset)
        .try_fold(0u64, |s, c| s.checked_add(c.secrets.value))
        .ok_or_else(|| "amount overflow".into())
}

fn left(have: u64, owe: u64, who: &str, what: AssetId) -> Res<u64> {
    have.checked_sub(owe)
        .ok_or_else(|| format!("the {who}'s coins hold {have} of {what}, short of {owe}"))
}

/// What the taker gets back, per asset: its coins less what it gives. It may bring a little L-BTC beside what it gives, for a
/// cancel's fee should it need one, which comes back whole. Fails if its coins don't cover what it gives, or hold another asset.
fn taker_change(terms: &Terms, taker: &Side) -> Res<Change> {
    if let Some(c) = taker
        .coins
        .iter()
        .find(|c| c.secrets.asset != terms.give_asset && c.secrets.asset != lbtc())
    {
        return Err(format!(
            "the taker's coin {} isn't of the asset it gives",
            c.coin.outpoint
        ));
    }
    let mut change = vec![(
        terms.give_asset,
        left(
            total(&taker.coins, terms.give_asset)?,
            terms.give,
            "taker",
            terms.give_asset,
        )?,
    )];
    if terms.give_asset != lbtc() {
        change.push((lbtc(), total(&taker.coins, lbtc())?));
    }
    Ok(change.into_iter().filter(|(_, v)| *v > 0).collect())
}

/// What the maker gets back, per asset: its coins less what it pays and the fee, which is its own. Needs only the maker's side, so
/// the maker never learns what else the taker holds. Fails if its coins don't cover that, or hold an asset with no part in it.
fn maker_change(terms: &Terms, maker: &Side) -> Res<Change> {
    let assets: Vec<AssetId> = if terms.get_asset == lbtc() {
        vec![lbtc()]
    } else {
        vec![terms.get_asset, lbtc()]
    };
    if let Some(c) = maker
        .coins
        .iter()
        .find(|c| !assets.contains(&c.secrets.asset))
    {
        return Err(format!(
            "the maker's coin {} has no part in this trade",
            c.coin.outpoint
        ));
    }
    let mut change = vec![];
    for a in assets {
        let owe = if a == terms.get_asset { terms.get } else { 0 }
            + if a == lbtc() { terms.fee } else { 0 };
        change.push((a, left(total(&maker.coins, a)?, owe, "maker", a)?));
    }
    Ok(change.into_iter().filter(|(_, v)| *v > 0).collect())
}

/// [`build_from`] with a fresh random seed.
pub fn build(terms: &Terms, taker: &Side, maker: &Side) -> Res<(Transaction, Vec<TxOut>)> {
    let mut seed = [0u8; 32];
    getrandom::getrandom(&mut seed).map_err(|e| e.to_string())?;
    build_from(terms, taker, maker, &seed)
}

/// The unsigned trade, every output blinded but the fee, every input not signalling RBF. Also the outputs every input spends,
/// in order, which signing needs. Every blinding factor, nonce and proof comes from `seed` alone, so the same seed and sides
/// give the same bytes: the taker sends the maker the seed and its signatures rather than the transaction, whose range proofs
/// would not fit in a Nostr message (docs/lbtc.md).
pub fn build_from(terms: &Terms, taker: &Side, maker: &Side, seed: &[u8; 32]) -> Res<(Transaction, Vec<TxOut>)> {
    build_secrets(terms, taker, maker, seed).map(|(tx, utxos, _)| (tx, utxos))
}

/// [`build_from`], with each blinded output's secrets, in output order: what the taker's page shows its own outputs with.
///
/// `terms.fee` is the most the maker will pay. The fee paid is Liquid's floor for this very transaction once signed, 0.1 sat per
/// discount vbyte (the user's decision, 2026-12-02): built once, measured with every input's signature in place, and built again
/// from the same seed with that fee. The page and the maker do the same, so they agree on the bytes.
pub fn build_secrets(terms: &Terms, taker: &Side, maker: &Side, seed: &[u8; 32]) -> Res<(Transaction, Vec<TxOut>, Vec<TxOutSecrets>)> {
    let mut fee = terms.fee;
    // Twice is enough: the fee changes no size, unless the maker's L-BTC change comes or goes with it.
    for _ in 0..3 {
        let built = build_at(&Terms { fee, ..terms.clone() }, taker, maker, seed)?;
        let floor = signed_floor(&built.0);
        if floor > terms.fee {
            return Err(format!("the trade's fee would be {floor} sats, more than the maker's {}", terms.fee));
        }
        if floor == fee {
            return Ok(built);
        }
        fee = floor;
    }
    Err("the trade's fee doesn't settle".into())
}

/// The fee at Liquid's floor for this transaction once every input is signed: each a key-path Schnorr signature of 65 bytes
/// (with its sighash type), whatever it signs, so stand-ins of that size give the size exactly.
pub fn signed_floor(tx: &Transaction) -> u64 {
    let mut t = tx.clone();
    for i in &mut t.input {
        i.witness.script_witness = simplicityhl::elements::Witness::from_slice(&[vec![0u8; 65]]);
    }
    floor_fee(&t)
}

/// The trade at exactly `terms.fee`.
fn build_at(terms: &Terms, taker: &Side, maker: &Side, seed: &[u8; 32]) -> Res<(Transaction, Vec<TxOut>, Vec<TxOutSecrets>)> {
    if terms.give_asset == terms.get_asset || terms.give == 0 || terms.get == 0 {
        return Err("a trade gives one asset for another, both more than zero".into());
    }
    if taker.coins.is_empty() || maker.coins.is_empty() {
        return Err("both sides must bring coins".into());
    }
    let (taker_change, maker_change) = (taker_change(terms, taker)?, maker_change(terms, maker)?);
    let mut payments: Vec<(AssetId, u64, &Address)> = vec![
        (terms.give_asset, terms.give, &maker.pay_to),
        (terms.get_asset, terms.get, &taker.pay_to),
    ];
    payments.extend(taker_change.iter().map(|(a, v)| (*a, *v, &taker.change_to)));
    payments.extend(maker_change.iter().map(|(a, v)| (*a, *v, &maker.change_to)));

    let coins: Vec<&SecretCoin> = taker.coins.iter().chain(maker.coins.iter()).collect();
    let spent: Vec<TxOutSecrets> = coins.iter().map(|c| c.secrets).collect();
    let utxos: Vec<TxOut> = coins.iter().map(|c| c.coin.out.clone()).collect();
    let secp = Secp256k1::new();
    let mut rng = <rand_chacha::ChaCha20Rng as rand::SeedableRng>::from_seed(*seed);
    let (last, rest) = payments.split_last().ok_or("nothing to pay")?;
    let mut output = vec![];
    let mut secrets = vec![];
    for (asset, amount, address) in rest {
        if address.blinding_pubkey.is_none() {
            return Err(format!("{address} isn't a confidential address"));
        }
        let (out, abf, vbf, _) =
            TxOut::new_not_last_confidential(&mut rng, &secp, *amount, address, *asset, &spent)
                .map_err(|e| e.to_string())?;
        output.push(out);
        secrets.push(TxOutSecrets::new(*asset, abf, *amount, vbf));
    }
    let refs: Vec<&TxOutSecrets> = secrets.iter().collect();
    let blinder = last
        .2
        .blinding_pubkey
        .ok_or_else(|| format!("{} isn't a confidential address", last.2))?;
    let (out, abf, vbf, _) = TxOut::new_last_confidential(
        &mut rng,
        &secp,
        last.1,
        last.0,
        last.2.script_pubkey(),
        blinder,
        &spent,
        &refs,
    )
    .map_err(|e| e.to_string())?;
    output.push(out);
    secrets.push(TxOutSecrets::new(last.0, abf, last.1, vbf));
    output.push(TxOut::new_fee(terms.fee, lbtc()));
    let tx = Transaction {
        version: 2,
        lock_time: LockTime::ZERO,
        input: coins
            .iter()
            .map(|c| input(c.coin.outpoint, Sequence::MAX))
            .collect(),
        output,
    };
    Ok((tx, utxos, secrets))
}

/// What a block explorer needs to show these outputs in the clear: for each output paying `script`, its value, asset, value
/// blinder and asset blinder, as Esplora's `#blinded=` link takes them. `secrets` are the blinded outputs' in order, as the
/// builders return them. Anyone with the link can read those outputs, and no others.
pub fn explorer_blinders(tx: &Transaction, secrets: &[TxOutSecrets], script: &simplicityhl::elements::Script) -> String {
    tx.output
        .iter()
        .zip(secrets)
        .filter(|(o, _)| o.script_pubkey == *script)
        .map(|(_, s)| format!("{},{},{},{}", s.value, s.asset, s.value_bf, s.asset_bf))
        .collect::<Vec<_>>()
        .join(",")
}

/// Signs the inputs spending these outpoints, each over the whole transaction (`SIGHASH_ALL`), with the key `key_for` gives for
/// its script. Other inputs are left as they are.
pub fn sign(
    tx: &mut Transaction,
    utxos: &[TxOut],
    mine: &[OutPoint],
    key_for: impl Fn(&simplicityhl::elements::Script) -> Option<Keypair>,
    genesis: BlockHash,
) -> Res<()> {
    for i in 0..tx.input.len() {
        if mine.contains(&tx.input[i].previous_output) {
            let key = key_for(&utxos[i].script_pubkey).ok_or("no key for a coin being spent")?;
            sign_keypath(tx, utxos, i, &key, genesis)?;
        }
    }
    Ok(())
}

/// Every input not in `mine` carries a valid signature for this exact transaction: the maker checks this before it signs, or a
/// taker's garbage would get the maker's coins committed to a trade no node takes (audit C-1, 2026-12-03).
pub fn check_signed(tx: &Transaction, utxos: &[TxOut], mine: &[OutPoint], genesis: BlockHash) -> Res<()> {
    if utxos.len() != tx.input.len() {
        return Err("a spent output is needed per input".into());
    }
    for (i, input) in tx.input.iter().enumerate() {
        if !mine.contains(&input.previous_output) {
            verify_keypath(tx, utxos, i, genesis)?;
        }
    }
    Ok(())
}

/// The trade as the taker signed it, from what it sent: the seed it built from, and one signature per coin of its own, in order.
/// Built again here, it must be the transaction whose id the taker named, or it isn't the one the signatures are for.
pub fn rebuild(terms: &Terms, taker: &Side, maker: &Side, seed: &[u8; 32], signatures: &[Vec<u8>], txid: &str) -> Res<(Transaction, Vec<TxOut>)> {
    let (mut tx, utxos) = build_from(terms, taker, maker, seed)?;
    if signatures.len() != taker.coins.len() || signatures.iter().any(|s| s.len() != 64 && s.len() != 65) {
        return Err("one signature is needed per coin of the taker".into());
    }
    for (input, sig) in tx.input.iter_mut().zip(signatures) {
        input.witness.script_witness = simplicityhl::elements::Witness::from_slice(&[sig]);
    }
    if tx.txid().to_string() != txid {
        return Err("built from what the taker sent, the trade isn't the one it named".into());
    }
    Ok((tx, utxos))
}

/// The fee for a refund of this shape at Liquid's relay floor, 0.1 sat per discount vbyte (docs/lbtc.md section 6), measured on
/// the transaction itself: `discount_vsize` is what Liquid's nodes charge on.
fn floor_fee(tx: &Transaction) -> u64 {
    (tx.discount_vsize() as u64).div_ceil(10)
}

/// Every coin, signed by `key_for`, back to `to`: each asset's total in one blinded output, L-BTC less `fee` (left out when that is
/// nothing), and the fee, explicit, last.
fn refund_tx(
    coins: &[SecretCoin],
    to: &Address,
    key_for: &impl Fn(&simplicityhl::elements::Script) -> Option<Keypair>,
    genesis: BlockHash,
    fee: u64,
) -> Res<(Transaction, Vec<TxOutSecrets>)> {
    if to.blinding_pubkey.is_none() {
        return Err(format!("{to} isn't a confidential address"));
    }
    let mut assets: Vec<AssetId> = vec![];
    for c in coins {
        if !assets.contains(&c.secrets.asset) {
            assets.push(c.secrets.asset);
        }
    }
    // L-BTC last, so a refund of L-USDt alone is one blinded output.
    assets.sort_by_key(|a| *a == lbtc());
    let mut pays = vec![];
    for a in assets {
        let owe = if a == lbtc() { fee } else { 0 };
        let amount = left(total(coins, a)?, owe, "taker", a)?;
        if amount > 0 {
            pays.push((a, amount));
        }
    }
    if !coins.iter().any(|c| c.secrets.asset == lbtc()) && fee > 0 {
        return Err("no L-BTC to pay the refund's fee".into());
    }
    let spent: Vec<TxOutSecrets> = coins.iter().map(|c| c.secrets).collect();
    let utxos: Vec<TxOut> = coins.iter().map(|c| c.coin.out.clone()).collect();
    let secp = Secp256k1::new();
    let mut rng = rand::rngs::OsRng;
    let (last, rest) = pays.split_last().ok_or("nothing is left to refund after the fee")?;
    let mut output = vec![];
    let mut secrets = vec![];
    for (asset, amount) in rest {
        let (out, abf, vbf, _) = TxOut::new_not_last_confidential(&mut rng, &secp, *amount, to, *asset, &spent).map_err(|e| e.to_string())?;
        output.push(out);
        secrets.push(TxOutSecrets::new(*asset, abf, *amount, vbf));
    }
    let refs: Vec<&TxOutSecrets> = secrets.iter().collect();
    let blinder = to.blinding_pubkey.ok_or("not confidential")?;
    let (out, abf, vbf, _) = TxOut::new_last_confidential(&mut rng, &secp, last.1, last.0, to.script_pubkey(), blinder, &spent, &refs).map_err(|e| e.to_string())?;
    output.push(out);
    secrets.push(TxOutSecrets::new(last.0, abf, last.1, vbf));
    output.push(TxOut::new_fee(fee, lbtc()));
    let mut tx = Transaction {
        version: 2,
        lock_time: LockTime::ZERO,
        input: coins.iter().map(|c| input(c.coin.outpoint, Sequence::MAX)).collect(),
        output,
    };
    let all: Vec<OutPoint> = coins.iter().map(|c| c.coin.outpoint).collect();
    sign(&mut tx, &utxos, &all, key_for, genesis)?;
    Ok((tx, secrets))
}

/// The taker's refund: every coin at its one-time address back to its own, so it spends whatever the trade would and stops it. The
/// fee is Liquid's floor for this very transaction, from its L-BTC: with change if there is L-BTC beyond the fee, all of it as the
/// fee if it covers the smaller shape without change, else refused with the sats it needs.
/// With each blinded output's secrets, in order, as [`explorer_blinders`] takes them.
pub fn refund(coins: &[SecretCoin], to: &Address, key_for: impl Fn(&simplicityhl::elements::Script) -> Option<Keypair>, genesis: BlockHash) -> Res<(Transaction, Vec<TxOutSecrets>)> {
    let have = total(coins, lbtc())?;
    // Measured with a fee of 1 sat: the shape, so the size, is the same at any fee that leaves change.
    if have > 1 {
        let with = floor_fee(&refund_tx(coins, to, &key_for, genesis, 1)?.0);
        if have > with {
            return refund_tx(coins, to, &key_for, genesis, with);
        }
    }
    if have > 0 && coins.iter().any(|c| c.secrets.asset != lbtc()) {
        let without = floor_fee(&refund_tx(coins, to, &key_for, genesis, have)?.0);
        if have >= without {
            return refund_tx(coins, to, &key_for, genesis, have);
        }
    }
    Err(format!("the refund needs at least {} sats of L-BTC for its fee", refund_fee_needed(coins, to, &key_for, genesis)?))
}

/// What to ask for when these coins hold no L-BTC to pay a refund's fee: the fee of the refund with one more coin, of L-BTC, at the
/// same address. Built and measured with a stand-in for that coin: an input weighs the same whatever coin it spends.
pub fn refund_fee_needed(coins: &[SecretCoin], to: &Address, key_for: &impl Fn(&simplicityhl::elements::Script) -> Option<Keypair>, genesis: BlockHash) -> Res<u64> {
    let script = coins.first().ok_or("no coins")?.coin.out.script_pubkey.clone();
    let stand_in = SecretCoin {
        coin: crate::liquid::Coin {
            outpoint: OutPoint::new(simplicityhl::elements::Txid::from_byte_array([0xfe; 32]), 0),
            out: TxOut { asset: Asset::Explicit(lbtc()), value: Value::Explicit(1_000_000), nonce: Default::default(), script_pubkey: script, witness: Default::default() },
            height: None,
        },
        secrets: TxOutSecrets::new(lbtc(), AssetBlindingFactor::zero(), 1_000_000, ValueBlindingFactor::zero()),
    };
    let mut with: Vec<SecretCoin> = coins.iter().filter(|c| c.secrets.asset != lbtc()).cloned().collect();
    with.extend(coins.iter().filter(|c| c.secrets.asset == lbtc()).cloned());
    with.push(stand_in);
    Ok(floor_fee(&refund_tx(&with, to, key_for, genesis, 1)?.0))
}

/// A coin's secrets as messages carry them: the asset and blinding factors as hex, as their `Display` writes them.
pub fn secrets_from_text(asset: &str, value: u64, asset_bf: &str, value_bf: &str) -> Res<TxOutSecrets> {
    use std::str::FromStr;
    Ok(TxOutSecrets::new(
        AssetId::from_str(asset).map_err(|e| e.to_string())?,
        AssetBlindingFactor::from_str(asset_bf).map_err(|e| e.to_string())?,
        value,
        ValueBlindingFactor::from_str(value_bf).map_err(|e| e.to_string())?,
    ))
}

/// A coin named by its parent transaction and its secrets, which must open it: how either side reads the other's coins.
pub fn named_coin(parent: &Transaction, vout: u32, secrets: TxOutSecrets) -> Res<SecretCoin> {
    let out = parent.output.get(vout as usize).ok_or("a coin named an output that isn't there")?.clone();
    if !secrets_open(&out, &secrets) {
        return Err("a coin doesn't open with the secrets given for it".into());
    }
    Ok(SecretCoin { coin: crate::liquid::Coin { outpoint: OutPoint::new(parent.txid(), vout), out, height: None }, secrets })
}

/// Whether these secrets open this output's commitments: what a taker checks of the coins a maker names in its quote, since a
/// trade built from false secrets wouldn't balance. Explicit outputs must match as they are.
pub fn secrets_open(out: &TxOut, s: &TxOutSecrets) -> bool {
    let secp = Secp256k1::new();
    match (out.asset, out.value) {
        (Asset::Explicit(a), Value::Explicit(v)) => {
            a == s.asset
                && v == s.value
                && s.asset_bf == AssetBlindingFactor::zero()
                && s.value_bf == ValueBlindingFactor::zero()
        }
        (Asset::Confidential(gen), Value::Confidential(_)) => {
            let asset = Asset::new_confidential(&secp, s.asset, s.asset_bf);
            let value = Value::new_confidential(&secp, s.value, gen, s.value_bf);
            asset == Asset::Confidential(gen) && value == out.value
        }
        _ => false,
    }
}

/// The maker's check of a taker-signed trade, before it signs: everything it can see and needs. Its inputs are exactly the coins
/// it quoted, each once; nothing signals RBF; its payment and change outputs, unblinded with its key, hold exactly what the terms
/// give it; the fee is the agreed one, explicit, last; nothing else pays its addresses. The taker's outputs it can't read and
/// needn't: the transaction balances, so nothing leaves the maker's coins but through the outputs checked here.
pub fn maker_check(
    tx: &Transaction,
    terms: &Terms,
    maker: &Side,
    maker_blinding: &[SecretKey],
) -> Res<()> {
    if tx.version != 2 || tx.lock_time != LockTime::ZERO {
        return Err("the trade's version or lock time isn't the agreed one".into());
    }
    if tx.input.iter().any(|i| i.sequence != Sequence::MAX) {
        return Err("an input signals RBF or a lock".into());
    }
    let mine: Vec<OutPoint> = maker.coins.iter().map(|c| c.coin.outpoint).collect();
    let spent_mine: Vec<OutPoint> = tx
        .input
        .iter()
        .map(|i| i.previous_output)
        .filter(|o| mine.contains(o))
        .collect();
    if spent_mine.len() != mine.len()
        || mine
            .iter()
            .any(|o| spent_mine.iter().filter(|s| *s == o).count() != 1)
    {
        return Err("the trade doesn't spend exactly the maker's quoted coins, once each".into());
    }
    // The fee: explicit, last, the only one, no more than the maker offered to pay, and no less than Liquid's floor for this
    // transaction, so it relays. It is ours, so what we get back is less by it.
    let out = tx.output.last().ok_or("no outputs")?;
    let paid = match (out.asset, out.value) {
        (Asset::Explicit(a), Value::Explicit(v)) if out.is_fee() && a == lbtc() => v,
        _ => return Err("the fee isn't explicit L-BTC, last".into()),
    };
    if tx.output.iter().filter(|o| o.is_fee()).count() != 1 || paid > terms.fee || paid < signed_floor(tx) {
        return Err(format!("the fee of {paid} sats isn't between Liquid's floor and the {} offered", terms.fee));
    }
    let terms = &Terms { fee: paid, ..terms.clone() };
    let maker_change = maker_change(terms, maker)?;
    let mut want: Vec<(AssetId, u64)> = vec![(terms.give_asset, terms.give)];
    want.extend(maker_change);
    let scripts = [
        maker.pay_to.script_pubkey(),
        maker.change_to.script_pubkey(),
    ];
    let mut got = vec![];
    for out in tx
        .output
        .iter()
        .filter(|o| scripts.contains(&o.script_pubkey))
    {
        // The maker's payment and change may be at addresses with different blinding keys: each is tried.
        let s = maker_blinding
            .iter()
            .find_map(|k| out.unblind(&Secp256k1::new(), *k).ok())
            .ok_or_else(|| "an output to the maker can't be read with its keys".to_string())?;
        got.push((s.asset, s.value));
    }
    if tx.output.first().map(|o| o.script_pubkey.clone()) != Some(maker.pay_to.script_pubkey()) {
        return Err("the maker's payment isn't the first output".into());
    }
    want.sort();
    got.sort();
    if want != got {
        return Err(format!("the maker's outputs hold {got:?}, not {want:?}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::liquid::{Coin, Wallet};
    use simplicityhl::elements::Txid;
    use std::str::FromStr;

    fn wallet(seed: u8) -> Wallet {
        Wallet {
            key: crate::liquid::keypair_from(&[seed; 32]).unwrap(),
            blinding: SecretKey::from_slice(&[seed.wrapping_add(100); 32]).unwrap(),
        }
    }
    fn usd() -> AssetId {
        AssetId::from_str(&"07".repeat(32)).unwrap()
    }
    // An explicit coin at this wallet's script: enough to build and check (the node test covers blinded ones).
    fn coin(w: &Wallet, n: u8, asset: AssetId, value: u64) -> SecretCoin {
        let out = TxOut {
            asset: Asset::Explicit(asset),
            value: Value::Explicit(value),
            nonce: Default::default(),
            script_pubkey: w.address().script_pubkey(),
            witness: Default::default(),
        };
        SecretCoin {
            coin: Coin {
                outpoint: OutPoint::new(Txid::from_byte_array([n; 32]), 0),
                out,
                height: Some(1),
            },
            secrets: TxOutSecrets::new(
                asset,
                AssetBlindingFactor::zero(),
                value,
                ValueBlindingFactor::zero(),
            ),
        }
    }
    fn sides() -> (Terms, Side, Side, Wallet, Wallet) {
        let (t, m) = (wallet(1), wallet(2));
        // The taker gives 1,000 USDt for 1,600,000 sats of L-BTC; the maker's coins cover that and the fee.
        let terms = Terms {
            give_asset: usd(),
            give: 1_000_000_000,
            get_asset: lbtc(),
            get: 1_600_000,
            fee: 60,
        };
        let taker = Side {
            coins: vec![coin(&t, 1, usd(), 1_200_000_000)],
            pay_to: t.address(),
            change_to: t.address(),
        };
        let maker = Side {
            coins: vec![coin(&m, 2, lbtc(), 2_000_000)],
            pay_to: m.address(),
            change_to: m.address(),
        };
        (terms, taker, maker, t, m)
    }

    #[test]
    fn a_trade_pays_each_side_and_the_maker_accepts_it() {
        let (terms, taker, maker, _, m) = sides();
        let (tx, utxos) = build(&terms, &taker, &maker).unwrap();
        assert_eq!(utxos.len(), 2);
        // The maker's payment, the taker's, the taker's USDt change, the maker's L-BTC change, the fee.
        assert_eq!(tx.output.len(), 5);
        assert!(tx.input.iter().all(|i| i.sequence == Sequence::MAX));
        maker_check(&tx, &terms, &maker, &[m.blinding]).unwrap();
        // What the taker gets, read with its own key.
        let got = tx.output[1]
            .unblind(&Secp256k1::new(), wallet(1).blinding)
            .unwrap();
        assert_eq!((got.asset, got.value), (lbtc(), 1_600_000));
    }

    #[test]
    fn the_maker_refuses_any_change_to_what_it_sees() {
        let (terms, taker, maker, t, m) = sides();
        let (tx, _) = build(&terms, &taker, &maker).unwrap();
        // Paid less than quoted.
        let less = build(
            &Terms {
                give: terms.give - 1,
                ..terms.clone()
            },
            &taker,
            &maker,
        )
        .unwrap()
        .0;
        assert!(maker_check(&less, &terms, &maker, &[m.blinding]).is_err());
        // A higher fee than offered, taken from the maker's change; or one below Liquid's floor, which wouldn't relay.
        let at = |fee| build_at(&Terms { fee, ..terms.clone() }, &taker, &maker, &[1; 32]).unwrap().0;
        assert!(maker_check(&at(terms.fee + 1), &terms, &maker, &[m.blinding]).is_err());
        let floor = signed_floor(&tx);
        assert!(maker_check(&at(floor - 1), &terms, &maker, &[m.blinding]).is_err());
        assert!(maker_check(&at(floor), &terms, &maker, &[m.blinding]).is_ok(), "the floor itself");
        // Its payment sent to the taker's address instead.
        let stolen = build(
            &terms,
            &taker,
            &Side {
                pay_to: t.address(),
                ..maker.clone()
            },
        )
        .unwrap()
        .0;
        assert!(maker_check(&stolen, &terms, &maker, &[m.blinding]).is_err());
        // An input signalling RBF.
        let mut rbf = tx.clone();
        rbf.input[0].sequence = Sequence::ENABLE_RBF_NO_LOCKTIME;
        assert!(maker_check(&rbf, &terms, &maker, &[m.blinding]).is_err());
        // One of its coins left out, or spent twice.
        let mut fewer = tx.clone();
        fewer.input.pop();
        assert!(maker_check(&fewer, &terms, &maker, &[m.blinding]).is_err());
        let mut twice = tx.clone();
        twice.input.push(twice.input[1].clone());
        assert!(maker_check(&twice, &terms, &maker, &[m.blinding]).is_err());
        // A lock time, or a second fee output.
        let mut locked = tx.clone();
        locked.lock_time = LockTime::from_height(100).unwrap();
        assert!(maker_check(&locked, &terms, &maker, &[m.blinding]).is_err());
        let mut fees = tx.clone();
        fees.output.insert(0, TxOut::new_fee(1, lbtc()));
        assert!(maker_check(&fees, &terms, &maker, &[m.blinding]).is_err());
    }

    #[test]
    fn coins_that_dont_cover_a_side_or_dont_belong_are_refused() {
        let (terms, taker, maker, t, m) = sides();
        let short = Side {
            coins: vec![coin(&t, 1, usd(), terms.give - 1)],
            ..taker.clone()
        };
        assert!(build(&terms, &short, &maker).unwrap_err().contains("short"));
        // The fee is the maker's: L-BTC for exactly the payment, with nothing for the fee, isn't enough.
        let exact = Side {
            coins: vec![coin(&m, 2, lbtc(), terms.get)],
            ..maker.clone()
        };
        assert!(build(&terms, &taker, &exact).unwrap_err().contains("short"));
        // A third asset has no part in the trade.
        let other = AssetId::from_str(&"09".repeat(32)).unwrap();
        let stray = Side {
            coins: vec![coin(&t, 1, usd(), terms.give), coin(&t, 3, other, 5)],
            ..taker.clone()
        };
        assert!(build(&terms, &stray, &maker).is_err());
        // L-BTC beside the USDt, for a cancel's fee, comes back as the taker's change.
        let float = Side {
            coins: vec![coin(&t, 1, usd(), terms.give), coin(&t, 3, lbtc(), 100)],
            ..taker.clone()
        };
        let (tx, _) = build(&terms, &float, &maker).unwrap();
        maker_check(&tx, &terms, &maker, &[m.blinding]).unwrap();
        let back: Vec<_> = tx
            .output
            .iter()
            .filter(|o| o.script_pubkey == t.address().script_pubkey())
            .filter_map(|o| o.unblind(&Secp256k1::new(), t.blinding).ok())
            .map(|s| (s.asset, s.value))
            .collect();
        assert!(back.contains(&(lbtc(), 100)), "{back:?}");
        assert!(build(
            &Terms {
                get_asset: usd(),
                ..terms.clone()
            },
            &taker,
            &maker
        )
        .is_err());
        assert!(build(
            &terms,
            &Side {
                coins: vec![],
                ..taker.clone()
            },
            &maker
        )
        .is_err());
        // An address that isn't confidential.
        let plain = Address::p2tr(
            &Secp256k1::new(),
            t.key.x_only_public_key().0,
            None,
            None,
            crate::liquid::network().params,
        );
        assert!(build(
            &terms,
            &Side {
                pay_to: plain,
                ..taker.clone()
            },
            &maker
        )
        .is_err());
    }

    #[test]
    fn a_maker_selling_usdt_pays_the_fee_from_an_lbtc_coin() {
        let (t, m) = (wallet(1), wallet(2));
        let terms = Terms {
            give_asset: lbtc(),
            give: 1_600_000,
            get_asset: usd(),
            get: 990_000_000,
            fee: 70,
        };
        let taker = Side {
            coins: vec![coin(&t, 1, lbtc(), 1_600_000)],
            pay_to: t.address(),
            change_to: t.address(),
        };
        let maker = Side {
            coins: vec![coin(&m, 2, usd(), 2_000_000_000), coin(&m, 3, lbtc(), 1000)],
            pay_to: m.address(),
            change_to: m.address(),
        };
        let (tx, _) = build(&terms, &taker, &maker).unwrap();
        maker_check(&tx, &terms, &maker, &[m.blinding]).unwrap();
        // No L-BTC coin for the fee: refused.
        let no_fee = Side {
            coins: vec![coin(&m, 2, usd(), 2_000_000_000)],
            ..maker
        };
        assert!(build(&terms, &taker, &no_fee).is_err());
    }

    #[test]
    fn signing_covers_only_ones_own_inputs_and_secrets_must_open_the_coin() {
        let (terms, taker, maker, t, _) = sides();
        let (mut tx, utxos) = build(&terms, &taker, &maker).unwrap();
        let genesis = BlockHash::from_str(&"00".repeat(32)).unwrap();
        sign(
            &mut tx,
            &utxos,
            &[taker.coins[0].coin.outpoint],
            |s| (*s == t.address().script_pubkey()).then_some(t.key),
            genesis,
        )
        .unwrap();
        assert!(!tx.input[0].witness.script_witness.is_empty());
        assert!(
            tx.input[1].witness.script_witness.is_empty(),
            "the maker's input stays unsigned"
        );
        assert!(sign(
            &mut tx,
            &utxos,
            &[maker.coins[0].coin.outpoint],
            |_| None,
            genesis
        )
        .is_err());
        let c = &maker.coins[0];
        assert!(secrets_open(&c.coin.out, &c.secrets));
        assert!(!secrets_open(
            &c.coin.out,
            &TxOutSecrets {
                value: c.secrets.value + 1,
                ..c.secrets
            }
        ));
    }
    #[test]
    fn a_seed_gives_the_same_trade_and_the_maker_rebuilds_what_the_taker_signed() {
        let (terms, taker, maker, t, m) = sides();
        let seed = [9u8; 32];
        let (a, utxos) = build_from(&terms, &taker, &maker, &seed).unwrap();
        let (b, _) = build_from(&terms, &taker, &maker, &seed).unwrap();
        assert_eq!(simplicityhl::elements::encode::serialize(&a), simplicityhl::elements::encode::serialize(&b), "proofs and all");
        assert_ne!(a.txid(), build_from(&terms, &taker, &maker, &[8u8; 32]).unwrap().0.txid());
        // The taker signs; it sends the seed, its signature and the txid.
        let mut signed = a.clone();
        let genesis = BlockHash::from_str(&"00".repeat(32)).unwrap();
        sign(&mut signed, &utxos, &[taker.coins[0].coin.outpoint], |s| (*s == t.address().script_pubkey()).then_some(t.key), genesis).unwrap();
        let sigs: Vec<Vec<u8>> = vec![signed.input[0].witness.script_witness[0].to_vec()];
        let txid = signed.txid().to_string();
        let (again, _) = rebuild(&terms, &taker, &maker, &seed, &sigs, &txid).unwrap();
        assert_eq!(again, signed, "the maker has the very transaction the taker signed");
        maker_check(&again, &terms, &maker, &[m.blinding]).unwrap();
        // Anything else: another seed, another price, a missing signature, or a txid that isn't this one.
        assert!(rebuild(&terms, &taker, &maker, &[8u8; 32], &sigs, &txid).is_err());
        assert!(rebuild(&Terms { get: terms.get - 1, ..terms.clone() }, &taker, &maker, &seed, &sigs, &txid).is_err());
        assert!(rebuild(&terms, &taker, &maker, &seed, &[], &txid).is_err());
        assert!(rebuild(&terms, &taker, &maker, &seed, &[vec![0; 10]], &txid).is_err());
        // A coin named with secrets that don't open it.
        let parent = Transaction { version: 2, lock_time: LockTime::ZERO, input: vec![], output: vec![maker.coins[0].coin.out.clone()] };
        assert!(named_coin(&parent, 0, maker.coins[0].secrets).is_ok());
        assert!(named_coin(&parent, 0, TxOutSecrets { value: 1, ..maker.coins[0].secrets }).is_err());
        assert!(named_coin(&parent, 1, maker.coins[0].secrets).is_err());
    }
    #[test]
    fn a_trade_pays_exactly_liquids_floor_for_itself_once_signed() {
        let (terms, taker, maker, t, _) = sides();
        let (mut tx, utxos) = build(&terms, &taker, &maker).unwrap();
        let fee = match tx.output.last().unwrap().value { Value::Explicit(v) => v, _ => panic!() };
        // Signed for real by both sides: the fee is 0.1 sat per discount vbyte of the transaction that goes out, rounded up.
        let genesis = BlockHash::from_str(&"00".repeat(32)).unwrap();
        let m = wallet(2);
        sign(&mut tx, &utxos, &[taker.coins[0].coin.outpoint, maker.coins[0].coin.outpoint], |s| {
            if *s == t.address().script_pubkey() { Some(t.key) } else if *s == m.address().script_pubkey() { Some(m.key) } else { None }
        }, genesis).unwrap();
        assert_eq!(fee, (tx.discount_vsize() as u64).div_ceil(10));
        assert!(fee < terms.fee, "below the most offered: {fee}");
        // An offer too small for the floor: refused, not built underpaying.
        assert!(build(&Terms { fee: fee - 1, ..terms.clone() }, &taker, &maker).unwrap_err().contains("more than the maker's"));
    }

    #[test]
    fn a_refund_pays_liquids_floor_on_its_own_discount_vsize_and_says_what_it_needs() {
        let (_, _, _, t, _) = sides();
        let genesis = BlockHash::from_str(&"00".repeat(32)).unwrap();
        let key = |s: &simplicityhl::elements::Script| (*s == t.address().script_pubkey()).then_some(t.key);
        let me = wallet(9).address();
        let fee_of = |tx: &Transaction| match tx.output.last().unwrap().value { Value::Explicit(v) => v, _ => panic!() };
        let floor = |tx: &Transaction| (tx.discount_vsize() as u64).div_ceil(10);
        // L-USDt alone: refused, naming the sats it needs, measured on the refund it would be.
        let usdt = vec![coin(&t, 1, usd(), 1_000_000_000)];
        let need = refund_fee_needed(&usdt, &me, &key, genesis).unwrap();
        assert!((20..=80).contains(&need), "{need} sats");
        assert!(refund(&usdt, &me, key, genesis).unwrap_err().contains(&format!("at least {need} sats")));
        // Exactly that much L-BTC: all of it is the fee, and it covers this smaller refund, one output and the fee.
        let exact = vec![usdt[0].clone(), coin(&t, 2, lbtc(), need)];
        let tx = refund(&exact, &me, key, genesis).unwrap().0;
        assert_eq!((tx.output.len(), fee_of(&tx)), (2, need));
        assert!(fee_of(&tx) >= floor(&tx));
        // More: the fee is the floor of this very transaction, and the rest comes back.
        let more = vec![usdt[0].clone(), coin(&t, 2, lbtc(), 1_000)];
        let (tx, secrets) = refund(&more, &me, key, genesis).unwrap();
        assert_eq!(tx.output.len(), 3);
        assert_eq!(fee_of(&tx), floor(&tx), "0.1 sat per discount vbyte, rounded up");
        assert!(fee_of(&tx) <= need, "never more than was asked for");
        let back: u64 = tx.output.iter().filter(|o| !o.is_fee()).map(|o| o.unblind(&Secp256k1::new(), wallet(9).blinding).unwrap()).filter(|s| s.asset == lbtc()).map(|s| s.value).sum();
        assert_eq!(back, 1_000 - fee_of(&tx));
        // The explorer's link shows these outputs, both the taker's, and their amounts are the ones paid.
        let shown = explorer_blinders(&tx, &secrets, &me.script_pubkey());
        assert_eq!(shown.split(',').count(), 8, "{shown}");
        assert!(shown.starts_with("1000000000,") && shown.contains(&format!(",{},", 1_000 - fee_of(&tx))));
        // L-BTC alone, as a seller's: its fee from itself.
        let lbtc_only = vec![coin(&t, 3, lbtc(), 20_000)];
        let tx = refund(&lbtc_only, &me, key, genesis).unwrap().0;
        assert_eq!(fee_of(&tx), floor(&tx));
        // Too little even for the smaller shape.
        assert!(refund(&[usdt[0].clone(), coin(&t, 2, lbtc(), need / 2)], &me, key, genesis).is_err());
    }
}
