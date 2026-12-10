# liq2any

Swaps between **USDt on Liquid** and **USDT0 on Polygon PoS**, atomic and trustless: a Liquid swap output and an immutable escrow
contract on Polygon, joined by one secret. A Rust maker, a static taker page, and quotes over Nostr. No custodian and no central
operator; every taker has a refund path that needs no server.

From Polygon the taker's own wallet carries on, or brings funds in, by the routes the page shows:

- **USDT0's bridge**: one hop to the USDT0 chains and Ethereum, and two hops through Tether's Legacy Mesh to Tron, Solana and TON;
- **Circle's CCTP**: USDC on 21 chains, and EURC on Base, Avalanche and Ethereum;
- **NEAR Intents**: anything it takes in or pays out. This route is custodial, and the page marks it in red.

A route without custody is chosen first wherever one exists, unless its fee is more than what arrives. The page also sends a bridge leg alone, with no Liquid step.

### L-BTC against L-USDt

A maker can also trade **L-BTC against USDt on Liquid** (`docs/lbtc.md`), on mainnet since 2026-12-09. A trade is one Liquid
transaction holding both sides' coins and paying both sides, so it confirms whole or not at all, with no lock, no secret and no
window in which either side holds an option on BTC's price.

- **Any wallet:** the taker sends L-BTC or L-USDt, as a plain send, to a one-time address the page holds, and gives its own Liquid
  address for what it buys. A recovery file with the one-time key is saved before the address is shown, and Rescue puts the trade
  back from it.
- **The price:** live from Bitfinex's BTC/USDt book, walked for the trade's size, plus the maker's spread. The page shows it to the
  unit until the taker accepts. The maker checks it against its own live copy of the book.
- **The maker signs last.** The page builds and signs the trade with the maker's coins in it. If the maker hasn't completed it
  within 30 seconds, the page cancels by spending the taker's coins back, for one Liquid fee of a few sats. Either the trade or the
  cancel confirms, never both. A refund of L-USDt needs about 100 sats of L-BTC sent to the same address first, since Liquid's fees
  are paid in L-BTC.
- **Who pays:** the maker pays the trade's Liquid fee, inside its spread.
- **The size:** each maker sets its own limits (`deploy/README.md`, "How large a trade can be").

An L-BTC trade isn't yet chained with a swap to Polygon: BTC to USDT0 is two steps, the trade, then the swap.

**Status:** on mainnet since 2026-11-28, with at most 1000 USDT0 a swap. The bridge legs are tested by hand on mainnet. Nothing here
has had an outside audit.

- **The page:** https://swapmarket.github.io/liq2any/. It opens on mainnet. Settings switches to Liquid testnet and Polygon Amoy,
  where a stand-in token and a faucet replace USDT0 and the bridge routes are absent.
- **The same page on Nostr:** https://1cdzwdkc0uepk5ll8mhpcbyw3xh8gakldbfdq8fphhqnv503bcliq2any.nwb.tf/, an nsite signed by
  SwapMarket's key (`client/reproducible/README.md`).
- **The mainnet escrow:** `0x6279706fC4aA57E79b6278fc6Fc06354B151125f` on Polygon. It is immutable, so a fix needs a new
  contract. Its source is verified on
  [Polygonscan](https://polygonscan.com/address/0x6279706fC4aA57E79b6278fc6Fc06354B151125f#code) and on
  [Sourcify](https://repo.sourcify.dev/137/0x6279706fC4aA57E79b6278fc6Fc06354B151125f), creation and runtime code both matching,
  from commit `65c8a78` (`contracts/polygon/deployments/polygon.json`). It is built
  without the compiler's metadata hash, so Sourcify calls it a match rather than an exact match. To check it yourself, with
  Foundry: in `contracts/polygon`, `forge build`, then compare `out/Escrow.sol/Escrow.json`'s `bytecode.object`, followed by
  `cast abi-encode "f(address,uint256,uint256)" 0xc2132D05D31c914a87C6611C10748AEb04B58e8F 806400 403200` without its `0x`, with
  the input of the deployment transaction `0x9fb9464b…003b` (`cast tx <hash> input --rpc-url <a Polygon RPC>`). They are
  identical.
- **Makers:** signed releases for Debian. `deploy/README.md` installs one.

## Verify the Nostr copy

The nsite is the same page, built reproducibly from a public commit, so anyone can check that what it serves is exactly that commit.

1. **Whose it is.** The address's first 50 characters are the publishing key in base36. This prints SwapMarket's key in hex,
   `35edf109…f0dfc01c8`, the key of `npub1xhklzztd83v34zsf9da2gvfrctj5wcsvsx09er9v26jy7r0uq8yq4vme7d`:

   ```sh
   python3 -c "print('%064x' % int('1cdzwdkc0uepk5ll8mhpcbyw3xh8gakldbfdq8fphhqnv503bc', 36))"
   ```

   A gateway serves only that key's signed manifest (a kind 35128 event mapping each file to its sha256), so the address alone
   says whose site it is. It doesn't say the gateway serves it faithfully; step 2 does.
2. **What it serves.** With Docker and a clone of this repository:

   ```sh
   scripts/check-page.sh https://1cdzwdkc0uepk5ll8mhpcbyw3xh8gakldbfdq8fphhqnv503bcliq2any.nwb.tf/
   ```

   It reads the commit from the page's footer, rebuilds that commit in the pinned container, and compares every file the nsite
   serves with the rebuild, byte for byte. It ends with "the published page is exactly commit …" or names each file that differs.
   The first run builds the toolchain image, about 20 minutes; later runs take about 5. Run it with no address to check GitHub
   Pages the same way.

More, including the gateways and Blossom servers: `client/reproducible/README.md`.

| Document | Contents |
|---|---|
| [docs/prompt.md](docs/prompt.md) | Project brief |
| [docs/assumptions.md](docs/assumptions.md) | Verified facts with sources, and what remains unverified |
| [docs/design.md](docs/design.md) | The escrow, the protocol, the maker, RFQ v3, the page and its routes, and every decision taken |
| [docs/lbtc.md](docs/lbtc.md) | L-BTC against L-USDt in one Liquid transaction: the design, pricing and decisions |
| [docs/copied.md](docs/copied.md) | What came from liq2sol and the sister projects, at which commit |
| [deploy/README.md](deploy/README.md) | Installing and running a maker |

| Directory | What it holds |
|---|---|
| `contracts/polygon` | The escrow, in Solidity, with Foundry tests |
| `contracts/swapkey` | The Liquid swap key and the secret both chains check |
| `shared/` | Chain code and RFQ messages, shared by the maker and the page |
| `maker/` | The maker: daemon, signer and core |
| `client/` | The page (`site/`), its WebAssembly (`wasm/`), tests and reproducible build |

## Licence

`client/` is AGPL-3.0-only (`client/LICENSE`), because it includes code from liq2sol and `SwapMarket/swapmarket.github.io`.
Everything else is MIT (`LICENSE`).
