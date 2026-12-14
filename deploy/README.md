# Running a maker on Debian

For Debian 12 or later, on x86-64, or on arm64 such as a Raspberry Pi 4 or 5 with Raspberry Pi OS 64-bit (Bookworm). A 32-bit OS
won't do. A maker runs on mainnet or on the test networks (Liquid testnet and Polygon Amoy), as its configs say. For mainnet, read
"A mainnet maker" below first.

A maker is two programs. The signer holds the keys and checks every request against its own rules; the maker (the daemon) watches
both chains, answers takers over Nostr, and asks the signer to sign. Each runs as a systemd service, as user `liq2any`.

## Install with one script

`install.sh` downloads the newest release, installs it only if SwapMarket's signature checks out, sets up the maker's folder from
the example configs, starts it, and prints the addresses to fund and its Nostr key.

```sh
sudo apt install curl gpgv
wget https://raw.githubusercontent.com/SwapMarket/liq2any/main/deploy/install.sh
sudo bash install.sh test --page-to npub1... --page-relay wss://your.dm.relay
```

`test` is the maker's folder name. Add `mainnet` after it for a mainnet maker; the default is the test networks. `--page-to` and `--page-relay` are optional (see "Pages on your phone"), and so is
`--maker-vault ADDRESS` (see "A maker vault"). With your own Elements node on the same machine, add
`--elements-rpc USER:PASSWORD` (its `rpcuser` and `rpcpassword`), and `--elements-cli PATH` or `--elements-port N` if they aren't
`/usr/local/bin/elements-cli` and the default port. The script checks the node answers on the right chain, points both configs at
it, keeps a public API as the maker's second source, and turns on `fresh_addresses`. If the node isn't answering yet, the maker is
set up but not started. Then back up `/var/lib/liq2any/test/keys`, fund the addresses, set prices in `maker.json`, and restart
the maker. It never touches a maker folder that exists. Updates are `sudo /opt/liq2any/update.sh`.

## Your own Elements node

A maker reads Liquid better from its own node: public APIs rate-limit, and `fresh_addresses` needs one. `install-elements.sh`
downloads Elements, installs it only if the release's signature by Elements' release key checks out, and runs it as
`elementsd.service`, as user `elements`. Run it before `install.sh`, which then takes the password it prints:

```sh
sudo apt install curl gpgv
wget https://raw.githubusercontent.com/SwapMarket/liq2any/main/deploy/install-elements.sh
wget https://raw.githubusercontent.com/SwapMarket/liq2any/main/deploy/elements-release-key.gpg
sudo bash install-elements.sh testnet --datadir /mnt/ssd/elements
```

Leave out `--datadir` for `/var/lib/elements`. A first sync takes hours, or days on a Raspberry Pi. Install the maker meanwhile
with `--no-start`, and start it once the node has caught up: a node still syncing answers with an old chain. The script never
replaces a node already set up. A node you set up yourself needs `txindex=1`, and `validatepegin=0` unless it has a bitcoind.

Without a node, a maker reads Liquid from public Esplora APIs. `"liquid": { "Esplora": … }` takes one URL or a list of them,
in the signer's config and the maker's. A list is tried in turn: the last one that answered first, and any that fails or asks us to
slow down is passed over for the next. The maker's `second_liquid`, which every lock is checked against, is best listed in
another order, so the two read from different APIs while all of them work. The example configs do both. On Liquid testnet only
Blockstream and liquid.network serve the API; on mainnet, liquid.bullbitcoin.com does too.

## Install by hand

