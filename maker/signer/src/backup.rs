//! The maker's backup: one zip of its keys, databases and configs, encrypted with age to the operator's public key, written to a
//! folder and replaced whenever any of them changes. The private key stays on the machine that keeps the backups, so the file can be
//! world-readable and copied off as any user (the user's decisions, 2026-12-10). And its restore, into an empty maker folder.
//!
//! In the zip: `keys/<file>` for each key; `signer.db` and `maker.db`, the signer's ledger and the maker's database wherever their
//! configs put them (on another disk, say), each a consistent copy made with SQLite's `VACUUM INTO` while the services run,
//! including what is still in the write-ahead log; `<name>.json` for each config in the maker's folder; `hooks.conf` from the
//! folder above if there is one; and `backup.json`, which says what it is. A restore puts each database where its restored config
//! says.

use std::collections::BTreeMap;
use std::io::{Cursor, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// In `signer.json`: where the backup goes and who can open it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupConfig {
    /// The folder the backup is written to. The file is `liq2any-<maker folder's name>.zip.age`, mode 644.
    pub dir: PathBuf,
    /// An age public key (`age1…`), from `age-keygen` on the machine that keeps the backups.
    pub recipient: String,
    /// A change to a key, a config or the signer's ledger is backed up within seconds. The maker's database changes far more
    /// often, so a change to it alone waits until this long after the last backup, to spare the disk.
    #[serde(default = "default_maker_every")]
    pub maker_every_secs: u64,
}

fn default_maker_every() -> u64 {
    300
}

/// How often the files are looked at.
const POLL: Duration = Duration::from_secs(5);
const FORMAT: u32 = 1;
const MANIFEST: &str = "backup.json";
const HOOKS: &str = "hooks.conf";
/// More than any real maker's files; a zip that says otherwise is refused before anything is unpacked.
const MAX_ENTRIES: usize = 64;
const MAX_TOTAL: u64 = 4 << 30;

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Manifest {
    format: u32,
    /// The maker folder's name, `main` or `test`.
    folder: String,
    /// Unix seconds.
    created_at: u64,
}

const SIGNER_DB: &str = "signer.db";
const MAKER_DB: &str = "maker.db";

/// What a backup is made from.
pub struct Sources {
    /// The maker's folder: its configs are here.
    pub folder: PathBuf,
    pub keys_dir: PathBuf,
    /// The signer's own ledger: a change to it is backed up at once.
    pub ledger: PathBuf,
}

/// A database's path as a config names it: relative to the maker's folder, or absolute.
fn db_path(folder: &Path, config: &serde_json::Value, field: &str) -> Option<PathBuf> {
    config.get(field)?.as_str().map(|p| folder.join(p))
}

impl Sources {
    fn name(&self) -> String {
        self.folder
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "maker".into())
    }

    /// The maker's database, from `maker.json`'s `db`, read each time, so a moved database is followed.
    fn maker_db(&self) -> Option<PathBuf> {
        let text = std::fs::read(self.folder.join("maker.json")).ok()?;
        db_path(&self.folder, &serde_json::from_slice(&text).ok()?, "db").filter(|p| p.is_file())
    }

    /// The databases there are: the ledger is made when the signer first reaches the chains, so a first backup may come before it.
    fn databases(&self) -> Vec<(&'static str, PathBuf)> {
        let mut out = vec![];
        out.extend(
            Some(self.ledger.clone())
                .filter(|p| p.is_file())
                .map(|p| (SIGNER_DB, p)),
        );
        out.extend(self.maker_db().map(|p| (MAKER_DB, p)));
        out
    }

    fn hooks(&self) -> Option<PathBuf> {
        let p = self.folder.parent()?.join(HOOKS);
        p.is_file().then_some(p)
    }

    /// Top-level files of the folder with this extension, sorted.
    fn top(&self, ext: &str) -> Result<Vec<PathBuf>, String> {
        let mut out = vec![];
        for e in std::fs::read_dir(&self.folder)
            .map_err(|e| format!("{}: {e}", self.folder.display()))?
        {
            let p = e.map_err(|e| e.to_string())?.path();
            if p.is_file()
                && p.extension().is_some_and(|x| x == ext)
                && p.file_name()
                    .is_some_and(|n| plain_name(&n.to_string_lossy()))
            {
                out.push(p);
            }
        }
        out.sort();
        Ok(out)
    }

    fn keys(&self) -> Result<Vec<PathBuf>, String> {
        let mut out = vec![];
        for e in std::fs::read_dir(&self.keys_dir)
            .map_err(|e| format!("{}: {e}", self.keys_dir.display()))?
        {
            let p = e.map_err(|e| e.to_string())?.path();
            if p.is_file()
                && p.file_name()
                    .is_some_and(|n| plain_name(&n.to_string_lossy()))
            {
                out.push(p);
            }
        }
        out.sort();
        Ok(out)
    }

    /// Each file's size and modification time, a database's write-ahead log included, split into what is backed up at once
    /// (keys, configs, the ledger, hooks) and the other databases.
    fn fingerprint(&self) -> Result<(Vec<Stamp>, Vec<Stamp>), String> {
        let mut now = vec![];
        let mut later = vec![];
        for p in self
            .keys()?
            .iter()
            .chain(&self.top("json")?)
            .chain(self.hooks().as_ref())
        {
            now.push(stamp(p));
        }
        for (name, db) in self.databases() {
            let into = if name == SIGNER_DB {
                &mut now
            } else {
                &mut later
            };
            into.push(stamp(&db));
            into.push(stamp(&wal(&db)));
        }
        Ok((now, later))
    }

    /// The zip, unencrypted.
    fn zip(&self, created_at: u64) -> Result<Vec<u8>, String> {
        let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        for p in self.keys()? {
            files.insert(
                format!("keys/{}", file_name(&p)),
                std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?,
            );
        }
        for p in self.top("json")? {
            files.insert(
                file_name(&p),
                std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?,
            );
        }
        if let Some(p) = self.hooks() {
            files.insert(
                HOOKS.into(),
                std::fs::read(&p).map_err(|e| format!("{}: {e}", p.display()))?,
            );
        }
        for (name, db) in self.databases() {
            files.insert(name.into(), snapshot(&db)?);
        }
        let manifest = Manifest {
            format: FORMAT,
            folder: self.name(),
            created_at,
        };
        files.insert(
            MANIFEST.into(),
            serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?,
        );
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        // A fixed time, so the zip says nothing the manifest doesn't, and the same files make the same bytes.
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .unix_permissions(0o600);
        for (name, bytes) in files {
            zip.start_file(name, options).map_err(|e| e.to_string())?;
            zip.write_all(&bytes).map_err(|e| e.to_string())?;
        }
        Ok(zip.finish().map_err(|e| e.to_string())?.into_inner())
    }

    /// Where the backup goes in `dir`.
    pub fn target(&self, dir: &Path) -> PathBuf {
        dir.join(format!("liq2any-{}.zip.age", self.name()))
    }
}

