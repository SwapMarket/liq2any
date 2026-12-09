//! Durable state. Every irreversible action is recorded before it is attempted, so a restart can tell what might have
//! happened, read the chains, and carry on. SQLite in WAL mode with `synchronous = FULL` fsyncs each commit.

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Serialize};

use crate::engine::{Action, Direction, Outcome, State, Terms};
use crate::policy::{Ledger, SwapRecord};

#[derive(Debug)]
pub struct StoreError(pub String);

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        Self(e.to_string())
    }
}

impl From<serde_json::Error> for StoreError {
    fn from(e: serde_json::Error) -> Self {
        Self(e.to_string())
    }
}

type Result<T> = std::result::Result<T, StoreError>;

fn json<T: Serialize>(value: &T) -> Result<String> {
    Ok(serde_json::to_string(value)?)
}

fn from_json<T: DeserializeOwned>(text: &str) -> Result<T> {
    Ok(serde_json::from_str(text)?)
}

fn open(path: &Path, schema: &str) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    conn.execute_batch(schema)?;
    Ok(conn)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// A UTC date, from Howard Hinnant's civil_from_days, so this needs no date library.
pub fn day_of(secs: u64) -> String {
    let z = (secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// One line of the report: swaps of one direction and outcome, on one day.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ReportLine {
    pub swaps: u64,
    /// In USDT0 base units.
    pub volume: i128,
    pub spread: i128,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Report {
    /// By day (none for swaps from before days were kept), direction and outcome.
    pub swaps: std::collections::BTreeMap<(Option<String>, String, String), ReportLine>,
    /// By day: L-BTC sats and POL gwei.
    pub costs: std::collections::BTreeMap<String, (u64, i64)>,
    pub open: u64,
    pub abandoned: u64,
}

/// The engine's store. The signer's ledger is separate, in its own file and process.
pub struct Store {
    conn: Connection,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = open(
            path,
            "CREATE TABLE IF NOT EXISTS swaps (
                 swap BLOB PRIMARY KEY,
                 terms TEXT NOT NULL,
                 state TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS intents (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 swap BLOB NOT NULL,
                 action TEXT NOT NULL,
                 stored_tx BLOB,
                 finished INTEGER NOT NULL DEFAULT 0
             );
             CREATE TABLE IF NOT EXISTS flags (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS details (swap BLOB PRIMARY KEY, body TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS seen_coins (swap BLOB PRIMARY KEY, txid TEXT NOT NULL, vout INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS finished (swap BLOB PRIMARY KEY, at_secs INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS costs (
                 swap BLOB NOT NULL, kind TEXT NOT NULL, at_secs INTEGER NOT NULL,
                 lbtc_sats INTEGER NOT NULL, polygon_gwei INTEGER NOT NULL,
                 PRIMARY KEY (swap, kind)
             );
             CREATE TABLE IF NOT EXISTS last_tip (id INTEGER PRIMARY KEY CHECK (id = 1), height INTEGER NOT NULL, hash TEXT NOT NULL);",
        )?;
        let store = Self { conn };
        store.reopen_lost_p2l()?;
        Ok(store)
    }

    /// Once per database: P→L swaps an engine before v0.09 marked lost go back to being watched. That engine called a swap lost
    /// as soon as the taker's lock was refunded, even while the taker's Liquid claim was unconfirmed and could still drop, which
    /// left our coin unwatched (the audit's P2L-02, 2026-12-10). Back in `LockedLiquid`, the engine judges each again from both
    /// chains: lost once that claim confirms, or refunded at the lock height if the coin is still ours. The signer refunds only
    /// once its own read shows the taker's lock refunded, so this can't take both sides.
    fn reopen_lost_p2l(&self) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        let done: Option<i64> =
            tx.query_row("SELECT value FROM flags WHERE name = 'reopened_lost_p2l'", [], |r| r.get(0)).optional()?;
        if done.is_some() {
            return Ok(());
        }
        let mut lost = vec![];
        {
            let mut stmt = tx.prepare("SELECT swap, terms, state FROM swaps")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
            for row in rows {
                let (swap, t, s) = row?;
                let terms: Terms = from_json(&t)?;
                if terms.direction == Direction::P2L && from_json::<State>(&s)? == (State::Done { outcome: Outcome::Lost }) {
                    lost.push(swap);
                }
            }
        }
        for swap in &lost {
            tx.execute("UPDATE swaps SET state = ?1 WHERE swap = ?2", params![json(&State::LockedLiquid)?, swap])?;
        }
        tx.execute("INSERT INTO flags (name, value) VALUES ('reopened_lost_p2l', ?1)", params![lost.len() as i64])?;
        tx.commit()?;
        Ok(())
    }

    /// Register a new swap. Refuses a payment swap ever seen before, forever: a used preimage is public.
    pub fn accept(&self, terms: &Terms, state: &State) -> Result<bool> {
        let added = self.conn.execute(
            "INSERT OR IGNORE INTO swaps (swap, terms, state) VALUES (?1, ?2, ?3)",
            params![terms.swap_id().as_slice(), json(terms)?, json(state)?],
        )?;
        Ok(added == 1)
    }

    pub fn state(&self, swap: &[u8; 32]) -> Result<Option<(Terms, State)>> {
        let row: Option<(String, String)> = self
            .conn
            .query_row("SELECT terms, state FROM swaps WHERE swap = ?1", params![swap.as_slice()], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        row.map(|(t, s)| Ok((from_json(&t)?, from_json(&s)?))).transpose()
    }

    /// Swaps not yet finished, for restart and for each tick.
    pub fn open_swaps(&self) -> Result<Vec<(Terms, State)>> {
        let mut stmt = self.conn.prepare("SELECT terms, state FROM swaps")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut out = vec![];
        for row in rows {
            let (t, s) = row?;
            let state: State = from_json(&s)?;
            if !matches!(state, State::Done { .. } | State::Abandoned) {
                out.push((from_json(&t)?, state));
            }
        }
        Ok(out)
    }

    /// Commit a new state together with the actions it requires, atomically, before attempting any of them.
    pub fn commit_step(&self, swap: &[u8; 32], state: &State, actions: &[Action]) -> Result<Vec<i64>> {
        let tx = self.conn.unchecked_transaction()?;
        // Final, because the signer has refused this swap for good. An engine pass that read it earlier can't bring it back.
        let current: Option<String> =
            tx.query_row("SELECT state FROM swaps WHERE swap = ?1", params![swap.as_slice()], |r| r.get(0)).optional()?;
        if current.as_deref() == Some(json(&State::Abandoned)?.as_str()) {
            return Ok(vec![]);
        }
        tx.execute("UPDATE swaps SET state = ?1 WHERE swap = ?2", params![json(state)?, swap.as_slice()])?;
        if matches!(state, State::Done { .. }) {
            tx.execute("INSERT OR IGNORE INTO finished (swap, at_secs) VALUES (?1, ?2)", params![swap.as_slice(), now_secs() as i64])?;
        }
        let mut ids = vec![];
        for action in actions {
            tx.execute("INSERT INTO intents (swap, action) VALUES (?1, ?2)", params![swap.as_slice(), json(action)?])?;
            ids.push(tx.last_insert_rowid());
        }
        tx.commit()?;
        Ok(ids)
    }

    /// What one step cost, for the report, in L-BTC sats and POL gwei. Counted once, because a retry sends the same step again.
    pub fn record_cost(&self, swap: &[u8; 32], kind: &str, lbtc_sats: u64, polygon_gwei: i64) -> Result<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO costs (swap, kind, at_secs, lbtc_sats, polygon_gwei) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![swap.as_slice(), kind, now_secs() as i64, lbtc_sats as i64, polygon_gwei],
        )?;
        Ok(())
    }

    /// Every finished swap, and every recorded cost. Swaps from before this was recorded have no day.
    pub fn report(&self) -> Result<Report> {
        let mut report = Report::default();
        let mut query = self.conn.prepare(
            "SELECT s.terms, s.state, f.at_secs FROM swaps s LEFT JOIN finished f ON f.swap = s.swap",
        )?;
        let rows = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?)))?;
        for row in rows {
            let (terms, state, at) = row?;
            let terms: Terms = from_json(&terms)?;
            let outcome = match from_json::<State>(&state)? {
                State::Done { outcome } => outcome,
                State::Abandoned => {
                    report.abandoned += 1;
                    continue;
                }
                _ => {
                    report.open += 1;
                    continue;
                }
            };
            let day = at.map(|secs| day_of(secs as u64));
            let line = report.swaps.entry((day, format!("{:?}", terms.direction), format!("{outcome:?}"))).or_default();
            line.swaps += 1;
            if outcome == Outcome::Completed {
                // Liquid amounts have two more decimals than USDT0's.
                let (liquid, polygon) = (i128::from(terms.liquid_amount / 100), i128::from(terms.polygon_amount));
                line.volume += liquid.max(polygon);
                line.spread += match terms.direction {
                    Direction::L2P => liquid - polygon,
                    Direction::P2L => polygon - liquid,
                };
            }
        }
        let mut query = self.conn.prepare("SELECT at_secs, lbtc_sats, polygon_gwei FROM costs")?;
        let rows = query.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))?;
        for row in rows {
            let (at, sats, gwei) = row?;
            let line = report.costs.entry(day_of(at as u64)).or_default();
            line.0 += sats as u64;
            line.1 += gwei;
        }
        Ok(report)
    }

    /// Keep the exact lock transaction, before its first broadcast, so a retry can only ever send the same one.
    pub fn store_lock_tx(&self, swap: &[u8; 32], raw_tx: &[u8]) -> Result<()> {
        if let Some(existing) = self.stored_lock_tx(swap)? {
            if existing != raw_tx {
                return Err(StoreError("a different lock transaction is already stored for this swap".into()));
            }
            return Ok(());
        }
        let updated = self.conn.execute(
            "UPDATE intents SET stored_tx = ?1 WHERE id = (SELECT id FROM intents WHERE swap = ?2 AND action LIKE '%LockLiquid%' ORDER BY id LIMIT 1)",
            params![raw_tx, swap.as_slice()],
        )?;
        if updated == 1 {
            Ok(())
        } else {
            Err(StoreError("no lock intent for this swap".into()))
        }
    }

    pub fn stored_lock_tx(&self, swap: &[u8; 32]) -> Result<Option<Vec<u8>>> {
        Ok(self
            .conn
            .query_row(
                "SELECT stored_tx FROM intents WHERE swap = ?1 AND stored_tx IS NOT NULL ORDER BY id LIMIT 1",
                params![swap.as_slice()],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn finish_intent(&self, id: i64) -> Result<()> {
        self.conn.execute("UPDATE intents SET finished = 1 WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Intents that may or may not have happened, which a restart must reconcile against the chains.
    pub fn unfinished_intents(&self) -> Result<Vec<(i64, [u8; 32], Action)>> {
        let mut stmt = self.conn.prepare("SELECT id, swap, action FROM intents WHERE finished = 0 ORDER BY id")?;
        let rows =
            stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?, r.get::<_, String>(2)?)))?;
        let mut out = vec![];
        for row in rows {
            let (id, swap, action) = row?;
            let swap: [u8; 32] = swap.try_into().map_err(|_| StoreError("bad swap in store".into()))?;
            out.push((id, swap, from_json(&action)?));
        }
        Ok(out)
    }

    /// The full terms for a swap, in whatever form the daemon keeps them.
    pub fn set_details(&self, swap: &[u8; 32], body: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO details (swap, body) VALUES (?1, ?2) ON CONFLICT(swap) DO UPDATE SET body = ?2",
            params![swap.as_slice(), body],
        )?;
        Ok(())
    }

    pub fn details(&self, swap: &[u8; 32]) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT body FROM details WHERE swap = ?1", params![swap.as_slice()], |r| r.get(0))
            .optional()?)
    }

    /// Remember the swap's coin the first time it is seen, because a spent coin can't be found at its address any more.
    pub fn remember_coin(&self, swap: &[u8; 32], txid: &str, vout: u32) -> Result<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO seen_coins (swap, txid, vout) VALUES (?1, ?2, ?3)",
            params![swap.as_slice(), txid, vout],
        )?;
        Ok(())
    }

    pub fn seen_coin(&self, swap: &[u8; 32]) -> Result<Option<(String, u32)>> {
        Ok(self
            .conn
            .query_row("SELECT txid, vout FROM seen_coins WHERE swap = ?1", params![swap.as_slice()], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?)
    }

    /// The last Liquid tip seen, kept across restarts so a rollback during downtime is still noticed.
    pub fn last_tip(&self) -> Result<Option<(u32, String)>> {
        Ok(self
            .conn
            .query_row("SELECT height, hash FROM last_tip WHERE id = 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?)
    }

    pub fn set_last_tip(&self, height: u32, hash: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO last_tip (id, height, hash) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET height = ?1, hash = ?2",
            params![height, hash],
        )?;
        Ok(())
    }

    /// Latch a rollback alarm. Only an operator clears it. Clearing also forgets the last tip seen, because that block
    /// may no longer exist, and comparing against it would raise the alarm again straight away.
    pub fn set_rollback(&self, on: bool) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO flags (name, value) VALUES ('rollback', ?1) ON CONFLICT(name) DO UPDATE SET value = ?1",
            params![on as i64],
        )?;
        if !on {
            tx.execute("DELETE FROM last_tip", [])?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn rollback(&self) -> Result<bool> {
        let value: Option<i64> =
            self.conn.query_row("SELECT value FROM flags WHERE name = 'rollback'", [], |r| r.get(0)).optional()?;
        Ok(value == Some(1))
    }

    /// The operator's pause: no new swaps, while open ones carry on. Set and cleared only by the operator.
    pub fn set_paused(&self, on: bool) -> Result<()> {
        self.conn.execute(
            "INSERT INTO flags (name, value) VALUES ('paused', ?1) ON CONFLICT(name) DO UPDATE SET value = ?1",
            params![on as i64],
        )?;
        Ok(())
    }

    pub fn paused(&self) -> Result<bool> {
        let value: Option<i64> =
            self.conn.query_row("SELECT value FROM flags WHERE name = 'paused'", [], |r| r.get(0)).optional()?;
        Ok(value == Some(1))
    }
}

/// One signed Polygon transaction, as the ledger keeps it: its nonce, the hash of the call it carries (destination, value and
/// data), its latest signed bytes and the fees they pay, which a replacement must outbid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedCall {
    pub nonce: u64,
    pub call: [u8; 32],
    pub raw: Vec<u8>,
    pub max_fee: u128,
    pub priority_fee: u128,
}