```sh
# The latest release's tag, as update.sh finds it. Or set one yourself, such as TAG=v0.01.
TAG=$(wget -qO- "https://api.github.com/repos/SwapMarket/liq2any/releases?per_page=1" | sed -n '/"tag_name"/{s/.*"tag_name": *"\([^"]*\)".*/\1/p;q;}')
ARCH=$(uname -m)   # x86_64, or aarch64 on a Raspberry Pi
mkdir -p ~/liq2any-download && cd ~/liq2any-download
wget "https://github.com/SwapMarket/liq2any/releases/download/$TAG/liq2any-maker-$TAG-$ARCH-linux.tar.gz" \
     "https://github.com/SwapMarket/liq2any/releases/download/$TAG/SHA256SUMS" \
     "https://github.com/SwapMarket/liq2any/releases/download/$TAG/SHA256SUMS.asc" \
     "https://raw.githubusercontent.com/SwapMarket/liq2any/$TAG/deploy/release-key.gpg"
sha256sum release-key.gpg   # must be 28846ef1fcfac9b8b1b5c7b34bf14844db01488436f98928f3a70b2507dbd8b1

# SHA256SUMS is signed by SwapMarket, and lists the archive's checksum.
gpgv --keyring ./release-key.gpg SHA256SUMS.asc SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS
tar xzf liq2any-maker-*-linux.tar.gz
cd liq2any-maker-*/

sudo useradd --system --home /var/lib/liq2any --shell /usr/sbin/nologin liq2any
sudo install -d /opt/liq2any
sudo install -m 755 liq2any-signer liq2any-maker update.sh /opt/liq2any/
sudo install -m 644 release-key.gpg /opt/liq2any/
sudo install -m 644 liq2any-signer@.service liq2any-maker@.service /etc/systemd/system/

# One folder per maker. `test` can be any name.
sudo install -d -m 700 -o liq2any -g liq2any /var/lib/liq2any /var/lib/liq2any/test /var/lib/liq2any/test/keys /var/lib/liq2any/test/run
sudo install -m 600 -o liq2any -g liq2any signer.example.json /var/lib/liq2any/test/signer.json
sudo install -m 600 -o liq2any -g liq2any maker.example.json /var/lib/liq2any/test/maker.json
```

## Keys

In `/var/lib/liq2any/test/keys`, owned by `liq2any`, mode 600. The signer makes any that are missing on its first start.

| File | What it is |
|---|---|
| `liquid-wallet.key`, `liquid-blinding.key` | The Liquid wallet |
| `polygon.key` | The Polygon key: it signs, pays gas and gas drops, and, without a maker vault, holds the USDT0 |
| `swap-seed.key` | Derives each swap's key. Without it, open swaps can't be claimed |
| `nostr.key` | The maker's public identity. Keep it to stay on the vetted list |

Never use the same keys on mainnet and on a test network.

## Starting with new keys

1. Start the services as below. The signer's log gives the addresses to fund:
   `journalctl -u liq2any-signer@test | grep "signer ready"`.