type Stamp = (PathBuf, Option<(u64, SystemTime)>);

fn stamp(p: &Path) -> Stamp {
    (
        p.to_path_buf(),
        std::fs::metadata(p)
            .ok()
            .map(|m| (m.len(), m.modified().unwrap_or(UNIX_EPOCH))),
    )
}

fn wal(db: &Path) -> PathBuf {
    let mut s = db.as_os_str().to_owned();
    s.push("-wal");
    PathBuf::from(s)
}

fn file_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// A name the backup writes and the restore accepts: letters, digits, `.`, `_` and `-`, not starting with a dot.
fn plain_name(n: &str) -> bool {
    !n.is_empty()
        && n.len() <= 100
        && !n.starts_with('.')
        && n.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

/// A consistent copy of a database in use: `VACUUM INTO` a scratch file beside it (on its own disk, and private, as the database
/// itself is), read back and removed.
fn snapshot(db: &Path) -> Result<Vec<u8>, String> {
    let scratch = db.parent().unwrap_or(Path::new(".")).join(".backup");
    if !scratch.exists() {
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&scratch)
            .map_err(|e| format!("{}: {e}", scratch.display()))?;
    }
    let out = scratch.join(file_name(db));
    let _ = std::fs::remove_file(&out);
    let conn = rusqlite::Connection::open_with_flags(
        db,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("{}: {e}", db.display()))?;
    conn.busy_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?;
    conn.execute("VACUUM INTO ?1", [out.to_string_lossy()])
        .map_err(|e| format!("copying {}: {e}", db.display()))?;
    let bytes = std::fs::read(&out).map_err(|e| e.to_string());
    let _ = std::fs::remove_file(&out);
    bytes
}

/// The operator's age public key: post-quantum only (`age1pq1…`, ML-KEM-768 with X25519), as `age-keygen` makes by default
/// (the user's decision, 2026-12-10). The backup holds hot keys and may be kept for years, so a classic key, which a future
/// quantum computer could break, is refused.
pub type Recipient = age::pq::Recipient;

pub fn parse_recipient(s: &str) -> Result<Recipient, String> {
    let s = s.trim();
    if !s.starts_with("age1pq1") {
        return Err("backup.recipient must be a post-quantum age public key, age1pq1…: classic age1… keys are refused".into());
    }
    age::pq::Recipient::from_str(s)
        .map_err(|e| format!("backup.recipient isn't an age public key: {e}"))
}

/// Writes the backup now: encrypted, to a hidden file in `dir`, then renamed over the last one, so a copy taken at any moment is
/// whole. Returns the file written.
pub fn write(src: &Sources, dir: &Path, recipient: &Recipient) -> Result<PathBuf, String> {
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let plain = src.zip(created_at)?;
    let sealed = age::encrypt(recipient, &plain).map_err(|e| e.to_string())?;
    let target = src.target(dir);
    let tmp = dir.join(format!(".{}.tmp", file_name(&target)));
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o644)
            .open(&tmp)
            .map_err(|e| format!("{}: {e}", tmp.display()))?;
        f.write_all(&sealed).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    // The service's umask keeps new files private; encrypted, this one is meant to be read by whoever copies it off.
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644))
        .map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &target).map_err(|e| format!("{}: {e}", target.display()))?;
    Ok(target)
}

type Seen = (Vec<Stamp>, Vec<Stamp>);

/// Tables of the maker's database a change to which alone isn't worth a backup. `last_tip` is the rollback alarm's bookmark,
/// written at every look at Liquid even when the tip hasn't moved; a restored maker reads the tip from the chain again.
const IGNORED_TABLES: &[&str] = &["last_tip"];

