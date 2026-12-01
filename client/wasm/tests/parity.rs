//! The browser's Polygon calls against an encoder that isn't ours: Foundry's `cast`, and the escrow's own `idOf` through
//! `cast keccak`. The page calls the maker's shared code, so this checks that the arguments reach it in the right places.
//! Skipped, saying so, where `cast` isn't installed.

use std::process::Command;

use liq2any_client_wasm::*;

const ESCROW: &str = "0xD1C669097D4EDb41B5A5b3541aFB5c22b7Bd6f6F";
const MAKER: &str = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const TAKER: &str = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const ID: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";

fn cast(args: &[&str]) -> Option<String> {
    let out = Command::new("cast").args(args).output().ok()?;
    assert!(out.status.success(), "cast {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// A lock point from a known secret, and its address as the escrow sees it.
fn point() -> (String, String) {
    let secrets: serde_json::Value = serde_json::from_str(&new_swap_secrets().unwrap()).unwrap();
    let point = secrets["lock_point"].as_str().unwrap().to_string();
    let address = secrets["lock_address"].as_str().unwrap().to_string();
    assert_eq!(lock_address(&point).unwrap(), address, "the same address, however it is asked for");
    (point, address)
}

#[test]
fn calls_match_cast() {
    let Some(_) = cast(&["--version"]) else {
        println!("skipped: no cast on the PATH");
        return;
    };
    let (_, address) = point();
    let lock = build_lock_call(&address, MAKER, "25000000", 1_800_000_000, 54_000_000).unwrap();
    let want = cast(&[
        "calldata",
        "lock(address,address,uint128,uint64,uint64,bool,address)",
        &address,
        MAKER,
        "25000000",
        "1800000000",
        "54000000",
        "true",
        "0x0000000000000000000000000000000000000000",
    ])
    .unwrap();
    assert_eq!(lock, want, "a P→L lock: a long leg, with no gas drop");

    let revealed = "22".repeat(32);
    let claim = build_claim_call(ID, &revealed).unwrap();
    assert_eq!(claim, cast(&["calldata", "claim(bytes32,bytes32)", ID, &format!("0x{revealed}")]).unwrap());
    assert_eq!(build_refund_call(ID).unwrap(), cast(&["calldata", "refund(bytes32)", ID]).unwrap());
    let approve = build_approve_call(ESCROW, "340282366920938463463374607431768211455").unwrap();
    let want = cast(&["calldata", "approve(address,uint256)", ESCROW, "340282366920938463463374607431768211455"]).unwrap();
    assert_eq!(approve, want);
    assert_eq!(locks_call(ID).unwrap(), cast(&["calldata", "locks(bytes32)", ID]).unwrap());
    assert_eq!(token_call("balance", TAKER, "").unwrap(), cast(&["calldata", "balanceOf(address)", TAKER]).unwrap());
    assert_eq!(token_call("blocked", TAKER, "").unwrap(), cast(&["calldata", "isBlocked(address)", TAKER]).unwrap());
    let allowance = cast(&["calldata", "allowance(address,address)", TAKER, ESCROW]).unwrap();
    assert_eq!(token_call("allowance", TAKER, ESCROW).unwrap(), allowance);
    assert!(token_call("transfer", TAKER, "").is_err(), "only the reads the page needs");
    assert_eq!(build_faucet_call("100000000").unwrap(), cast(&["calldata", "faucet(uint256)", "100000000"]).unwrap());
    let transfer = cast(&["calldata", "transfer(address,uint256)", MAKER, "100000000"]).unwrap();
    assert_eq!(build_transfer_call(MAKER, "100000000").unwrap(), transfer);
    assert!(build_transfer_call("0x00", "1").is_err(), "a short address is refused");

    // idOf(initiator, lockAddress) = keccak256(abi.encode(initiator, lockAddress)).
    let encoded = cast(&["abi-encode", "f(address,address)", MAKER, &address]).unwrap();
    assert_eq!(lock_id(MAKER, &address).unwrap(), cast(&["keccak", &encoded]).unwrap());
}

#[test]
fn a_lock_reads_back() {
    // Eleven words, as `locks(id)` returns them, for an open short-leg lock with a gas drop.
    let (_, address) = point();
    let word = |hex: &str| format!("{hex:0>64}");
    let address_word = |a: &str| word(&a[2..].to_lowercase());
    let result = format!(
        "0x{}{}{}{}{}{}{}{}{}{}{}",
        address_word(MAKER),
        word("6b49d200"), // 1,800,000,000
        word("1"),
        word("0"),
        word("0"),
        address_word(TAKER),
        word("337f980"), // 54,000,000
        address_word(&address),
        word("38d7ea4c68000"), // 0.001 POL
        word("17d7840"),       // 25,000,000
        "33".repeat(32),
    );
    let lock: serde_json::Value = serde_json::from_str(&parse_lock(&result).unwrap()).unwrap();
    assert_eq!(lock["initiator"], MAKER);
    assert_eq!(lock["recipient"], TAKER);
    assert_eq!(lock["lock_address"], address.as_str());
    assert_eq!(lock["state"], "open");
    assert_eq!(lock["long_leg"], false);
    assert_eq!(lock["deadline_time"], 1_800_000_000u64);
    assert_eq!(lock["deadline_block"], 54_000_000u64);
    assert_eq!(lock["amount"], "25000000");
    assert_eq!(lock["gas_drop"], "1000000000000000");
    assert_eq!(lock["revealed"], "33".repeat(32));
    assert!(parse_lock("0x00").is_err(), "a short answer is refused, not read as zeros");
}

#[test]
fn polygon_addresses_are_checked() {
    assert_eq!(polygon_address_problem(TAKER), "");
    assert_eq!(polygon_address_problem(&format!(" {TAKER}\n")), "", "spaces around a pasted address don't matter");
    assert_eq!(polygon_address_problem(&TAKER.to_lowercase()), "", "all lower case has no checksum to check");
    let mut bad = TAKER.to_string();
    bad.replace_range(41..42, "c");
    assert!(polygon_address_problem(&bad).contains("checksum"), "{bad}");
    assert_eq!(polygon_address_problem("0x0000000000000000000000000000000000000000"), "That is the zero address, which nobody can spend from.");
    assert_eq!(polygon_address_problem("tlq1qq"), "This isn't a Polygon address.");
    assert_eq!(checksummed(&TAKER.to_lowercase()).unwrap(), TAKER);
}

/// L→P without a wallet: the claim key's address, and a transaction it signs, byte for byte as `cast` makes them from the same key.
#[test]
fn claim_key_signs_as_cast_does() {
    let Some(_) = cast(&["--version"]) else {
        println!("skipped: no cast on the PATH");
        return;
    };
    let made: serde_json::Value = serde_json::from_str(&new_claim_key().unwrap()).unwrap();
    let key = format!("0x{}", made["claim_key"].as_str().unwrap());
    let address = made["claim_address"].as_str().unwrap();
    assert_eq!(cast(&["wallet", "address", "--private-key", &key]).unwrap(), address);

    let revealed = "22".repeat(32);
    let claim = build_claim_call(ID, &revealed).unwrap();
    let args = serde_json::json!({
        "key": key, "chain_id": 137, "nonce": 0, "max_priority_fee_per_gas": "30000000000", "max_fee_per_gas": "400000000000",
        "gas": 150000, "to": ESCROW, "value": "0", "data": claim,
    });
    let raw = sign_polygon_tx(&args.to_string()).unwrap();
    let want = cast(&[
        "mktx", "--private-key", &key, "--chain", "137", "--nonce", "0", "--gas-limit", "150000", "--gas-price", "400000000000",
        "--priority-gas-price", "30000000000", "--value", "0", ESCROW, &claim,
    ])
    .unwrap();
    assert_eq!(raw, want, "the claim, signed");
    // A sweep: value and no data.
    let args = serde_json::json!({
        "key": key, "chain_id": 137, "nonce": 1, "max_priority_fee_per_gas": "30000000000", "max_fee_per_gas": "400000000000",
        "gas": 21000, "to": TAKER, "value": "123456789012345678", "data": "0x",
    });
    let want = cast(&[
        "mktx", "--private-key", &key, "--chain", "137", "--nonce", "1", "--gas-limit", "21000", "--gas-price", "400000000000",
        "--priority-gas-price", "30000000000", "--value", "123456789012345678", TAKER,
    ])
    .unwrap();
    assert_eq!(sign_polygon_tx(&args.to_string()).unwrap(), want, "the sweep, signed");
    assert!(sign_polygon_tx(&args.to_string().replace("123456789012345678", "-1")).is_err(), "no negative amounts");
    assert!(sign_polygon_tx(&args.to_string().replace(&key, "0x00")).is_err(), "no short key");
}

/// USDT0's bridge, one hop and two: every call as `cast` encodes it from the same values, with the compose message `abi.encode`d
/// as the composer decodes it, and hop 1's options as LayerZero's type-3 encoding (assumptions section 5.1, design section 6.7).
#[test]
fn bridge_calls_match_cast() {
    let Some(_) = cast(&["--version"]) else {
        println!("skipped: no cast on the PATH");
        return;
    };
    const SP: &str = "(uint32,bytes32,uint256,uint256,bytes,bytes,bytes)";
    let composer32 = "0x000000000000000000000000759ba420bf1ded1765f18c2dc3fc57a1964a2ad1";
    let taker32 = format!("0x000000000000000000000000{}", TAKER[2..].to_lowercase());
    let tron = "0x000000000000000000000000d1e4c5ee29e2b2a0ab2a6a0f1a4f5c9e52b1a2a3";
    let rent = "0x00030100210100000000000000000000000000000000000000000000000000000000001f1df0";

    // One hop: as before, now checked.
    let p = format!("(30110,{taker32},1000000,1000000,0x,0x,0x)");
    assert_eq!(build_oft_quote_call(30110, TAKER, "1000000").unwrap(), cast(&["calldata", &format!("quoteSend({SP},bool)"), &p, "false"]).unwrap());
    let send_sig = format!("send({SP},(uint256,uint256),address)");
    let want = cast(&["calldata", &send_sig, &p, "(7,0)", TAKER]).unwrap();
    assert_eq!(build_oft_send_call(30110, TAKER, "1000000", "7", TAKER).unwrap(), want);

    // Hop 2 alone, on the mesh adapter.
    for (to, opts) in [(tron, "0x"), (tron, rent)] {
        let p2 = format!("(30420,{to},1000000000,0,{opts},0x,0x)");
        assert_eq!(build_mesh_quote_call(30420, to, "1000000000", opts).unwrap(), cast(&["calldata", &format!("quoteSend({SP},bool)"), &p2, "false"]).unwrap());
    }
    let p2 = format!("(30420,{tron},1000000000,0,0x,0x,0x)");
    assert_eq!(build_mesh_oft_quote_call(30420, tron, "1000000000").unwrap(), cast(&["calldata", &format!("quoteOFT({SP})"), &p2]).unwrap());

    // Both hops, on the Polygon OFT.
    for (eid, opts) in [(30420u32, "0x"), (30168, rent)] {
        let p2 = format!("({eid},{tron},1000000000,0,{opts},0x,0x)");
        let compose = cast(&["abi-encode", &format!("f({SP})"), &p2]).unwrap();
        let fee: u128 = 5_999_850_681_437_295;
        let hop1_opts = format!("0x000301001101{:032x}010023030000{:032x}{:032x}", 100_000u128, 500_000u128, fee);
        let p1 = format!("(30110,{composer32},1000000000,1000000000,{hop1_opts},{compose},0x)");
        let quote = build_two_hop_quote_call(eid, tron, "1000000000", opts, &fee.to_string()).unwrap();
        assert_eq!(quote, cast(&["calldata", &format!("quoteSend({SP},bool)"), &p1, "false"]).unwrap());
        let send = build_two_hop_send_call(eid, tron, "1000000000", opts, &fee.to_string(), "9", TAKER).unwrap();
        assert_eq!(send, cast(&["calldata", &send_sig, &p1, "(9,0)", TAKER]).unwrap());
    }

    // One-argument calls, and what is refused.
    assert_eq!(build_mesh_call("credits", "30168").unwrap(), cast(&["calldata", "credits(uint32)", "30168"]).unwrap());
    for (what, sig) in [("failed", "failedMessages(bytes32)"), ("refund", "refund(bytes32)"), ("retry", "retry(bytes32)")] {
        assert_eq!(build_mesh_call(what, ID).unwrap(), cast(&["calldata", sig, ID]).unwrap());
    }
    assert!(build_mesh_call("sweep", ID).is_err(), "only the four calls");
    assert!(build_mesh_quote_call(30420, "0x1234", "1", "0x").is_err(), "a recipient is 32 bytes");
    assert!(build_mesh_quote_call(30420, &format!("0x{}", "0".repeat(64)), "1", "0x").is_err(), "not the zero recipient");
    assert!(build_two_hop_quote_call(30420, tron, "1", "0x", "1").unwrap().contains(&composer32[26..]), "hop 1 goes to the composer");
}

/// The page's send into Polygon from Tron, against a real one: 330,000 USDT from Tron to Polygon through the composer, transaction
/// 65c50a78…6c6c on Tron, 2026-12-01, delivered on Polygon. Rebuilt byte for byte from its own values.
#[test]
fn tron_send_into_polygon_matches_a_real_one() {
    let wallet = "0xd2f0eaed7b84eccef8c2b334fa2a263994bfd2ce";
    let real = "0xc7c7f5b3000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000004de4580000000000000000000000000000000000000000000000000000000000000000000000000000000000000000dc0ab2536d24297112b4b635a19a2931691d9136000000000000000000000000000000000000000000000000000000000000759e000000000000000000000000759ba420bf1ded1765f18c2dc3fc57a1964a2ad10000000000000000000000000000000000000000000000000000004cd58864000000000000000000000000000000000000000000000000000000004c6d50525800000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000014000000000000000000000000000000000000000000000000000000000000002e0000000000000000000000000000000000000000000000000000000000000003c000301001101000000000000000000000000000186a00100230300000000000000000000000000000007a12000000000000000000000109b71882f0e0000000000000000000000000000000000000000000000000000000000000000000001800000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000759d000000000000000000000000d2f0eaed7b84eccef8c2b334fa2a263994bfd2ce0000000000000000000000000000000000000000000000000000004cd58864000000000000000000000000000000000000000000000000000000004c6d50525800000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000120000000000000000000000000000000000000000000000000000000000000014000000000000000000000000000000000000000000000000000000000000000020003000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";
    let ours = build_mesh_in_send_call(wallet, "330000000000", "328251495000", "18259810725646", "5104728", "0xdc0ab2536d24297112b4b635a19a2931691d9136").unwrap();
    assert_eq!(ours, real);
    // The quote takes the same hop 1, after its own head.
    let quote = build_mesh_in_quote_call(wallet, "330000000000", "328251495000", "18259810725646").unwrap();
    assert_eq!(&quote[10..10 + 64], &format!("{:064x}", 64));
    assert_eq!(&quote[10 + 128..], &real[10 + 4 * 64..]);
    // The parts TON wraps are the same bytes; Solana's options carry only the compose, as the Solana send 4wG5Vx…v7Xn's did.
    let parts = mesh_in_parts(wallet, "330000000000", "328251495000", "18259810725646", true).unwrap();
    assert!(parts.contains("\"to\":\"0x000000000000000000000000759ba420bf1ded1765f18c2dc3fc57a1964a2ad1\""), "{parts}");
    assert!(parts.contains("\"options\":\"0x000301001101000000000000000000000000000186a00100230300000000000000000000000000000007a12000000000000000000000109b71882f0e\""), "{parts}");
    let solana = mesh_in_parts(wallet, "330000000000", "328251495000", "2119973401608", false).unwrap();
    assert!(solana.contains("\"options\":\"0x00030100230300000000000000000000000000000007a1200000000000000000000001ed9842f408\""), "{solana}");
    assert!(build_mesh_in_send_call("0x00", "1", "1", "1", "1", wallet).is_err());
}

/// Delivering a verified LayerZero message, against `cast` and a real one: USDT0 from Arbitrum to Polygon, nonce 10922, delivered by
/// LayerZero's executor on 2026-12-01 with these very origin, guid and message.
#[test]
fn delivery_calls_match_cast() {
    let sender = "0x00000000000000000000000014e4a1b13bf7f943c8ff7c51fb60fa964a298d92";
    let receiver = "0x6BA10300f0DC58B7a1e4c0e41f5daBb7D7829e13";
    let guid = "0xb9f8011ae074a275accc3c6aef8689bb7ce10c4bcffafeb8a7e5e6da6f7445e2";
    let message = "0x0000000000000000000000007cdfa2fa7fefa8153bb643c34783af52e44b5399000000006ee09e70";
    let ours = build_lz_receive_call(30110, sender, "10922", receiver, guid, message).unwrap();
    let hash = lz_payload_hash(guid, message).unwrap();
    let stored = build_inbound_hash_call(receiver, 30110, sender, "10922").unwrap();
    let Some(want) = cast(&["calldata", "lzReceive((uint32,bytes32,uint64),address,bytes32,bytes,bytes)", &format!("(30110,{sender},10922)"), receiver, guid, message, "0x"]) else {
        eprintln!("cast not installed: skipped");
        return;
    };
    assert_eq!(ours, want);
    assert_eq!(hash, cast(&["keccak", &format!("{guid}{}", &message[2..])]).unwrap());
    assert_eq!(stored, cast(&["calldata", "inboundPayloadHash(address,uint32,bytes32,uint64)", receiver, "30110", sender, "10922"]).unwrap());
    assert!(build_lz_receive_call(30110, sender, "x", receiver, guid, message).is_err());
    assert!(build_lz_receive_call(30110, sender, "1", receiver, "0x00", message).is_err());
}
