# L-BTC swaps: design draft (branch `lbtc-design`, 2026-12-01)

Swaps between Liquid BTC (L-BTC) and USDt, to and from Liquid, trustless, with no option worth having for either side, and makers
quoting a spread to Bitfinex's bid or ask for the size they hedge. Drafted for the user's review on 2026-12-01; the first version,
L-BTC ↔ L-USDt alone (section 7), is built and on mainnet since 2026-12-09. Chaining with USDT0 (section 2) is not built.

## 1. Why not a cross-chain BTC swap

The escrow's swap (design section 3) is a hash-locked exchange across two chains. Whoever holds the secret decides, after the other
side has locked, whether and when to claim: an American option until the claim window closes. The windows are long by necessity:
in L→P the taker's claim is on Polygon, whose single block producer can delay it for a span of about 2.7 hours, so the window is
3 hours; in P→L the Liquid lock runs about 8 hours (design section 3.4).

For USDt against USDT0 the option is worth nothing: both are dollars. For BTC at about 50% annual volatility, an at-the-money
option is worth roughly 0.4 × σ × √T of the amount:

| Window | Worth |
|---|---|
| 8 hours | about 0.6% |
| 3 hours | about 0.35% |
| 30 minutes | about 0.15% |
| 75 seconds | about 0.03% |

A premium can pay for it, and timed commitments can remove it, but both need new contracts on both chains, and the second heavy
cryptography. So the price risk is taken off the cross-chain step instead.

## 2. The design: two steps, each without a valuable option

1. **BTC against USDt on Liquid, in one transaction.** The maker's L-BTC and the taker's L-USDt (or the reverse) are inputs of one
   Liquid transaction whose outputs pay each side. It confirms whole or not at all: no lock, no window, no secret.
2. **USDt against USDT0 across chains**, with the escrow's swap as built. Its option is on a pair at about 1:1, so worth nothing.

The first version is step 1 alone, L-BTC ↔ L-USDt (section 7). Later, chained, through a key the page holds for the swap (as its swap keys are, and saved in the recovery file the same way):

- **USDT0 → L-BTC:** the atomic swap pays the L-USDt to the page's key; the page at once swaps it for L-BTC in one Liquid
  transaction, paying the L-BTC to the taker's own Liquid address.
- **L-BTC → USDT0:** the taker sends L-BTC once to the page's key; the page swaps it for L-USDt in one transaction, then funds the
  atomic swap to USDT0 from that key.

The taker's own wallet never signs anything but one plain Liquid send (L-BTC → USDT0) or nothing at all (USDT0 → L-BTC).

## 3. The one-transaction swap

### 3.1 Who signs last

Someone always signs last, and the last signer holds an option until the other side can take its coins back: a fair exchange
between two parties needs a referee (Cleve, 1986), and a blockchain referees only through time. Liquid's script, Simplicity
included, can say "not before" a height but never "not after" one, since a transaction must not become invalid with time. So the
window can't be closed by the chain; it can only be kept short and closed by the exposed side.