/// What a trade traded, as the signer signed it: `side` is the taker's, "buy" or "sell"; `give` and `got` what the taker gave and
/// got, in base units of each asset; `fee` in sats, ours; `hedge` the price we could hedge at then, L-USDt base units per BTC.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TradeTerms {
    pub side: String,
    pub give: u64,
    pub got: u64,
    pub fee: u64,
    pub hedge: u64,
}

/// A signed trade, for the report.
#[derive(Debug, Clone)]
pub struct TradeRow {
    pub id: String,
    pub at_secs: u64,
    pub usdt: u64,
    pub raw_tx: Vec<u8>,
    pub terms: Option<TradeTerms>,
}

/// The signer's ledger, in its own file. It answers `policy::Ledger` and persists each record before signing.
pub struct SignerLedger {
    conn: Connection,
}

impl SignerLedger {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = open(
            path,
            "CREATE TABLE IF NOT EXISTS records (swap BLOB PRIMARY KEY, record TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS locks (at_secs INTEGER NOT NULL, amount INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS lock_txs (swap BLOB PRIMARY KEY, raw_tx BLOB NOT NULL);
             CREATE TABLE IF NOT EXISTS adaptors (swap BLOB PRIMARY KEY, body TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS fee_coins (swap BLOB PRIMARY KEY, outpoint TEXT NOT NULL UNIQUE);
             CREATE TABLE IF NOT EXISTS used_coins (outpoint TEXT PRIMARY KEY);
             CREATE TABLE IF NOT EXISTS pending_top_up (id INTEGER PRIMARY KEY CHECK (id = 1), raw_tx BLOB NOT NULL);
             CREATE TABLE IF NOT EXISTS pending_withdrawal (id INTEGER PRIMARY KEY CHECK (id = 1), raw_tx BLOB NOT NULL);
             CREATE TABLE IF NOT EXISTS addresses (idx INTEGER PRIMARY KEY, swap BLOB UNIQUE);
             CREATE TABLE IF NOT EXISTS trade_offers (id TEXT PRIMARY KEY, body TEXT NOT NULL, until_secs INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS trade_holds (outpoint TEXT PRIMARY KEY, offer TEXT NOT NULL, until_secs INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS trades (id TEXT PRIMARY KEY, at_secs INTEGER NOT NULL, usdt INTEGER NOT NULL, raw_tx BLOB NOT NULL);
             CREATE TABLE IF NOT EXISTS trade_terms (
                 id TEXT PRIMARY KEY, side TEXT NOT NULL, give INTEGER NOT NULL, got INTEGER NOT NULL, fee INTEGER NOT NULL,
                 hedge INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS nonces (
                 nonce INTEGER PRIMARY KEY, call BLOB NOT NULL, swap BLOB, raw_tx BLOB NOT NULL,
                 max_fee TEXT NOT NULL, priority_fee TEXT NOT NULL
             );",
        )?;
        Ok(Self { conn })
    }

    /// The one Liquid lock signed for this swap, if any. A retry gets these exact bytes, so we can't pay twice.
    pub fn lock_tx(&self, swap: &[u8; 32]) -> Result<Option<Vec<u8>>> {
        Ok(self
            .conn
            .query_row("SELECT raw_tx FROM lock_txs WHERE swap = ?1", params![swap.as_slice()], |r| r.get(0))
            .optional()?)
    }

    /// The adapter session's result together with the record that says so. Losing this after a lock would lose the
    /// taker's coin, so it is fsynced before the Polygon lock or our share can happen.
    pub fn commit_adaptor(&self, swap: &[u8; 32], record: &SwapRecord, body: &str) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("INSERT INTO adaptors (swap, body) VALUES (?1, ?2)", params![swap.as_slice(), body])?;
        tx.execute(
            "INSERT INTO records (swap, record) VALUES (?1, ?2) ON CONFLICT(swap) DO UPDATE SET record = ?2",
            params![swap.as_slice(), json(record)?],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn adaptor(&self, swap: &[u8; 32]) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT body FROM adaptors WHERE swap = ?1", params![swap.as_slice()], |r| r.get(0))
            .optional()?)
    }

    /// Give this swap one fee coin. An adapter signature commits to the exact inputs, so the coin must never be spent on
    /// anything else, or the claim it signs would become invalid. Refuses a coin that is already taken.
    pub fn reserve_fee_coin(&self, swap: &[u8; 32], outpoint: &str) -> Result<bool> {
        let added = self.conn.execute(
            "INSERT OR IGNORE INTO fee_coins (swap, outpoint) VALUES (?1, ?2)",
            params![swap.as_slice(), outpoint],
        )?;
        Ok(added == 1)
    }

    /// An address index for our own coins, recorded before anything pays it, so the wallet always reads it. A swap keeps one
    /// index, so a retried claim or refund pays the same address. Without a swap, each call gives a new one. Index 0 is the
    /// wallet's own address and is never handed out here.
    pub fn address_index(&self, swap: Option<&[u8; 32]>) -> Result<u32> {
        if let Some(swap) = swap {
            let known: Option<u32> = self
                .conn
                .query_row("SELECT idx FROM addresses WHERE swap = ?1", params![swap.as_slice()], |r| r.get(0))
                .optional()?;
            if let Some(idx) = known {
                return Ok(idx);
            }
        }
        let next: u32 = self.conn.query_row("SELECT COALESCE(MAX(idx), 0) + 1 FROM addresses", [], |r| r.get(0))?;
        self.conn.execute("INSERT INTO addresses (idx, swap) VALUES (?1, ?2)", params![next, swap.map(|s| s.to_vec())])?;
        Ok(next)
    }

    /// Every index handed out, in order.
    pub fn address_indexes(&self) -> Result<Vec<u32>> {
        let mut stmt = self.conn.prepare("SELECT idx FROM addresses ORDER BY idx")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn fee_coin(&self, swap: &[u8; 32]) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT outpoint FROM fee_coins WHERE swap = ?1", params![swap.as_slice()], |r| r.get(0))
            .optional()?)
    }

    pub fn is_reserved(&self, outpoint: &str) -> Result<bool> {
        let found: Option<i64> = self
            .conn
            .query_row("SELECT 1 FROM fee_coins WHERE outpoint = ?1", params![outpoint], |r| r.get(0))
            .optional()?;
        Ok(found.is_some())
    }

    /// Whether a signed payment already spends this coin. A node's coin list can lag behind what we've signed, and a lock that
    /// reused a coin could never land, because a retry must send the same bytes. A rollback that drops such a payment leaves
    /// its coins marked, which is safe, and is for the operator to sort out.
    pub fn is_used(&self, outpoint: &str) -> Result<bool> {
        let found: Option<i64> = self
            .conn
            .query_row("SELECT 1 FROM used_coins WHERE outpoint = ?1", params![outpoint], |r| r.get(0))
            .optional()?;
        Ok(found.is_some())
    }

    // ---- Trades on Liquid (docs/lbtc.md): a firm offer holds its coins for a minute at most; a signed trade spends them ----

    /// Hold these coins for a firm offer until `until_secs`, with the offer's terms, all at once, or none if any is already held by
    /// an offer that hasn't expired. Expired holds are dropped first.
    pub fn hold_trade_coins(&self, id: &str, body: &str, outpoints: &[String], now_secs: u64, until_secs: u64) -> Result<bool> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("DELETE FROM trade_holds WHERE until_secs < ?1", params![now_secs as i64])?;
        for o in outpoints {
            let held: Option<i64> = tx.query_row("SELECT 1 FROM trade_holds WHERE outpoint = ?1", params![o], |r| r.get(0)).optional()?;
            if held.is_some() {
                return Ok(false);
            }
        }
        for o in outpoints {
            tx.execute("INSERT INTO trade_holds (outpoint, offer, until_secs) VALUES (?1, ?2, ?3)", params![o, id, until_secs as i64])?;
        }
        tx.execute("INSERT INTO trade_offers (id, body, until_secs) VALUES (?1, ?2, ?3)", params![id, body, until_secs as i64])?;
        tx.commit()?;
        Ok(true)
    }