#[derive(Debug, PartialEq)]
enum Due {
    No,
    /// First of all, or a key, a config or the ledger changed.
    Now,
    /// Only the maker's database changed, and `maker_every` has passed: written if its contents did, not just its bookmark.
    IfMakerChanged,
}

/// What to do: write at once when a key, a config or the ledger changed; when only the maker's database did, look again once
/// `maker_every` has passed since the last backup.
fn due(last: Option<&Seen>, now: &Seen, since: Option<Duration>, maker_every: Duration) -> Due {
    match last {
        None => Due::Now,
        Some((urgent, _)) if *urgent != now.0 => Due::Now,
        Some((_, other)) if *other != now.1 && since.is_none_or(|t| t >= maker_every) => {
            Due::IfMakerChanged
        }
        Some(_) => Due::No,
    }
}

/// A digest of the maker's database's contents, every table but `IGNORED_TABLES`, row by row, read in one transaction.
fn digest(db: &Path) -> Result<[u8; 32], String> {
    use rusqlite::types::ValueRef;
    use sha2::{Digest, Sha256};
    let conn =
        rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("{}: {e}", db.display()))?;
    conn.busy_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?;
    conn.execute_batch("BEGIN").map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let tables: Vec<String> = {
        let mut st = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .map_err(|e| e.to_string())?;
        let rows = st.query_map([], |r| r.get(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    for t in tables
        .iter()
        .filter(|t| !IGNORED_TABLES.contains(&t.as_str()))
    {
        h.update((t.len() as u64).to_le_bytes());
        h.update(t.as_bytes());
        let mut st = conn
            .prepare(&format!(
                "SELECT * FROM \"{}\" ORDER BY rowid",
                t.replace('"', "\"\"")
            ))
            .map_err(|e| e.to_string())?;
        let n = st.column_count();
        let mut rows = st.query([]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            h.update([0xff]);
            for i in 0..n {
                match row.get_ref(i).map_err(|e| e.to_string())? {
                    ValueRef::Null => h.update([0]),
                    ValueRef::Integer(v) => {
                        h.update([1]);
                        h.update(v.to_le_bytes());
                    }
                    ValueRef::Real(v) => {
                        h.update([2]);
                        h.update(v.to_bits().to_le_bytes());
                    }
                    ValueRef::Text(b) => {
                        h.update([3]);
                        h.update((b.len() as u64).to_le_bytes());
                        h.update(b);
                    }
                    ValueRef::Blob(b) => {
                        h.update([4]);
                        h.update((b.len() as u64).to_le_bytes());
                        h.update(b);
                    }
                }
            }
        }
    }
    let _ = conn.execute_batch("COMMIT");
    Ok(h.finalize().into())
}

/// Watches the files and writes the backup when they change, until the process ends. A failure is reported and tried again.
pub fn watch(src: Sources, cfg: BackupConfig, recipient: Recipient) {
    let maker_every = Duration::from_secs(cfg.maker_every_secs);
    let mut last: Option<Seen> = None;
    let mut written_at: Option<Instant> = None;
    // The maker's database's contents at the last backup.
    let mut written_digest: Option<[u8; 32]> = None;
    let mut failing = false;
    let maker_digest = |src: &Sources| src.maker_db().and_then(|db| digest(&db).ok());
    loop {
        match src.fingerprint() {
            Ok(now) => {
                let write_now = match due(
                    last.as_ref(),
                    &now,
                    written_at.map(|t| t.elapsed()),
                    maker_every,
                ) {
                    Due::No => false,
                    Due::Now => true,
                    // Unreadable, it is written, to be safe.
                    Due::IfMakerChanged => match maker_digest(&src) {
                        Some(d) if Some(d) == written_digest => {
                            // Only the bookmark moved: nothing to save, and not looked at again until the files change.
                            if let Some(l) = last.as_mut() {
                                l.1 = now.1.clone();
                            }
                            false
                        }
                        _ => true,
                    },
                };
                if write_now {
                    // Taken before the copy: a change between the two is written next time, never missed.
                    let d = maker_digest(&src);
                    match write(&src, &cfg.dir, &recipient) {
                        Ok(path) => {
                            if failing || last.is_none() {
                                println!("backup written to {}; replaced whenever the keys, configs or databases change", path.display());
                            }
                            failing = false;
                            // What was seen before writing: anything changed since is written next time.
                            last = Some(now);
                            written_at = Some(Instant::now());
                            written_digest = d;
                        }
                        Err(e) => {
                            if !failing {
                                eprintln!("backup failed, trying again: {e}");
                            }
                            failing = true;
                        }
                    }
                }
            }
            Err(e) => {
                if !failing {
                    eprintln!("backup failed, trying again: {e}");
                }
                failing = true;
            }
        }
        std::thread::sleep(POLL);
    }
}

/// `liq2any-signer restore <backup> <maker folder> [identity file]`: unpacks a backup into a maker folder that has no keys,
/// databases or configs yet. `backup` is the `.zip.age` file, opened with the age identity file (`age-keygen`'s output), or the
/// zip itself, already decrypted with `age -d`. Every name is checked and every database's integrity before anything is put in
/// place, and nothing already there is overwritten.
pub fn restore(backup: &Path, folder: &Path, identity: Option<&Path>) -> Result<String, String> {
    let raw = std::fs::read(backup).map_err(|e| format!("{}: {e}", backup.display()))?;
    let plain = if raw.starts_with(b"age-encryption.org/") {
        let id_path =
            identity.ok_or("this backup is encrypted: give the age identity file that opens it")?;
        let text =
            std::fs::read_to_string(id_path).map_err(|e| format!("{}: {e}", id_path.display()))?;
        let id = text
            .lines()
            .map(str::trim)
            .find(|l| l.starts_with("AGE-SECRET-KEY-"))
            .ok_or("no AGE-SECRET-KEY- line in the identity file")?;
        let id = age::pq::Identity::from_str(id).map_err(|e| {
            format!("the identity file's key: {e} (only post-quantum keys, AGE-SECRET-KEY-PQ-…, are taken)")
        })?;
        let opened = age::decrypt(&id, &raw);
        opened.map_err(|e| format!("can't decrypt the backup with this identity: {e}"))?
    } else if raw.starts_with(b"PK\x03\x04") {
        raw
    } else {
        return Err("not a liq2any backup: neither age-encrypted nor a zip".into());
    };
    let files = unpack(&plain)?;
    let manifest: Manifest =
        serde_json::from_slice(files.get(MANIFEST).ok_or("no backup.json in the zip")?)
            .map_err(|e| format!("backup.json: {e}"))?;
    if manifest.format != FORMAT {
        return Err(format!(
            "backup format {} isn't one this signer reads ({FORMAT})",
            manifest.format
        ));
    }
    if !files.keys().any(|n| n.starts_with("keys/")) || !files.contains_key("signer.json") {
        return Err("the backup has no keys or no signer.json".into());
    }

    // Where each file goes: the maker's folder, or for a database, where its restored config says.
    let config = |name: &str| {
        files
            .get(name)
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(b).ok())
            .unwrap_or_default()
    };
    let mut plan: Vec<(&String, PathBuf)> = vec![];
    for name in files.keys().filter(|n| *n != MANIFEST && *n != HOOKS) {
        let to = match name.as_str() {
            SIGNER_DB => db_path(folder, &config("signer.json"), "ledger")
                .unwrap_or_else(|| folder.join(SIGNER_DB)),
            MAKER_DB => db_path(folder, &config("maker.json"), "db")
                .unwrap_or_else(|| folder.join(MAKER_DB)),
            _ => folder.join(name),
        };
        plan.push((name, to));
    }

    // Nothing is overwritten: keys, databases or configs already there are someone's maker.
    for (_, to) in &plan {
        if to.exists() || wal(to).exists() {
            return Err(format!(
                "{} exists: restore only where there is none (stop the services and move it away)",
                to.display()
            ));
        }
    }
    // A database's folder elsewhere must be there already: one missing may be a disk that isn't mounted, and the database
    // mustn't land on the disk underneath.
    for (_, to) in &plan {
        let dir = to.parent().unwrap_or(Path::new("."));
        if !to.starts_with(folder) && !dir.is_dir() {
            return Err(format!(
                "{} doesn't exist: mount its disk, or create it, owned by liq2any, mode 700",
                dir.display()
            ));
        }
    }
    for dir in [folder.to_path_buf(), folder.join("keys")] {
        if !dir.exists() {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&dir)
                .map_err(|e| format!("{}: {e}", dir.display()))?;
        }
    }

    // Each file is written beside where it goes, under a hidden name, and checked; only then is each renamed into place.
    let staged_at = |to: &Path| to.with_file_name(format!(".restore-{}", file_name(to)));
    let mut staged = vec![];
    let result = (|| {
        for (name, to) in &plan {
            let tmp = staged_at(to);
            let _ = std::fs::remove_file(&tmp);
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)
                .map_err(|e| format!("{}: {e}", tmp.display()))?;
            staged.push(tmp.clone());
            f.write_all(&files[*name]).map_err(|e| e.to_string())?;
            f.sync_all().map_err(|e| e.to_string())?;
            if name.ends_with(".db") {
                let conn = rusqlite::Connection::open_with_flags(
                    &tmp,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )
                .map_err(|e| format!("{name}: {e}"))?;
                let ok: String = conn
                    .query_row("PRAGMA integrity_check", [], |r| r.get(0))
                    .map_err(|e| format!("{name}: {e}"))?;
                if ok != "ok" {
                    return Err(format!("{name} is damaged: {ok}"));
                }
            }
        }
        Ok::<(), String>(())
    })();
    if let Err(e) = result {
        for tmp in &staged {
            let _ = std::fs::remove_file(tmp);
        }
        return Err(format!("{e}; nothing was restored"));
    }
    let mut n = 0;
    let mut placed = vec![];
    for (name, to) in &plan {
        std::fs::rename(staged_at(to), to).map_err(|e| format!("{name}: {e}"))?;
        if name.ends_with(".db") {
            placed.push(format!("{name} to {}", to.display()));
        }
        n += 1;
    }
    let mut note = String::new();
    if let Some(bytes) = files.get(HOOKS) {
        let p = folder.parent().map(|d| d.join(HOOKS));
        match p {
            Some(p) if !p.exists() => {
                let mut f = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(&p)
                    .map_err(|e| format!("{}: {e}", p.display()))?;
                f.write_all(bytes).map_err(|e| e.to_string())?;
                n += 1;
            }
            Some(p) => {
                note = format!(
                    " {} was left as it is; the backup's copy wasn't used.",
                    p.display()
                )
            }
            None => {}
        }
    }
    Ok(format!(
        "restored {n} files of maker \"{}\", backed up at unix time {}, into {} ({}).{note}",
        manifest.folder,
        manifest.created_at,
        folder.display(),
        placed.join(", ")
    ))
}