2. Fund them. On the test networks:
   - **Liquid:** L-BTC from the [Liquid testnet faucet](https://liquidtestnet.com/faucet), and testnet USDt, the asset
     `b612eb46…9d73` ("PEGx USDt Testnet"), which the SideSwap wallet swaps for L-BTC on testnet.
   - **Polygon Amoy:** POL from an Amoy faucet, such as [Polygon's](https://faucet.polygon.technology), and tUSDT0, the
     project's stand-in for USDT0 at `0xb4236fbd3bc5791Ee0faB7f065f96F591d33a724`. Its `faucet(uint256)` gives the caller up to
     1,000 a call: use the page's Faucet tab with your own wallet, then send the tUSDT0 to the maker's Polygon address.

   Quotes in a direction wait until the funds that pay it are there. The maker's gas drop sends a little POL with each L→P lock,
   0.1 POL in the example config, so keep POL for that as well as for gas.
3. Find its public key in the maker's log, `maker answering quotes as <key>`. A new key isn't on the page's vetted list, so its
   offers stay hidden unless a taker turns off "Only vetted by SwapMarket", until the key is added to `client/site/js/vetted.js`.

## Start

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now liq2any-signer@test liq2any-maker@test
journalctl -u liq2any-maker@test -f
```

It is running when the log says `maker answering quotes as <key>`, followed by `maker running`.
`/var/lib/liq2any/test/pages.log` holds what an operator needs to see, such as a rollback alarm. Watch it.

## A mainnet maker

Mainnet swaps move real funds. One swap is capped at 1000 USDT, and both programs refuse to start with a higher limit. The escrow is
`0x6279706fC4aA57E79b6278fc6Fc06354B151125f`, pinned in the release.

1. **A folder of its own, with new keys.** Never copy a test maker's keys or databases. Install with `sudo bash install.sh main
   mainnet`, or by hand from `signer.mainnet.example.json` and `maker.mainnet.example.json`. Back up the whole `keys/` folder
   somewhere safe and offline: these keys hold real funds.
2. **Endpoints.** The examples use public Polygon and Liquid endpoints. Your own Elements node is better for Liquid, and needed
   for `fresh_addresses` (see "Your own Elements node").
3. **Prices and limits.** Set the `prices` of each pair in `maker.json`. `max_per_swap`, each pair's `max`, and the signer's
   `max_per_swap` must stay at or under `1000000000` (1000 USDT). `max_open_l2p` and `max_open_p2l` limit what is locked at once.
   The L→P pair's `gas_drop` is the POL your lock sends the taker for the claim. With `"gas_drop_auto": true`, as in the
   examples, each quote sizes it to the claim at Polygon's gas price then, half again, and `gas_drop` is only the most it may be. The
   taker's page claims with it, and what the claim doesn't use goes on to the taker.
4. **Pages.** Set `page_to` and check it with `test-page` (see "Pages on your phone"). Also have something on another machine
   notice if the maker stops.
5. **Start it**, as `liq2any-signer@main` and `liq2any-maker@main`. Both check that both chains are mainnet before loading a key.
6. **Fund it** with USDt and L-BTC on Liquid, and USDT0 and POL on Polygon. Start small. A maker vault (below) keeps the USDT0
   away from the hot key.
7. **Get listed.** Send SwapMarket the key from `maker answering quotes as <key>`. The page shows only vetted makers by default,
   once anyone is vetted.

## A maker vault

A maker vault (`contracts/polygon/src/MakerVault.sol`, docs/design.md section 2.6) keeps the USDT0 float away from the hot key.
Its cold owner alone withdraws, and the signer's key, as its operator, locks at most a cap per day. The owner deploys it with this
maker's escrow, the owner's own address, the signer's Polygon address as operator, a window in seconds and a cap in units of
10^-6, then funds it with a plain USDT0 transfer. Name it with `--maker-vault ADDRESS` when installing, or as
`"maker_vault": "0x…"` in the `polygon` section of `signer.json`, then restart the signer.

The signer refuses to start with a vault for another escrow, another operator, or a cap of zero. With one, the vault is the
maker's address in every swap, the capacity offered is the vault's USDT0 or the cap left today, whichever is less, and the key
needs only POL. Withdrawing USDT0 is then the owner's job, not the signer's.

## Moving a running maker

Run one copy at a time. Two copies with the same keys could sign conflicting transactions.

1. Stop the old maker and signer.
2. Copy `keys/`, `signer.db` and `maker.db` to the new folder, including any `-wal` and `-shm` files beside them. The signer's
   ledger is what stops it reusing coins and locking twice, so never start from an empty one with keys that have been used.
3. Set ownership: `sudo chown -R liq2any:liq2any /var/lib/liq2any`.

## Pages on your phone

Pages can also reach you as Nostr private messages (NIP-17), which apps such as Amethyst, 0xchat and Primal show. Add this to the
top level of `maker.json`, with your own key and the DM relays your app reads (its kind 10050 list, in the app's relay settings):

```json
"page_to": { "nostr": "npub1…", "relays": ["wss://relay.example"] },
```

Then check it, and restart the maker:

```sh
sudo -u liq2any /opt/liq2any/liq2any-maker test-page /var/lib/liq2any/test/maker.json
sudo systemctl restart liq2any-maker@test
```

Messages come from the maker's own Nostr key, so name it in your app. `pages.log` stays the record: a message no relay takes is
lost. The maker also pages when its wallets run low.

## Several makers on one machine

Each maker is a folder under `/var/lib/liq2any`, with its own keys, configs and databases. Paths in a config are relative to that
config, so the example configs work unchanged in any folder. Two makers must never share keys or a database. They share this
machine's IP, and so its API rate limits.

## Trading L-BTC

A maker can also trade L-BTC against L-USDt, in one Liquid transaction priced off Bitfinex's book (`docs/lbtc.md`). It is off in
the example configs; the page offers it on mainnet since 2026-12-09. To turn it on, add a `trade` section to both configs and
restart both.

The signer's, at the top level: what it allows, checked against its own live copy of Bitfinex's book whatever the maker says.

```json
"trade": {
  "buy_spread_bps": 30,
  "sell_spread_bps": 30,
  "tolerance_bps": 10,
  "max_per_trade": 10000000000,
  "max_per_hour": 100000000000
}
```

Spreads are basis points off Bitfinex's book walked for the trade's size, the average of its top levels that the maker could
hedge at: added to the ask when a taker buys L-BTC (`buy`), taken from the bid when it sells (`sell`). `tolerance_bps` is how far a
trade may fall short of what the maker could hedge at when the taker accepts. The limits are in L-USDt base units (8 places):
these are 100 L-USDt a trade and 1,000 an hour, and a trade is also never more than `max_per_swap` × 100.

The maker's, inside `rfq`: what it offers, and what it runs.

```json
"trade": {
  "buy_min": 100000000,
  "buy_max": 10000000000,
  "sell_min": 10000,
  "sell_max": 200000,
  "hedge_command": "/opt/liq2any/hedge.sh",
  "inventory_command": "/opt/liq2any/inventory.sh"
}
```

`buy_*` is what a taker gives when buying L-BTC, in L-USDt base units (here 1 to 100 L-USDt); `sell_*` what it gives when selling,
in sats (here 0.0001 to 0.002 L-BTC). The offer never goes past what the maker's coins can pay or the signer's limits allow. Both
commands are optional: without a hedge, each trade leaves the maker holding the other asset.

### How large a trade can be

The largest trade offered is the smallest of these:

| Setting | File | Unit | Caps |
|---|---|---|---|
| `trade.max_per_trade` | `signer.json` | L-USDt base units (8 places) | each trade, either side |
| `max_per_swap` × 100 | `signer.json` | USDT0 base units (6 places), so × 100 in L-USDt's | each trade, either side; it also caps every Liquid ↔ Polygon swap |
| `trade.max_per_hour`, less what was traded in the last hour | `signer.json` | L-USDt base units | all trades in a rolling hour |
| `rfq.trade.buy_max` | `maker.json` | L-USDt base units | what a taker gives to buy L-BTC |
| `rfq.trade.sell_max` | `maker.json` | sats | what a taker gives to sell L-BTC |
| the maker's free coins | | | buys by its L-BTC, with 2% kept in hand; sells by its L-USDt |

The signer applies its own limits whatever the maker offers. A sell's limit is in dollars: the signer turns it into sats at
Bitfinex's mid, less 2% for the price moving while the taker deposits, so `sell_max` can be set a little above the dollar limit's
worth in sats rather than exactly to it. The smallest trades are `buy_min` and `sell_min`, in the same units as their maxes.

### Sample: trades up to 1,000 L-USDt

In `signer.json`, at the top level (with `max_per_swap` at 1,000 USDT0, as in `signer.mainnet.example.json`, which allows exactly
1,000):

```json
"max_per_swap": 1000000000,
"trade": {
  "buy_spread_bps": 30,
  "sell_spread_bps": 30,
  "tolerance_bps": 10,
  "max_per_trade": 100000000000,
  "max_per_hour": 300000000000
}
```

1,000 L-USDt a trade and 3,000 an hour. `max_per_hour` must be at least `max_per_trade`, or it caps each trade too.

In `maker.json`, inside `rfq`:

```json
"trade": {
  "buy_min": 1000000000,
  "buy_max": 100000000000,
  "sell_min": 10000,
  "sell_max": 2000000,
  "hedge_command": "/opt/liq2any/hedge.sh",
  "inventory_command": "/opt/liq2any/inventory.sh"
}
```

Buys from 10 to 1,000 L-USDt; sells from 0.0001 to 0.02 L-BTC, held to 1,000 L-USDt's worth by the signer. To offer the full size
on both sides the maker needs a little over 1,000 L-USDt's worth of free L-BTC and 1,000 free L-USDt; a hedge service, if used,
should take trades that size. Then restart both:

```sh
sudo systemctl restart liq2any-signer@main liq2any-maker@main
```

Above 1,000 a trade, the signer's `max_per_swap` must rise too. That is also the signer's own cap on each Liquid ↔ Polygon swap,
but swaps stay where they were as long as `engine.max_per_swap` and each pair's `max` in `maker.json` don't change: the maker
offers no more than those. Check the result in the page's L-BTC book.

## Hedging and inventory hooks

`hedge_command` and `inventory_command` can be any program. The two scripts installed with the maker post to a service on the same
machine or the LAN, for example one that hedges on an exchange:

```json
"hedge_command": "/opt/liq2any/hedge.sh",
"inventory_command": "/opt/liq2any/inventory.sh"
```

`hedge.sh` runs after each trade the maker broadcasts and posts `{"side", "give", "get", "txid"}` to
`/liq2any/hedge` on the service. `side` is the taker's: `buy` means the taker gave `give` L-USDt
base units and got `get` sats, `sell` the reverse. The service answers 200 when it takes the trade, 400 when it refuses it, and 503
to be asked again; the script tries again for about five minutes, and a trade never taken shows in the maker's journal as
`hedge: ATTENTION … was never hedged`. The service should hedge each txid once, however often it is sent.

`inventory.sh` runs after each reading of the maker's balances (every two minutes, and after each trade or swap) and posts
`{"lbtc", "usdt", "lbtc_total", "usdt_total", "usdt0", "pol_gwei"}` to `/liq2any/inventory` on the service: the L-BTC sats and L-USDt base units free for trades, then all the maker holds of each on Liquid, then its USDT0 on
Polygon in base units (6 decimals) and its POL in gwei. A maker before v0.06 sends no `usdt0` or `pol_gwei`. A service can top
the maker up from it, or count it in its books. Anything that sends the maker coins should take its address from its own configuration, as `report`
gives it under "Deposit to", never from what is posted.

The service is `http://127.0.0.1:1975/liq2any` unless `/var/lib/liq2any/hooks.conf` names another: its `url=` is the service's
address and this client's path, to which the scripts add `/hedge` and `/inventory`. Anything that can reach the service and
is believed can make it trade, so one on the LAN needs a secret, shared by the service and this file, to sign each request:

```sh
sudo install -m 600 -o liq2any -g liq2any /dev/stdin /var/lib/liq2any/hooks.conf <<'EOF'
url=http://192.168.1.10:1975/liq2any
secret=<the service's secret, from openssl rand -hex 32>
EOF
```

Each request then carries `X-Liq2any-Time`, the Unix time, and `X-Liq2any-Signature`, HMAC-SHA256 keyed with the secret over the
time, the path and the body, a line each, in hex. The secret never crosses the network. The service should refuse a wrong
signature, or a time more than a few minutes off, with 401: `hedge.sh` then gives up at once with `hedge: ATTENTION … not hedged`,
so keep both clocks right. `HEDGE_URL`, `INVENTORY_URL` (whole URLs) and `HOOK_SECRET` override the file; it needs `openssl`.

A service that also moves the maker's excess back runs the maker's own `withdraw`, which sends only to `withdraw_to` in
`signer.json` (USDT0 to `withdraw_to.polygon`, the exchange's deposit address; L-USDt and L-BTC to `withdraw_to.liquid`, the
service's own wallet) and refuses while any swap is open. The maker's
folder, keys and signer's socket stay its own user's, so a service running as another user, `dietpi` here, is let run that one
command as `liq2any`, never as root:

```sh
sudo /opt/liq2any/allow-withdraw.sh dietpi main          # writes /etc/sudoers.d/liq2any-withdraw-main-dietpi
sudo -n -u liq2any /opt/liq2any/liq2any-maker withdraw /var/lib/liq2any/main/maker.json polygon usdt 100   # then, as dietpi (or liquid usdt|gas)
sudo /opt/liq2any/allow-withdraw.sh --remove dietpi main # to take it back
```

## Earnings

```sh
sudo -u liq2any /opt/liq2any/liq2any-maker report /var/lib/liq2any/test/maker.json
```

Per day and direction: swaps, volume and spread earned, then the L-BTC spent and the POL given as gas drops, then what the wallets
hold now. It is safe while
the maker runs.

## Withdraw

The maker sends its funds out only to addresses you set in `signer.json`, so nothing that reaches the signer can choose where
they go: a confidential Liquid address (`tlq1…` on testnet) and a Polygon address.

```json
"withdraw_to": { "liquid": "tlq1qq…", "polygon": "0x…" }
```

Restart the signer after setting them. Then, as the user the services run as:

```sh
sudo -u liq2any /opt/liq2any/liq2any-maker withdraw /var/lib/liq2any/test/maker.json liquid usdt 50
sudo -u liq2any /opt/liq2any/liq2any-maker withdraw /var/lib/liq2any/test/maker.json polygon gas all
```

The chain is `liquid` or `polygon`, the asset `usdt` or `gas` (L-BTC or POL), and the amount is in whole units, such as `12.5`,
or `all`. It refuses while any swap is open, since those may need the funds. `pause` stops new swaps while open ones carry on,
and `resume` starts again. `withdraw-usdt.sh` does all of that for USDt and USDT0: it pauses the maker unless you had, waits up
to an hour for open swaps to finish, withdraws, and resumes, even if the withdrawal fails or you press Ctrl-C.

```sh
wget https://raw.githubusercontent.com/SwapMarket/liq2any/main/deploy/withdraw-usdt.sh
sudo bash withdraw-usdt.sh polygon 50 test
```

The signer keeps enough POL to claim each P→L swap it has locked on Liquid and not yet claimed on Polygon, whatever is asked:
without it, the taker would refund and keep the Liquid coin too. With a maker vault, USDT0 is withdrawn by the vault's owner.

## Update

```sh
sudo /opt/liq2any/update.sh          # the newest release
sudo /opt/liq2any/update.sh v0.02    # or a given one
sudo /opt/liq2any/update.sh --rollback
```

It downloads the release, checks it against its `SHA256SUMS`, stops every running maker and its signer, installs the binaries and
service files, and starts them again. Configs, keys and databases are left alone. The old binaries are kept in
`/opt/liq2any/previous` for `--rollback`, and the new example configs go to `/opt/liq2any/examples`. A swap in progress carries on
after the restart.

It installs nothing unless the release's `SHA256SUMS` is signed by the key in `/opt/liq2any/release-key.gpg`, SwapMarket's
`E7947F8DBC700926D8A8175101151A25AAE22F55`. Releases are built on GitHub and signed by hand afterwards, so a new one can be
unsigned for a while, and the script says so. Neither a GitHub account nor its build machines hold the key.

## If the signer can't reach Polygon

`waiting for the chains: … Dns Failed … Name or service not known` means the machine can't resolve the Polygon endpoint. Quad9's
filtering resolvers, `9.9.9.9` and `149.112.112.112`, which DietPi may set, answer "no such domain" for
`polygon-bor-rpc.publicnode.com` and give no answer for `polygon.drpc.org` (checked 2026-11-28). Use an unfiltered resolver, such as
Quad9's `9.9.9.10` and `149.112.112.10`, or `1.1.1.1`, in `dietpi-config` → Network Options, or in your own DNS server's upstream,
then restart both services. `getent hosts polygon-bor-rpc.publicnode.com` must print addresses. Or set other Polygon endpoints in
both configs.

## Back up

What matters is `keys/` and both databases. With `fresh_addresses` on, `signer.db` is also how the signer finds the coins at its
newer addresses. Restart both services after changing a config.

The signer can keep the backup itself: one file holding `keys/`, both databases (a consistent copy, wherever their configs put
them), the configs and `hooks.conf`. It is replaced within seconds when a key, a config or the signer's ledger changes, and when
only the maker's database does, at most every `maker_every_secs` (300 unless set), to spare the disk. The chain tip the maker
records at every look at Liquid, for its rollback alarm, doesn't count: with nothing happening, the file stays as it is. It is encrypted with
[age](https://age-encryption.org) to a post-quantum public key whose private key stays on the machine that keeps the backups, so
the file is mode 644 and any user can copy it off. Only post-quantum keys are taken: the backup holds hot keys and may be kept for
years, and a classic age key could be broken by a future quantum computer.

1. **On the machine that keeps the backups:** install age (`brew install age` on macOS, `sudo apt install age` on Debian), then
   `age-keygen -o ~/liq2any-backup.key`. It prints the public key, `age1pq1…`, about 2,000 characters. A short `age1…` key is a
   classic one, from an older age, which the signer refuses: update age. The key file opens every backup: keep it private, and a
   copy of it somewhere else, since without it the backups can't be opened.
2. **On the maker's machine:** a folder for the backup, and in `signer.json`, at the top level:

   ```sh
   sudo install -d -m 755 -o liq2any -g liq2any /var/backups/liq2any
   ```

   ```json
   "backup": { "dir": "/var/backups/liq2any", "recipient": "age1pq1…" }
   ```

   Then `sudo systemctl restart liq2any-signer@main`. Its log says `backup written to /var/backups/liq2any/liq2any-main.zip.age`.
   A recipient that isn't a post-quantum age public key, or a folder that doesn't exist, stops the signer at once, with the reason
   in its log.
   Another folder needs a drop-in, as in the next section.
3. **Copy it off,** from the machine that keeps the backups, with a dated copy a day (unchanged days share their file):

   ```sh
   #!/bin/sh
   # ~/bin/liq2any-pull, from cron: */5 * * * * ~/bin/liq2any-pull
   set -eu
   dest=~/liq2any-backup; today=$(date +%F)
   mkdir -p "$dest"
   rsync -a --link-dest="$dest/latest" dietpi@<the maker's machine>:/var/backups/liq2any/ "$dest/$today/"
   ln -sfn "$today" "$dest/latest"
   ```

### Restore

Into a maker folder with no keys, databases or configs: the restore never overwrites any. Restore the newest backup: the signer's
ledger is what stops it reusing coins and locking twice.

1. On the machine that keeps the backups, decrypt it, so the key file never leaves that machine, and copy the zip over:
   `age -d -i ~/liq2any-backup.key ~/liq2any-backup/latest/liq2any-main.zip.age > main.zip`.
2. On the maker's machine, with the services stopped (`sudo systemctl stop liq2any-maker@main liq2any-signer@main`) and the old
   folder's keys, databases and configs moved away if there are any:

   ```sh
   sudo /opt/liq2any/liq2any-signer restore main.zip /var/lib/liq2any/main
   sudo chown -R liq2any:liq2any /var/lib/liq2any
   shred -u main.zip
   ```

   It checks every name in the zip and every database's integrity before putting anything in place. Each database goes where its
   restored config says; if that is on another disk, the disk must be mounted and the folder there (owned by `liq2any`) must
   exist, or nothing is restored. Then `sudo chown -R liq2any:liq2any` that folder too, and start the signer, then the maker. The
   `.zip.age` file restores too, given the key file as a third argument, if the key may be on this machine.

## The databases and backup on another disk

On a Raspberry Pi that boots from a flash drive or an SD card, the databases, which are written at every swap, last longer on an
SSD. Say it is mounted at `/mnt/ssd` (in `/etc/fstab`):

1. Stop the maker and the signer: `sudo systemctl stop liq2any-maker@main liq2any-signer@main`.
2. Make the folders, and move both databases with their `-wal` and `-shm` files:

   ```sh
   sudo install -d -m 755 -o liq2any -g liq2any /mnt/ssd/liq2any /mnt/ssd/liq2any/backups
   sudo install -d -m 700 -o liq2any -g liq2any /mnt/ssd/liq2any/main
   sudo sh -c 'mv /var/lib/liq2any/main/signer.db* /var/lib/liq2any/main/maker.db* /mnt/ssd/liq2any/main/'
   ```

3. Point the configs there: in `signer.json`, `"ledger": "/mnt/ssd/liq2any/main/signer.db"` and, for the backup,
   `"dir": "/mnt/ssd/liq2any/backups"`; in `maker.json`, `"db": "/mnt/ssd/liq2any/main/maker.db"`.
4. Let both services write there, and start them only once the SSD is mounted. The services may write only to their own folder
   otherwise. A drop-in, which updates leave alone:

   ```sh
   for s in signer maker; do
     sudo mkdir -p /etc/systemd/system/liq2any-$s@main.service.d
     printf '[Unit]\nRequiresMountsFor=/mnt/ssd\n\n[Service]\nReadWritePaths=/mnt/ssd/liq2any\n' |
       sudo tee /etc/systemd/system/liq2any-$s@main.service.d/ssd.conf
   done
   sudo systemctl daemon-reload
   sudo systemctl start liq2any-signer@main liq2any-maker@main
   ```

If the SSD isn't mounted, the services don't start, and even started by hand they couldn't open `/mnt/ssd/liq2any/main/`, which
isn't there without the SSD: a maker never starts on an empty database by mistake. Copy the backups off with
`dietpi@<the maker's machine>:/mnt/ssd/liq2any/backups/` in place of `/var/backups/liq2any/`.