    /// Whether a firm offer holds this coin now.
    pub fn is_trade_held(&self, outpoint: &str, now_secs: u64) -> Result<bool> {
        let found: Option<i64> = self
            .conn
            .query_row("SELECT 1 FROM trade_holds WHERE outpoint = ?1 AND until_secs >= ?2", params![outpoint, now_secs as i64], |r| r.get(0))
            .optional()?;
        Ok(found.is_some())
    }

    /// A firm offer's terms and expiry.
    pub fn trade_offer(&self, id: &str) -> Result<Option<(String, u64)>> {
        Ok(self
            .conn
            .query_row("SELECT body, until_secs FROM trade_offers WHERE id = ?1", params![id], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64)))
            .optional()?)
    }

    /// The trade signed for this offer, if any: a retry gets these exact bytes.
    pub fn signed_trade(&self, id: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.conn.query_row("SELECT raw_tx FROM trades WHERE id = ?1", params![id], |r| r.get(0)).optional()?)
    }

    /// A firm offer its taker replaced with a new one: its coins free again at once, and the offer gone, so nothing can be signed
    /// against it any more. Not once signed: then it is a trade, and stays one. Whether it was released.
    pub fn release_trade(&self, id: &str) -> Result<bool> {
        let tx = self.conn.unchecked_transaction()?;
        let signed: Option<i64> = tx.query_row("SELECT 1 FROM trades WHERE id = ?1", params![id], |r| r.get(0)).optional()?;
        if signed.is_some() {
            return Ok(false);
        }
        tx.execute("DELETE FROM trade_holds WHERE offer = ?1", params![id])?;
        let gone = tx.execute("DELETE FROM trade_offers WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(gone > 0)
    }

    /// A trade signed: kept, its coins marked used so nothing else spends them, and its holds released, in one transaction before
    /// the signature leaves. `usdt` is its size in L-USDt base units, for the hourly limit; `terms`, what it traded, for the report.
    pub fn commit_trade(&self, id: &str, at_secs: u64, usdt: u64, raw_tx: &[u8], spends: &[String], terms: &TradeTerms) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO trade_terms (id, side, give, got, fee, hedge) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, terms.side, terms.give as i64, terms.got as i64, terms.fee as i64, terms.hedge as i64],
        )?;
        for o in spends {
            tx.execute("INSERT OR IGNORE INTO used_coins (outpoint) VALUES (?1)", params![o])?;
        }
        tx.execute("DELETE FROM trade_holds WHERE offer = ?1", params![id])?;
        tx.execute("INSERT INTO trades (id, at_secs, usdt, raw_tx) VALUES (?1, ?2, ?3, ?4)", params![id, at_secs as i64, usdt as i64, raw_tx])?;
        tx.commit()?;
        Ok(())
    }

    /// A signed trade that can never confirm, as the signer found from the chain: its coins free again, it no longer counts towards
    /// the hourly limit, and its offer is gone so it can't be signed again. Whether there was one.
    pub fn abort_trade(&self, id: &str, spends: &[String]) -> Result<bool> {
        let tx = self.conn.unchecked_transaction()?;
        let gone = tx.execute("DELETE FROM trades WHERE id = ?1", params![id])?;
        tx.execute("DELETE FROM trade_terms WHERE id = ?1", params![id])?;
        if gone > 0 {
            for o in spends {
                tx.execute("DELETE FROM used_coins WHERE outpoint = ?1", params![o])?;
            }
        }
        tx.execute("DELETE FROM trade_offers WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(gone > 0)
    }

    /// Every trade we signed, oldest first, for the report: with its terms, or `None` if signed before they were kept.
    pub fn trade_rows(&self) -> Result<Vec<TradeRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT t.id, t.at_secs, t.usdt, t.raw_tx, d.side, d.give, d.got, d.fee, d.hedge FROM trades t
             LEFT JOIN trade_terms d ON d.id = t.id ORDER BY t.at_secs",
        )?;
        let rows = stmt.query_map([], |r| {
            let side: Option<String> = r.get(4)?;
            Ok(TradeRow {
                id: r.get(0)?,
                at_secs: r.get::<_, i64>(1)? as u64,
                usdt: r.get::<_, i64>(2)? as u64,
                raw_tx: r.get(3)?,
                terms: match side {
                    Some(side) => Some(TradeTerms {
                        side,
                        give: r.get::<_, i64>(5)? as u64,
                        got: r.get::<_, i64>(6)? as u64,
                        fee: r.get::<_, i64>(7)? as u64,
                        hedge: r.get::<_, i64>(8)? as u64,
                    }),
                    None => None,
                },
            })
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// The coins live firm offers hold now.
    pub fn held_trade_coins(&self, now_secs: u64) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare("SELECT outpoint FROM trade_holds WHERE until_secs >= ?1")?;
        let rows = stmt.query_map(params![now_secs as i64], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// The transactions of the trades we signed since `since_secs`: their change is ours to spend before it confirms.
    pub fn trades_since(&self, since_secs: u64) -> Result<Vec<Vec<u8>>> {
        let mut stmt = self.conn.prepare("SELECT raw_tx FROM trades WHERE at_secs >= ?1")?;
        let rows = stmt.query_map(params![since_secs as i64], |r| r.get(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    /// L-USDt base units traded since `since_secs`.
    pub fn traded_since(&self, since_secs: u64) -> Result<u64> {
        let total: i64 = self.conn.query_row("SELECT COALESCE(SUM(usdt), 0) FROM trades WHERE at_secs >= ?1", params![since_secs as i64], |r| r.get(0))?;
        Ok(total as u64)
    }

    /// The fee coin top-up signed and not yet seen confirmed. A retry sends these bytes.
    pub fn pending_top_up(&self) -> Result<Option<Vec<u8>>> {
        Ok(self.conn.query_row("SELECT raw_tx FROM pending_top_up WHERE id = 1", [], |r| r.get(0)).optional()?)
    }

    pub fn set_pending_top_up(&self, raw_tx: &[u8], spends: &[String]) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        for outpoint in spends {
            tx.execute("INSERT OR IGNORE INTO used_coins (outpoint) VALUES (?1)", params![outpoint])?;
        }
        tx.execute("INSERT OR REPLACE INTO pending_top_up (id, raw_tx) VALUES (1, ?1)", params![raw_tx])?;
        tx.commit()?;
        Ok(())
    }

    pub fn clear_pending_top_up(&self) -> Result<()> {
        self.conn.execute("DELETE FROM pending_top_up", [])?;
        Ok(())
    }

    /// What is signed at a Polygon nonce.
    pub fn nonce_call(&self, nonce: u64) -> Result<Option<SignedCall>> {
        let row = self
            .conn
            .query_row(
                "SELECT nonce, call, raw_tx, max_fee, priority_fee FROM nonces WHERE nonce = ?1",
                params![nonce as i64],
                signed_call_row,
            )
            .optional()?;
        row.transpose()
    }

    /// The nonce a swap's call of this hash was given, if it was signed before.
    pub fn nonce_of_call(&self, call: &[u8; 32]) -> Result<Option<u64>> {
        Ok(self
            .conn
            .query_row("SELECT nonce FROM nonces WHERE call = ?1", params![call.as_slice()], |r| r.get::<_, i64>(0))
            .optional()?
            .map(|n| n as u64))
    }

    /// The next nonce never yet given to a call.
    pub fn next_nonce(&self) -> Result<u64> {
        let next: i64 = self.conn.query_row("SELECT COALESCE(MAX(nonce) + 1, 0) FROM nonces", [], |r| r.get(0))?;
        Ok(next as u64)
    }

    /// Every signed transaction at or above `from`, lowest nonce first: what may still be pending.
    pub fn signed_from(&self, from: u64) -> Result<Vec<SignedCall>> {
        let mut stmt = self
            .conn
            .prepare("SELECT nonce, call, raw_tx, max_fee, priority_fee FROM nonces WHERE nonce >= ?1 ORDER BY nonce")?;
        let rows = stmt.query_map(params![from as i64], signed_call_row)?;
        let mut out = vec![];
        for row in rows {
            out.push(row??);
        }
        Ok(out)
    }

    /// P→L swaps we have locked on Liquid and not yet settled, by claiming the taker's lock or refunding our coin. Each needs
    /// POL for its claim's gas until then.
    pub fn unsettled_p2l_locks(&self) -> Result<u64> {
        let mut stmt = self.conn.prepare("SELECT record FROM records")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut count = 0;
        for row in rows {
            let record: SwapRecord = serde_json::from_str(&row?).map_err(|e| StoreError(e.to_string()))?;
            if record.direction == Some(Direction::P2L) && record.locked_amount > 0 && !record.polygon_claimed && !record.liquid_refunded {
                count += 1;
            }
        }
        Ok(count)
    }

    /// The operator's Liquid withdrawal signed and not yet seen confirmed. A retry sends these bytes, so a withdrawal whose
    /// broadcast failed is sent again rather than paid twice, and its coins stay marked meanwhile.
    pub fn pending_withdrawal(&self) -> Result<Option<Vec<u8>>> {
        Ok(self.conn.query_row("SELECT raw_tx FROM pending_withdrawal WHERE id = 1", [], |r| r.get(0)).optional()?)
    }

    pub fn set_pending_withdrawal(&self, raw_tx: &[u8], spends: &[String]) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        for outpoint in spends {
            tx.execute("INSERT OR IGNORE INTO used_coins (outpoint) VALUES (?1)", params![outpoint])?;
        }
        tx.execute("INSERT OR REPLACE INTO pending_withdrawal (id, raw_tx) VALUES (1, ?1)", params![raw_tx])?;
        tx.commit()?;
        Ok(())
    }

    pub fn clear_pending_withdrawal(&self) -> Result<()> {
        self.conn.execute("DELETE FROM pending_withdrawal", [])?;
        Ok(())
    }

    /// Persist, and fsync, before the signature leaves the signer.
    pub fn commit(
        &self,
        swap: &[u8; 32],
        record: &SwapRecord,
        newly_locked: Option<(u64, u64)>,
        lock_tx: Option<&[u8]>,
        spends: &[String],
        polygon: Option<&SignedCall>,
    ) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        // A Polygon transaction: its nonce keeps one call forever, and the latest bytes signed for it (docs/design.md
        // section 4.2). The caller has checked `policy::nonce_rule`; the database refuses a second call at a nonce anyway.
        if let Some(signed) = polygon {
            let nonce = signed.nonce as i64;
            let existing: Option<Vec<u8>> =
                tx.query_row("SELECT call FROM nonces WHERE nonce = ?1", params![nonce], |r| r.get(0)).optional()?;
            let (max_fee, priority) = (signed.max_fee.to_string(), signed.priority_fee.to_string());
            match existing {
                Some(c) if c.as_slice() != signed.call.as_slice() => {
                    return Err(StoreError(format!("nonce {nonce} already carries another call")))
                }
                Some(_) => {
                    tx.execute(
                        "UPDATE nonces SET raw_tx = ?1, max_fee = ?2, priority_fee = ?3 WHERE nonce = ?4",
                        params![signed.raw, max_fee, priority, nonce],
                    )?;
                }
                None => {
                    tx.execute(
                        "INSERT INTO nonces (nonce, call, swap, raw_tx, max_fee, priority_fee) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![nonce, signed.call.as_slice(), swap.as_slice(), signed.raw, max_fee, priority],
                    )?;
                }
            }
        }
        for outpoint in spends {
            tx.execute("INSERT OR IGNORE INTO used_coins (outpoint) VALUES (?1)", params![outpoint])?;
        }
        if let Some(raw) = lock_tx {
            tx.execute("INSERT INTO lock_txs (swap, raw_tx) VALUES (?1, ?2)", params![swap.as_slice(), raw])?;
        }
        tx.execute(
            "INSERT INTO records (swap, record) VALUES (?1, ?2) ON CONFLICT(swap) DO UPDATE SET record = ?2",
            params![swap.as_slice(), json(record)?],
        )?;
        if let Some((at, amount)) = newly_locked {
            tx.execute("INSERT INTO locks (at_secs, amount) VALUES (?1, ?2)", params![at as i64, amount as i64])?;
        }
        tx.commit()?;
        Ok(())
    }
}

impl Ledger for SignerLedger {
    /// A read failure must refuse, so an unreadable record looks like an already-locked swap with a claim on it.
    fn record(&self, swap: &[u8; 32]) -> SwapRecord {
        let row: rusqlite::Result<Option<String>> = self
            .conn
            .query_row("SELECT record FROM records WHERE swap = ?1", params![swap.as_slice()], |r| r.get(0))
            .optional();
        match row {
            Ok(None) => SwapRecord::default(),
            Ok(Some(text)) => from_json(&text).unwrap_or_else(|_| fail_closed()),
            Err(_) => fail_closed(),
        }
    }

    fn locked_in_window(&self, now_secs: u64, window_secs: u64) -> u64 {
        let since = now_secs.saturating_sub(window_secs) as i64;
        self.conn
            .query_row("SELECT COALESCE(SUM(amount), 0) FROM locks WHERE at_secs > ?1", params![since], |r| {
                r.get::<_, i64>(0)
            })
            .map(|sum| sum as u64)
            .unwrap_or(u64::MAX)
    }
}

fn signed_call_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Result<SignedCall>> {
    let (nonce, call, raw, max_fee, priority): (i64, Vec<u8>, Vec<u8>, String, String) =
        (r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?);
    Ok((|| {
        Ok(SignedCall {
            nonce: nonce as u64,
            call: call.try_into().map_err(|_| StoreError("bad call hash in ledger".into()))?,
            raw,
            max_fee: max_fee.parse().map_err(|_| StoreError("bad fee in ledger".into()))?,
            priority_fee: priority.parse().map_err(|_| StoreError("bad fee in ledger".into()))?,
        })
    })())
}

fn fail_closed() -> SwapRecord {
    SwapRecord {
        direction: Some(crate::engine::Direction::P2L),
        locked_amount: u64::MAX,
        deadline_time: 0,
        deadline_block: 0,
        gas_drop: 0,
        polygon_claimed: true,
        liquid_refunded: false,
        adaptor_held: true,
        early_refunded: true,
    }
}