/// The zip's files by name, each name checked: `backup.json`, `hooks.conf`, `keys/<name>`, `signer.db`, `maker.db` or `<name>.json`, with
/// plain names only, once each, and sizes bounded.
fn unpack(zip_bytes: &[u8]) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let mut zip = zip::ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|e| format!("not a readable zip: {e}"))?;
    if zip.len() > MAX_ENTRIES {
        return Err(format!(
            "the zip has {} files, more than a maker's",
            zip.len()
        ));
    }
    let mut out = BTreeMap::new();
    let mut total = 0u64;
    for i in 0..zip.len() {
        let mut f = zip.by_index(i).map_err(|e| e.to_string())?;
        let name = f.name().map_err(|e| e.to_string())?.into_owned();
        let allowed = name == MANIFEST
            || name == HOOKS
            || name.strip_prefix("keys/").is_some_and(plain_name)
            || name == SIGNER_DB
            || name == MAKER_DB
            || (plain_name(&name) && name.ends_with(".json"));
        if !allowed || f.is_dir() {
            return Err(format!(
                "the zip holds {name:?}, which a liq2any backup never does; nothing was restored"
            ));
        }
        total = total.saturating_add(f.size());
        if total > MAX_TOTAL {
            return Err(
                "the zip unpacks to more than a maker's files; nothing was restored".into(),
            );
        }
        let mut bytes = Vec::new();
        f.by_ref()
            .take(MAX_TOTAL)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("{name}: {e}"))?;
        if out.insert(name.clone(), bytes).is_some() {
            return Err(format!(
                "the zip holds {name:?} twice; nothing was restored"
            ));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use age::secrecy::ExposeSecret;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp(tag: &str) -> Tmp {
        let mut r = [0u8; 8];
        getrandom::getrandom(&mut r).unwrap();
        let p = std::env::temp_dir().join(format!(
            "liq2any-backup-{tag}-{}",
            r.iter().map(|b| format!("{b:02x}")).collect::<String>()
        ));
        std::fs::create_dir_all(&p).unwrap();
        Tmp(p)
    }

    /// A maker folder as the installer makes it, `<root>/main`, with keys, configs, both databases in WAL mode with rows still
    /// in their logs (connections kept open), and hooks.conf beside it.
    fn maker(root: &Path) -> (Sources, Vec<rusqlite::Connection>) {
        let folder = root.join("main");
        std::fs::create_dir_all(folder.join("keys")).unwrap();
        std::fs::write(folder.join("keys/polygon.key"), "11".repeat(32)).unwrap();
        std::fs::write(folder.join("keys/swap-seed.key"), "22".repeat(32)).unwrap();
        std::fs::write(folder.join("signer.json"), "{\"ledger\":\"signer.db\"}").unwrap();
        std::fs::write(folder.join("maker.json"), "{\"db\":\"maker.db\"}").unwrap();
        std::fs::write(root.join(HOOKS), "url=http://127.0.0.1:1975/liq2any\n").unwrap();
        let mut conns = vec![];
        for (db, row) in [("signer.db", "ledger row"), ("maker.db", "swap row")] {
            let c = rusqlite::Connection::open(folder.join(db)).unwrap();
            c.pragma_update(None, "journal_mode", "WAL").unwrap();
            c.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
            c.execute("CREATE TABLE t (v TEXT)", []).unwrap();
            c.execute("INSERT INTO t VALUES (?1)", [row]).unwrap();
            conns.push(c);
        }
        let src = Sources {
            folder: folder.clone(),
            keys_dir: folder.join("keys"),
            ledger: folder.join("signer.db"),
        };
        (src, conns)
    }

    fn rows(db: &Path) -> Vec<String> {
        let c = rusqlite::Connection::open(db).unwrap();
        let mut s = c.prepare("SELECT v FROM t").unwrap();
        s.query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    }

    fn identity_file(dir: &Path, id: &age::pq::Identity) -> PathBuf {
        let p = dir.join("key.txt");
        std::fs::write(
            &p,
            format!(
                "# created: test\n# public key: {}\n{}\n",
                id.to_public(),
                id.to_string().expose_secret()
            ),
        )
        .unwrap();
        p
    }

    #[test]
    fn a_backup_restores_whole_into_an_empty_folder() {
        let (root, out) = (tmp("src"), tmp("out"));
        let (src, _conns) = maker(&root.0);
        let id = age::pq::Identity::generate();
        let file = write(&src, &out.0, &id.to_public()).unwrap();
        assert_eq!(file, out.0.join("liq2any-main.zip.age"));
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o644
        );
        assert!(
            std::fs::read_dir(&out.0).unwrap().count() == 1,
            "no temporary file left"
        );
        // Encrypted: no key's bytes, no config, no row is readable in it.
        let sealed = std::fs::read(&file).unwrap();
        for needle in ["1111111111".as_bytes(), b"ledger row", b"signer.json"] {
            assert!(!sealed.windows(needle.len()).any(|w| w == needle));
        }

        let dest = tmp("dest");
        let folder = dest.0.join("main");
        let said = restore(&file, &folder, Some(&identity_file(&out.0, &id))).unwrap();
        assert!(
            said.contains("restored 7 files of maker \"main\""),
            "{said}"
        );
        assert_eq!(
            std::fs::read_to_string(folder.join("keys/polygon.key")).unwrap(),
            "11".repeat(32)
        );
        assert_eq!(
            std::fs::read_to_string(folder.join("maker.json")).unwrap(),
            "{\"db\":\"maker.db\"}"
        );
        assert_eq!(
            std::fs::read_to_string(dest.0.join(HOOKS)).unwrap(),
            "url=http://127.0.0.1:1975/liq2any\n"
        );
        // The rows still only in the write-ahead logs are in the copies.
        assert_eq!(rows(&folder.join("signer.db")), ["ledger row"]);
        assert_eq!(rows(&folder.join("maker.db")), ["swap row"]);
        for p in ["keys/polygon.key", "signer.db", "signer.json"] {
            assert_eq!(
                std::fs::metadata(folder.join(p))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600,
                "{p}"
            );
        }
        assert!(!folder.join(".restore").exists());
    }

    #[test]
    fn a_decrypted_zip_restores_too_and_an_encrypted_one_needs_its_own_identity() {
        let (root, out) = (tmp("src"), tmp("out"));
        let (src, _conns) = maker(&root.0);
        let id = age::pq::Identity::generate();
        let file = write(&src, &out.0, &id.to_public()).unwrap();
        let dest = tmp("dest");
        let e = restore(&file, &dest.0.join("a"), None).unwrap_err();
        assert!(e.contains("give the age identity"), "{e}");
        let other = tmp("other");
        let e = restore(
            &file,
            &dest.0.join("a"),
            Some(&identity_file(&other.0, &age::pq::Identity::generate())),
        )
        .unwrap_err();
        assert!(e.contains("can't decrypt"), "{e}");
        assert!(
            !dest.0.join("a").exists(),
            "nothing made for a backup that wasn't opened"
        );

        let plain = age::decrypt(&id, &std::fs::read(&file).unwrap()).unwrap();
        let zip_path = out.0.join("b.zip");
        std::fs::write(&zip_path, plain).unwrap();
        restore(&zip_path, &dest.0.join("b"), None).unwrap();
        assert_eq!(rows(&dest.0.join("b/signer.db")), ["ledger row"]);
    }

    #[test]
    fn nothing_is_overwritten() {
        let (root, out) = (tmp("src"), tmp("out"));
        let (src, _conns) = maker(&root.0);
        let id = age::pq::Identity::generate();
        let file = write(&src, &out.0, &id.to_public()).unwrap();
        let ids = identity_file(&out.0, &id);
        // Restoring over the running maker itself is refused, and leaves it exactly as it was.
        let before = std::fs::read(src.folder.join("keys/polygon.key")).unwrap();
        let e = restore(&file, &src.folder, Some(&ids)).unwrap_err();
        assert!(e.contains("exists"), "{e}");
        assert_eq!(
            std::fs::read(src.folder.join("keys/polygon.key")).unwrap(),
            before
        );
        assert!(!src.folder.join(".restore").exists());
        // A folder with only a write-ahead log left is someone's database too.
        let dest = tmp("dest");
        std::fs::write(dest.0.join("maker.db-wal"), b"x").unwrap();
        assert!(restore(&file, &dest.0, Some(&ids))
            .unwrap_err()
            .contains("exists"));
        // An existing hooks.conf is kept.
        let dest2 = tmp("dest2");
        std::fs::write(dest2.0.join(HOOKS), "mine").unwrap();
        let said = restore(&file, &dest2.0.join("main"), Some(&ids)).unwrap();
        assert!(said.contains("was left as it is"), "{said}");
        assert_eq!(
            std::fs::read_to_string(dest2.0.join(HOOKS)).unwrap(),
            "mine"
        );
    }

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut z = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (n, b) in entries {
            z.start_file(*n, zip::write::SimpleFileOptions::default())
                .unwrap();
            z.write_all(b).unwrap();
        }
        z.finish().unwrap().into_inner()
    }

    #[test]
    fn a_hostile_zip_is_refused_before_anything_is_written() {
        let manifest = serde_json::to_vec(&Manifest {
            format: FORMAT,
            folder: "main".into(),
            created_at: 1,
        })
        .unwrap();
        let base: Vec<(&str, &[u8])> = vec![
            (MANIFEST, &manifest),
            ("signer.json", b"{}"),
            ("keys/polygon.key", b"k"),
        ];
        for evil in [
            "../escape.json",
            "/etc/cron.d/x",
            "keys/../../x",
            "keys/sub/x.key",
            ".hidden.json",
            "run/signer.sock",
            "keys/",
            "notes.txt",
            "a/b.db",
        ] {
            let mut entries = base.clone();
            entries.push((evil, b"x"));
            let dest = tmp("hostile");
            let p = dest.0.join("b.zip");
            std::fs::write(&p, zip_of(&entries)).unwrap();
            let folder = dest.0.join("main");
            let e = restore(&p, &folder, None).unwrap_err();
            assert!(
                e.contains("never does") || e.contains("nothing was restored"),
                "{evil}: {e}"
            );
            assert!(!folder.exists(), "{evil}: nothing made");
            assert!(!dest.0.join("escape.json").exists());
        }
        // Missing pieces, a wrong format, garbage, a damaged database.
        let dest = tmp("bad");
        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("no manifest", zip_of(&base[1..])),
            ("no keys", zip_of(&[base[0], base[1]])),
            (
                "format",
                zip_of(&[
                    (MANIFEST, br#"{"format":2,"folder":"main","created_at":1}"#),
                    base[1],
                    base[2],
                ]),
            ),
            ("garbage", b"hello".to_vec()),
            ("truncated", zip_of(&base)[..40].to_vec()),
        ];
        for (what, bytes) in cases {
            let p = dest.0.join("b.zip");
            std::fs::write(&p, bytes).unwrap();
            assert!(restore(&p, &dest.0.join("m"), None).is_err(), "{what}");
            assert!(
                !dest.0.join("m").exists()
                    || std::fs::read_dir(dest.0.join("m")).unwrap().count() == 0,
                "{what}"
            );
        }
        let mut entries = base.clone();
        entries.push((
            "signer.db",
            b"SQLite format 3\0 but not really a database at all, just bytes",
        ));
        let p = dest.0.join("b.zip");
        std::fs::write(&p, zip_of(&entries)).unwrap();
        let e = restore(&p, &dest.0.join("d"), None).unwrap_err();
        assert!(e.contains("nothing was restored"), "{e}");
        assert!(!dest.0.join("d/signer.json").exists() && !dest.0.join("d/.restore").exists());
    }

    #[test]
    fn a_change_to_the_ledger_or_a_key_is_urgent_the_makers_database_is_not() {
        let root = tmp("fp");
        let (src, conns) = maker(&root.0);
        let (a_now, a_later) = src.fingerprint().unwrap();
        conns[1]
            .execute("INSERT INTO t VALUES ('another swap')", [])
            .unwrap();
        let (b_now, b_later) = src.fingerprint().unwrap();
        assert_eq!(a_now, b_now, "the maker's database isn't urgent");
        assert_ne!(a_later, b_later);
        conns[0]
            .execute("INSERT INTO t VALUES ('another lock')", [])
            .unwrap();
        let (c_now, _) = src.fingerprint().unwrap();
        assert_ne!(b_now, c_now, "the ledger is");
        std::fs::write(src.folder.join("keys/nostr.key"), "33".repeat(32)).unwrap();
        assert_ne!(c_now, src.fingerprint().unwrap().0, "a new key is");
    }

    #[test]
    fn when_to_write() {
        let a: Seen = (
            vec![(PathBuf::from("k"), None)],
            vec![(PathBuf::from("m"), None)],
        );
        let urgent: Seen = (vec![], a.1.clone());
        let maker: Seen = (a.0.clone(), vec![]);
        let five = Duration::from_secs(300);
        assert_eq!(due(None, &a, None, five), Due::Now, "first");
        assert_eq!(
            due(Some(&a), &a, Some(Duration::ZERO), five),
            Due::No,
            "nothing changed"
        );
        assert_eq!(
            due(Some(&a), &urgent, Some(Duration::ZERO), five),
            Due::Now,
            "the ledger or a key: at once"
        );
        assert_eq!(
            due(Some(&a), &maker, Some(Duration::from_secs(299)), five),
            Due::No,
            "the maker's database: not yet"
        );
        assert_eq!(
            due(Some(&a), &maker, Some(five), five),
            Due::IfMakerChanged,
            "the maker's database: after the interval, if its contents changed"
        );
    }

    #[test]
    fn the_rollback_bookmark_alone_isnt_a_change() {
        let root = tmp("digest");
        let db = root.0.join("maker.db");
        let c = rusqlite::Connection::open(&db).unwrap();
        c.pragma_update(None, "journal_mode", "WAL").unwrap();
        c.execute_batch(
            "CREATE TABLE swaps (swap BLOB PRIMARY KEY, state TEXT NOT NULL);
             CREATE TABLE last_tip (id INTEGER PRIMARY KEY CHECK (id = 1), height INTEGER NOT NULL, hash TEXT NOT NULL);
             INSERT INTO swaps VALUES (x'01', 'locked');
             INSERT INTO last_tip VALUES (1, 100, 'aa');",
        )
        .unwrap();
        let before = digest(&db).unwrap();
        // The maker looks at Liquid again: same tip rewritten, then a new block.
        c.execute("UPDATE last_tip SET height = 100, hash = 'aa'", [])
            .unwrap();
        c.execute("UPDATE last_tip SET height = 101, hash = 'bb'", [])
            .unwrap();
        assert_eq!(digest(&db).unwrap(), before, "only the bookmark moved");
        // A swap steps on: that is a change.
        c.execute("UPDATE swaps SET state = 'claimed'", []).unwrap();
        let after = digest(&db).unwrap();
        assert_ne!(after, before);
        // So is a new row, and a value moved between columns' types.
        c.execute("INSERT INTO swaps VALUES (x'02', 'open')", [])
            .unwrap();
        assert_ne!(digest(&db).unwrap(), after);
        c.execute("DELETE FROM swaps WHERE swap = x'02'", [])
            .unwrap();
        assert_eq!(
            digest(&db).unwrap(),
            after,
            "the same contents give the same digest"
        );
        c.execute("UPDATE swaps SET state = x'636c61696d6564'", [])
            .unwrap();
        assert_ne!(
            digest(&db).unwrap(),
            after,
            "text and blob of the same bytes differ"
        );
    }

    #[test]
    fn databases_on_another_disk_are_backed_up_and_restored_there() {
        let (root, ssd, out) = (tmp("src"), tmp("ssd"), tmp("out"));
        let (src, conns) = maker(&root.0);
        // Moved to the other disk, as an operator would: configs naming absolute paths.
        drop(conns);
        let on_ssd = ssd.0.join("liq2any/main");
        std::fs::create_dir_all(&on_ssd).unwrap();
        for db in ["signer.db", "maker.db"] {
            std::fs::rename(src.folder.join(db), on_ssd.join(db)).unwrap();
            let _ = std::fs::remove_file(src.folder.join(format!("{db}-wal")));
            let _ = std::fs::remove_file(src.folder.join(format!("{db}-shm")));
        }
        std::fs::write(
            src.folder.join("signer.json"),
            format!("{{\"ledger\":\"{}\"}}", on_ssd.join("signer.db").display()),
        )
        .unwrap();
        std::fs::write(
            src.folder.join("maker.json"),
            format!("{{\"db\":\"{}\"}}", on_ssd.join("maker.db").display()),
        )
        .unwrap();
        let src = Sources {
            ledger: on_ssd.join("signer.db"),
            ..src
        };
        let id = age::pq::Identity::generate();
        let file = write(&src, &out.0, &id.to_public()).unwrap();
        assert!(
            !on_ssd.join(".backup").read_dir().unwrap().any(|_| true),
            "the scratch copies are gone"
        );
        let ids = identity_file(&out.0, &id);

        // Restored on a new machine whose disk isn't mounted: refused, and nothing lands underneath.
        let dest = tmp("dest");
        std::fs::rename(&on_ssd, ssd.0.join("unmounted")).unwrap();
        let e = restore(&file, &dest.0.join("main"), Some(&ids)).unwrap_err();
        assert!(e.contains("doesn't exist: mount its disk"), "{e}");
        assert!(!on_ssd.exists());
        // Mounted: each database where its config says.
        std::fs::create_dir_all(&on_ssd).unwrap();
        let said = restore(&file, &dest.0.join("main"), Some(&ids)).unwrap();
        assert!(
            said.contains(&format!(
                "signer.db to {}",
                on_ssd.join("signer.db").display()
            )),
            "{said}"
        );
        assert_eq!(rows(&on_ssd.join("signer.db")), ["ledger row"]);
        assert_eq!(rows(&on_ssd.join("maker.db")), ["swap row"]);
        assert!(!dest.0.join("main/signer.db").exists() && !dest.0.join("main/maker.db").exists());
        // And again over them: refused.
        assert!(restore(&file, &dest.0.join("main2"), Some(&ids))
            .unwrap_err()
            .contains("exists"));
    }

    #[test]
    fn a_post_quantum_key_encrypts_and_its_identity_restores() {
        let (root, out) = (tmp("src"), tmp("out"));
        let (src, _conns) = maker(&root.0);
        let id = age::pq::Identity::generate();
        let public = id.to_public().to_string();
        assert!(public.starts_with("age1pq1") && public.len() > 1000);
        let file = write(&src, &out.0, &parse_recipient(&public).unwrap()).unwrap();
        // The stanza is post-quantum.
        let sealed = std::fs::read(&file).unwrap();
        assert!(String::from_utf8_lossy(&sealed[..200]).contains("mlkem768x25519"));
        let key = out.0.join("pq.txt");
        std::fs::write(
            &key,
            format!(
                "# public key: {public}\n{}\n",
                id.to_string().expose_secret()
            ),
        )
        .unwrap();
        let dest = tmp("dest");
        restore(&file, &dest.0.join("main"), Some(&key)).unwrap();
        assert_eq!(rows(&dest.0.join("main/signer.db")), ["ledger row"]);
        // Another post-quantum key can't open it, and a classic key file is refused outright (age's own test key).
        let e = restore(
            &file,
            &dest.0.join("other"),
            Some(&identity_file(&out.0, &age::pq::Identity::generate())),
        )
        .unwrap_err();
        assert!(e.contains("can't decrypt"), "{e}");
        let classic = out.0.join("classic.txt");
        std::fs::write(
            &classic,
            "AGE-SECRET-KEY-1GQ9778VQXMMJVE8SK7J6VT8UJ4HDQAJUVSFCWCM02D8GEWQ72PVQ2Y5J33\n",
        )
        .unwrap();
        let e = restore(&file, &dest.0.join("other"), Some(&classic)).unwrap_err();
        assert!(e.contains("only post-quantum keys"), "{e}");
    }

    #[test]
    fn a_bad_recipient_is_refused() {
        assert!(parse_recipient("age1nope").is_err());
        // A valid classic X25519 key, from age's README: refused, post-quantum only.
        let e = parse_recipient("age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p")
            .unwrap_err();
        assert!(e.contains("classic age1… keys are refused"), "{e}");
        assert!(parse_recipient("age1pq1nope").is_err());
        assert!(parse_recipient(&age::pq::Identity::generate().to_public().to_string()).is_ok());
    }
}
