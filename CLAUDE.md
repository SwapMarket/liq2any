# liq2any

Swap USDt on Liquid with USDT on other chains. The maker holds only Liquid USDt and USDT0 on Polygon PoS; the core swap, Liquid ↔
Polygon, is atomic and trustless, and other chains are reached through USDT0's bridge by the taker's own wallet. It grows out of
liq2sol (`~/src/liq2sol`).

**Read `docs/prompt.md` first.** It is the brief: the idea, what is known, and the phases. It governs the work.

## Rules

- **Phases 0 and 1 are documents only. Stop after Phase 1 and wait for the user's review before any code.**
- Don't guess APIs, contract addresses, fees or chain behaviour: verify them and cite sources. Mark anything unverified **UNVERIFIED**.
- When a decision is the user's, list the options with trade-offs instead of picking silently.
- Never generate, request or handle mainnet keys. The user deploys and funds.
- Small, auditable code over features. Every component needs tests, including adversarial ones.
- Licences: `client/` AGPL-3.0-only (`client/LICENSE`), everything else MIT (`LICENSE`), as in liq2sol. Never copy AGPL code outside
  `client/`.

## Repo conventions

- Commits are signed by SwapMarket with its SSH key on the YubiKey (repo-local git config: user `SwapMarket`, `user.signingkey
  ~/.ssh/piv/swapmarket.pub`; locked until the user runs `yk-unlock`). Releases are signed by `scripts/sign-release.sh` with GPG key
  `01151A25AAE22F55`, which now lives on the YubiKey too (PIN per signature). Work on `main`. Commit
  when it makes sense, but **ask before each push**. The user approves a push by saying "push"; an "ok" or "yes" to something else
  is not enough.
- End commit messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Public repo: https://github.com/SwapMarket/liq2any (`origin`, branch `main`), created on 2026-11-22 (user's decision).
- Show the user screenshots of visual changes before committing them.

## Status

- **Phase 0 (2026-11-22):** `docs/assumptions.md`, research with a verification pass, and its UNVERIFIED list.
- **Phase 1 (2026-11-22):** `docs/design.md`. The user accepted every recommended option, P1–P10, on 2026-11-22. Highlights: an
  immutable escrow with a vault per swap; both Polygon clocks on every escrow, combined by leg; a gas drop from the maker in L→P;
  the cap off-chain; liq2sol kept separate but sharing RFQ v3; the taker's wallet sends bridge legs.
- **Phase 2 (building):** in the order of `docs/design.md` section 8, on test networks first (user's decision, 2026-11-22).
- **Mainnet escrow (2026-11-28):** `0x6279706fC4aA57E79b6278fc6Fc06354B151125f`, deployed by the user from `65c8a78`, pinned in
  `shared/chain/src/polygon.rs` and the page. Bridge legs are tested by the user by hand on mainnet, with no automated tests (user's
  decision, 2026-11-25); exact approvals stay, not unlimited (user's decision, 2026-11-24).
- **Routes (2026-12-01):** `docs/design.md` §6.7 and §8's status.
  - Out of Polygon: USDT0 one hop, the Legacy Mesh in two hops to Tron, Solana and TON (with refund or retry of a failed hop 2),
    CCTP, EURC and NEAR Intents.
  - Into Polygon: USDT0, CCTP, NEAR Intents, and the Legacy Mesh in two hops from Tron and Solana (user's decision, 2026-12-01).
  - The claim key for L→P (P15), and legs with no Liquid step.
  - A route without custody loses its place first when its fee is more than what arrives (user's decision, 2026-11-30); a wallet
    short of POL for a leg is told before the swap (user's decision, 2026-12-01).
  - A verified one-hop USDT0 message left undelivered can be delivered from the page (`lzReceive`, anyone may).
  - Not built: in from TON through the mesh (its contract refuses composed sends today, `docs/assumptions.md` §10.7); retrying a
    one-hop delivery that reverted.
- **Escrow verified (2026-12-01):** on Sourcify (by us) and Polygonscan (by the user).

## Environment

- **No builds or tests on this machine** (user's decision, 2026-12-19: they filled the disk). Push, and read the `Test` workflow
  (`.github/workflows/test.yml`); release binaries come only from `release.yml`. Ask before each push as usual.
- The same machine and tools as liq2sol. Read liq2sol's `CLAUDE.md` "Environment notes":
  - `RUSTFLAGS` breaks wasm32 and SBF builds here;
  - never kill `elementsd` by name;
  - Node: `export PATH="$HOME/.nvm/versions/node/v24.12.0/bin:$PATH"`;
  - Foundry is installed, for the Polygon contract.
- Sister repositories to read and copy from:
  - `~/src/liq2sol` (the swap itself);
  - `~/src/sol2tron` (Legacy Mesh research and code);
  - `~/src/eth2base` (EVM wallets in a static page);
  - `~/src/sol2base`;
  - `~/src/swapmarket.github.io` (BTC Swaps).
- The sol2tron conversation works in its own folder. Don't edit another project's working tree while its own conversation may be
  active in it.