**The maker signs last** (the user's point, 2026-12-01: a maker facing every taker would be drained if takers held the option),
and **the price is live** (the user's decision, 2026-12-01: Nostr can delay messages, so nothing waits on a quote):

1. **The offer** carries, per side, the maker's spread to Bitfinex's BTC/USDt book: added to the ask for a taker buying L-BTC,
   taken from the bid for a taker selling, each walked for the trade's size (section 4). No price is sent in any message.
2. **Prepare** (no price, so its delay doesn't matter): the taker asks for a trade of an amount; the maker answers with its coins
   (with their blinding factors, which reveal their amounts but can't spend them), its confidential addresses and the fee it
   pays: a firm offer good for one minute at most, and its coins reserved for that minute only (the user's decision,
   2026-12-01).
3. **Live price:** the page reads Bitfinex's book over its WebSocket and shows what the trade pays now, the book walked for its
   size plus or minus the spread, to the unit, updating until the taker accepts. The formula is shared code (`rules::trade_quote`
   and `rules::trade_get`), so the page and the maker agree exactly.
4. **Accept, irrevocably:** the page builds the whole transaction at the price shown, every input set not to signal RBF, blinds the
   outputs (section 3.4), signs the taker's input over everything (`SIGHASH_ALL`), and sends it with the price it used and
   the moment it saw it. It sends what the transaction is built from rather than the transaction itself (the user's decision,
   2026-12-01): each blinded output carries a range proof of about 4 KB, so a trade is about 21 KB, and gift-wrapped (hex, then
   two layers of NIP-44) a 77 KB event, over the protocol's 32 KB and close to NIP-44's limit of 65,535 bytes per encryption. Every
   blinding factor, nonce and proof comes from a 32-byte seed through ChaCha20 (`trade::build_from`), so the page sends the seed,
   its coins with their blinding factors, its address, its signatures and the txid, a few KB; the maker reads the taker's coins from the
   chain, checks the blinding factors open them, builds the same bytes, adds the signatures and checks the txid (`trade::rebuild`). The
   signature commits to the proofs (Elements' taproot sighash covers the outputs' witnesses), so nothing else would do. The maker
   learns the amounts at the one-time address, which are what the trade moves.
5. **The maker settles at once** (the user's decision, 2026-12-01). It checks every output it can read against the terms, and the
   price against what it can hedge at, from its own record of Bitfinex's book at the acceptance's moment
   (`rules::check_trade_price`, the user's decision, 2026-12-01): the ask walked for the size when the taker buys L-BTC, the bid
   when it sells. The moment must be no older than 10 seconds, and the trade must cover that hedge within the maker's tolerance,
   in basis points, a setting in its own config. If those hold, it has no choice left: it signs
   last, broadcasts, and hedges as soon as its node accepts the broadcast, without waiting for a confirmation (section 4).
6. **The cancel:** if the transaction isn't in the mempool within 30 seconds of the acceptance, the page spends the taker's input
   back to the taker. Whichever a node sees first wins there; neither signals RBF, so neither can replace the other.

The maker's option is at most those 30 seconds and the propagation of the cancel: it could sign at once and hold the broadcast back until the price moved its way. A maker could still decline to complete when
the price moved against it in that time. The page keeps a record of every quote a maker didn't complete, per maker, shows it in the
book, and the vetted list can use it. A bond forfeited on abandonment is possible later, with a Simplicity contract; the record is
cheaper and probably enough.

### 3.2 What can go wrong

| Case | Result |
|---|---|
| The maker never answers the quote request | Nothing was signed; the page asks another maker |
| The maker never signs | The cancel after 30 seconds; the taker pays one Liquid fee |
| The maker broadcasts as the cancel goes out | One confirms, the other is invalid; either way nothing is lost but a fee |
| The maker signs a different transaction | Impossible: the taker's signature covers every input and output |
| The maker's inputs were already spent | The transaction is invalid; the cancel isn't even needed, but is harmless |
| The page is closed after signing | The recovery file has the key; reopening the page cancels or follows, as it does for swaps |

### 3.3 Cost

Liquid's fee is 0.1 sat per discounted vbyte (Blockstream's estimates, 2026-12-01). Fees are charged on a discounted vsize that
leaves out most of the confidential proofs (`discount_vsize` in Blockstream's API): a transaction of 1 input and 2 outputs, the
shape of a cancel, was 1,330 vbytes but 214 discounted, and paid 22 sats. So a cancel costs about 20 to 30 sats, a couple of
cents, and the swap, with 2 to 4 inputs and 4 to 5 outputs (about 400 to 600 discounted vbytes), about 40 to 60 sats. The maker pays
the swap's fee, inside its spread (section 7).

### 3.4 Confidentiality

Each side's outputs are blinded, and the transaction's blinding factors must balance, so the page, which builds it, balances the
last output. For that the maker gives, with its quote, its inputs' amounts and blinding factors: they are its own coins, and the
amounts are the ones it quoted. The maker's output is blinded to the maker's blinding key, also in the quote. The maker then
checks what it can see and needs: its own output (it unblinds it), that its inputs are the ones it named, and that the explicit fee
is what was agreed. The taker's output stays blinded to the maker, and needn't be checked by it: the balance of the transaction
means no value can leave but through the outputs both signed. The page already blinds Liquid outputs for the swap.

### 3.5 Not chosen: standing offers in Simplicity

A Simplicity contract could hold the maker's L-BTC for anyone who pays enough L-USDt to the maker in the same transaction: a
standing, partially fillable offer that the maker needn't sign or be online for. Rejected for quotes that follow Bitfinex: every
repricing is a transaction and a minute, and in that minute anyone can fill the old price, so a fast trader drains the maker
(the user's point, 2026-12-01). Simplicity stays useful for a maker's abandonment bond, and for makers who want fixed-price
standing offers.

## 4. Pricing against Bitfinex

- **The reference:** Bitfinex's book for BTC/USDt, `tBTCUST` (the user's decision, 2026-12-01), walked for the trade's size (the
  user's decision, 2026-12-02, in place of the mid): the bid for the L-BTC a taker sells, the ask for the L-BTC a taker buys,
  averaged level by level over the top 25. That is what the maker hedges at, so the price the page shows is the one the maker's
  check accepts, at any size the top levels hold. A buyer's size is known only from the price, so the ask is walked once, for
  what its best level alone would buy, and the trade is made at that average (`rules::trade_quote`). The maker publishes a spread
  per side and keeps a record of the book over time, against which it checks each acceptance.
- **A live book, or no trade** (the user's decision, 2026-12-01): the maker keeps Bitfinex's book live over its own WebSocket
  connection and records it as it changes. While that connection is down or its last update is older than a few seconds, the
  maker trades nothing: it refuses any prepare and doesn't republish its trade offer. An acceptance whose moment falls in a gap of
  its record is declined, since its hedge price then is unknown; that decline is said so, and isn't counted as abandonment.
  The page likewise: with its own feed stale, it shows no price and accepting is disabled.
- **How "live" is known** (the user's decision, 2026-12-01), the same on the maker and the page:
  - **Liveness by ping:** a ping every second (`{"event":"ping","cid":N}`, answered with a pong carrying Bitfinex's time); the
    book is stale if a pong takes over about 2 seconds, or nothing at all arrives for 5. Heartbeats come only every 15 seconds,
    too slow to judge by.
  - **Integrity by checksum:** subscribed with checksums on (flag 131072), Bitfinex sends a CRC32 of the top 25 levels every few
    seconds; a local book that doesn't match it is stale until resubscribed.
  - **One clock, Bitfinex's:** the acceptance's moment is in Bitfinex's time, worked out from the pongs, so the 10-second limit
    and the maker's lookup don't depend on the taker's device clock.
- **The hedge:** immediately, as soon as the maker's node accepts its broadcast of the trade into the mempool: from then the taker's
  cancel can't replace it, since neither signals RBF. Not earlier, since until then a cancel may have won; if the broadcast is
  refused, there's nothing to hedge.
  Bitfinex deposits and withdraws L-BTC and L-USDt natively, which also serves rebalancing. Its API keys and orders are the
  maker's business; the maker's daemon gets a pricing component and a hedging hook, the hedging itself left to the operator.
- **What the page shows:** the same book, read live, so the taker sees the quote against the market. Bitfinex's REST API refuses a
  page (no `Access-Control-Allow-Origin`); its WebSocket API serves one: a 50-level snapshot of `tBTCUST` read from a page's origin
  in headless Chromium, 2026-12-01. The page's content-security policy already allows `wss:`.

## 5. What it takes

- **Messages:** RFQ v3 gets an L-BTC/L-USDt pair and the quote-and-sign exchange of section 3.1, with the quote's validity in
  seconds.
- **The maker:** L-BTC inventory; the pricing component; checking and signing the page's transaction; the hedging hook.
- **The page:** the transaction built, blinded, checked and signed with the swap key; the 15-second watch and cancel; the
  abandonment record; the chaining of section 2; Bitfinex's book beside the quote.
- **Shared code:** Liquid's swap code is pinned to L-USDt today (`MAINNET_USDT` in `shared/chain/src/liquid.rs`), though nothing in
  the transaction depends on the asset.
- **Tests**, adversarial ones included: a transaction paying anything but the quote is refused by the maker; the maker's signature
  on a changed transaction is impossible; the cancel after 15 seconds; a race between swap and cancel on a test network; a quote
  past its validity refused; the abandonment record.

## 6. Checked so far (2026-12-01)

| Item | Finding | Source |
|---|---|---|
| Bitfinex's BTC/USDt book | `tBTCUST` exists; REST and WebSocket serve its book | `api-pub.bitfinex.com/v2/conf/pub:list:pair:exchange`, `/v2/book/tBTCUST/P0` |
| Bitfinex from a page | REST blocked by CORS; WebSocket works, 50 levels | Headless Chromium on the page's origin |
| Bitfinex's ping, checksum and clock | Pongs in 42 to 47 ms; 888 book updates in 20 seconds against one heartbeat; with checksums on, all 5 sent in 20 seconds matched a local book kept from the updates (signed CRC32 of the top 25 bids and asks, interleaved, `price:amount`); Bitfinex's clock from 10 pongs within -4.5 to 11 ms of this machine's | Node's WebSocket, 2026-12-01 |
| Liquid's replacement policy | Elements v23.3.4 has opt-in RBF only (BIP125), no `-mempoolfullrbf`: a transaction not signalling RBF isn't replaced, and the first seen wins | `elementsd -help` of the binary on this machine |
| A trade and its race, on a node | On a regtest Elements node (`shared/chain/tests/trade.rs`): a trade of 3 inputs and 5 outputs, every output but the fee blinded, confirmed whole, each side paid exactly its terms; 545 discount vbytes, 112 sats of fee at 0.2 sat/dvB. With the taker's cancel broadcast first the trade is refused (`txn-mempool-conflict`) and stays invalid once the cancel confirms; with the trade first the cancel is refused. A cancel is 251 discount vbytes | The test, run 2026-12-01 |
| A trade rebuilt from its seed | The same seed and sides give the same bytes, proofs included; the page's WebAssembly and the maker's native build agree: in the browser test (below), the maker rebuilt each trade the page signed and the node accepted it | `shared/chain/src/trade.rs` tests; `client/wasm/tests/trade.rs` |
| The page against a maker, on regtest | A buy of 20 L-USDt and a sell of 30,000 sats completed, each taker holding exactly what it signed for, each hedged at once with what was signed; coins returned before any offer (56 sats of fee); a maker paused after its offer: the page cancelled at 15 seconds, the coins came back, the maker, woken, refused the late acceptance as stale, and the page skips it from then on | `CLIENT_TEST=1 SCENARIO="browser trades"` (`maker/daemon/tests/e2e.rs`, `client/test/drive.mjs`), with Bitfinex's live book, 2026-12-01 |
| Liquid's fee | 0.1 sat per discounted vbyte. 1 input and 2 outputs: 1,330 vbytes, 214 discounted, 22 sats; 18 inputs and 5 outputs: 1,555 discounted, 156 sats | Blockstream's Liquid API: fee estimates, and `discount_vsize` and `fee` of a block's transactions |

**UNVERIFIED:**

1. The Elements version and mempool policy of Liquid's functionaries, which produce the blocks. (2026-12-09: the 0.1 sat/vB floor the
   fees are built on is confirmed by Liquid's developer docs, Blockstream's Liquid FAQ and ELIP-0201, which gives Elements'
   default minimum relay fee as 100 sat/kvB; the functionaries' version is published nowhere found.)
2. How fast a transaction propagates between Liquid nodes, so how long the swap-or-cancel race really lasts.
3. Whether common Liquid wallets (AQUA, Green, SideSwap) can send to the page's key and receive the L-BTC as section 2 assumes:
   they should, since both are plain sends. (2026-12-09: AQUA and Green send Liquid assets to confidential addresses; whether
   each accepts a Taproot one, `lq1p…`, as the page's one-time address is, is said nowhere found: one send from each settles it.)
4. Bitfinex's minimums and fees for L-BTC and L-USDt deposits and withdrawals.

## 7. Decisions (the user's, 2026-12-01)

1. **Scope of the first version:** L-BTC ↔ L-USDt alone. Chaining with USDT0 (section 2) comes later.
2. **How the taker's side is signed:** by the page's key. The taker sends L-BTC or L-USDt to a one-time address the page holds,
   with any wallet, as a plain send; the page then makes the swap and pays the taker's own Liquid address. With L-USDt, nothing
   else is sent up front: Liquid's fees are paid only in L-BTC, so a refund of L-USDt (the maker not completing, or the taker
   taking its coins back) asks then for at least 100 sats of L-BTC at the same address, and sends everything back once they arrive
   (the user's decision, 2026-12-02). Until they do, a maker that hasn't completed still can, at the price the taker signed: its
   option lasts that much longer, though the taker can't lose its coins to it. One extra Liquid
   transaction (about a minute, a few sats); the recovery file keeps the key, as for swaps. Signing in the taker's own wallet,
   which few Liquid wallets can, is left for later.
3. **The swap's Liquid fee:** paid by the maker, inside its spread. A cancel's fee is the taker's, from the page's key. Both
   are exactly Liquid's floor for the transaction once signed, 0.1 sat per discount vbyte rounded up (2026-12-02): the trade is
   built, measured with every signature in place, and built again from its seed at that fee (`trade::build_secrets`,
   `trade::signed_floor`); the firm offer's fee is the most the maker pays, and its check requires the fee between that floor
   and that most. On a regtest node a trade of 3 inputs and 5 outputs paid 55 sats, against 112 at the old fixed estimate.
4. **The cancel window:** 30 seconds (2026-12-02; 15 at first). The maker still takes an acceptance only within 10 seconds of the price's moment (`rules::MAX_TRADE_ACCEPT_AGE_MS`).
5. **The abandonment record:** shown in the book only, beside the maker; neither the vetted list nor the page's choice of maker is changed by it (2026-12-02: no maker is skipped). The taker decides, with its favorites and the book's switches, as for swaps.
6. **A bond:** none.
7. **The signed trade's message:** the seed and signatures, not the transaction, which doesn't fit (section 3.1, step 4).
8. **The price:** Bitfinex's book walked for the size, not the mid (2026-12-02, section 4).
9. **The firm offer, on the page** (2026-12-02): asked for by itself once the taker's coins confirm. One offer, with 30 seconds
   to confirm it, counted down on its review card; the price stays live until Accept, which signs the amount on the card, or the
   price at that moment if the card's is over 2 seconds old, without asking again (2026-12-03: the price always moves).
   Not confirmed in time, or no answer from the maker within a minute: only a refund. The maker holds its coins 45 seconds an
   offer (`rules::TRADE_HOLD_SECS`): the 30 seconds and Nostr's delays. (A `TradePrepare` may still name an offer it replaces,
   whose coins the maker then frees; the page no longer asks again.)
10. **The recovery file** (2026-12-02): saved and read back before the one-time address shows, as for swaps, with the one-time
    key, the taker's address, the side and the amount. Rescue takes it and puts the trade back, which then goes on from wherever
    its coins are. A covenant on the one-time address is not used.
11. **The maker's coins and addresses** (2026-12-02): for each firm offer the signer combines its smallest confirmed coins until
    they cover the amount and a 2% margin, so its coins don't multiply (largest first only if that would take more than eight);
    with `fresh_addresses`, it is paid and takes its change at two new addresses each trade, so no address is used twice. Each
    offer takes two addresses whether or not it is signed: the daemon's request limits bound how many.

## 8. Build order, on Liquid testnet first (the user's decision, 2026-12-01)

Liquid testnet and its test L-USDt carry the coins; the testnet maker prices against Bitfinex's real `tBTCUST` book, since Bitfinex
has no testnet. Each step is tested before the next, on the regtest harness the swap already uses.

1. **The trade transaction**, in the shared chain code (`shared/chain/src/trade.rs`): from the taker's coins, the maker's coins
   (with their amounts and blinding factors, as the quote gives them), the two payments and the maker's fee, an unsigned
   transaction with every output blinded and no input signalling RBF; the taker's signatures; the maker's check of what it can
   see (its inputs, its outputs, the fee, the output count); the maker's signatures. Built from `pay_from_coins_with`'s parts.
   Unit tests, adversarial ones included, then a regtest run that confirms one.
2. **The messages**, in RFQ v3: the trade offer with its spreads, prepare and ready (the maker's coins, no price), the taker-signed
   transaction with the price it priced at, and the maker's answer (broadcast, or declined with why).
3. **The maker:** its signer signs a trade only after its own check; the daemon prices against Bitfinex, picks coins, answers,
   broadcasts, and leaves a hedging hook. Regtest end to end.
4. **The page:** the one-time address for the taker's coins, the quote, building and signing in WebAssembly, the 15-second watch
   and the cancel, the abandonment record, Bitfinex's book beside the quote. Browser tests on regtest, then testnet by hand.
