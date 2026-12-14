//! The real signer binary's backup: written as soon as it starts, whatever the chains are doing (here, none can be reached),
//! replaced when its ledger changes, and put back by `liq2any-signer restore`. Needs nothing but the binary.
//!
//!   cargo test -p liq2any-signer --test backup

use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::time::{Duration, Instant};

struct Killed(Child, PathBuf);
impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        let _ = std::fs::remove_dir_all(&self.1);
    }
}

const BIN: &str = env!("CARGO_BIN_EXE_liq2any-signer");

/// A maker folder whose signer can't reach any chain (a closed local port), with a backup set.
fn folder(root: &Path, recipient: &str, backups: &Path) -> PathBuf {
    let folder = root.join("main");
    std::fs::create_dir_all(folder.join("keys")).unwrap();
    std::fs::create_dir_all(backups).unwrap();
    let mut cfg: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../deploy/signer.example.json"
        ))
        .unwrap(),
    )
    .unwrap();
    cfg["liquid"] = serde_json::json!({ "Esplora": ["http://127.0.0.1:9/api"] });
    cfg["polygon"]["rpc"] = "http://127.0.0.1:9".into();
    cfg["backup"] =
        serde_json::json!({ "dir": backups, "recipient": recipient, "maker_every_secs": 1 });
    std::fs::write(
        folder.join("signer.json"),
        serde_json::to_string_pretty(&cfg).unwrap(),
    )
    .unwrap();
    std::fs::write(folder.join("maker.json"), r#"{"db":"maker.db"}"#).unwrap();
    folder
}

fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ok() {
        assert!(
            start.elapsed() < Duration::from_secs(60),
            "timed out waiting for {what}"
        );
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn tmp(tag: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!(
        "liq2any-backup-process-{tag}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

#[test]
fn the_signer_backs_up_its_files_and_the_backup_restores() {
    let root = tmp("run");
    // A post-quantum key, as newer `age-keygen` makes (`age1pq1…`, about 2,000 characters).
    let id = age::pq::Identity::generate();
    let backups = root.join("backups");
    let folder = folder(&root, &id.to_public().to_string(), &backups);
    // The maker's database, in use by another process as it would be.
    let maker = rusqlite::Connection::open(folder.join("maker.db")).unwrap();
    maker.pragma_update(None, "journal_mode", "WAL").unwrap();
    maker.execute("CREATE TABLE swaps (v TEXT)", []).unwrap();
    maker
        .execute("INSERT INTO swaps VALUES ('open swap')", [])
        .unwrap();

    let ledger = rusqlite::Connection::open(folder.join("signer.db")).unwrap();
    ledger.execute("CREATE TABLE earlier (v TEXT)", []).unwrap();
    ledger
        .execute("INSERT INTO earlier VALUES ('locked')", [])
        .unwrap();
    drop(ledger);
    let child = Command::new(BIN)
        .arg(folder.join("signer.json"))
        .current_dir(&folder)
        .spawn()
        .unwrap();
    let mut guard = Killed(child, root.clone());
    let file = backups.join("liq2any-main.zip.age");
    wait_for("the first backup", || file.exists());
    let first = std::fs::read(&file).unwrap();

    // A new key file is urgent: the backup is replaced within seconds.
    std::fs::write(folder.join("keys/extra.key"), "44".repeat(32)).unwrap();
    wait_for("the backup to follow a new key", || {
        std::fs::read(&file).is_ok_and(|b| b != first)
    });
    drop(maker);
    let _ = guard.0.kill();
    let _ = guard.0.wait();

    let identity = root.join("key.txt");
    {
        use age::secrecy::ExposeSecret;
        std::fs::write(&identity, format!("{}\n", id.to_string().expose_secret())).unwrap();
    }
    let dest = tmp("restored");
    let out = Command::new(BIN)
        .args(["restore"])
        .arg(&file)
        .arg(dest.join("main"))
        .arg(&identity)
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success(),
        "{said}{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(said.contains("of maker \"main\""), "{said}");
    assert_eq!(
        std::fs::read_to_string(dest.join("main/keys/extra.key")).unwrap(),
        "44".repeat(32)
    );
    let c = rusqlite::Connection::open(dest.join("main/maker.db")).unwrap();
    let v: String = c
        .query_row("SELECT v FROM swaps", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, "open swap");
    // The ledger, from before this start (a signer that never reached the chains makes none), is in it too.
    let l = rusqlite::Connection::open(dest.join("main/signer.db")).unwrap();
    let v: String = l
        .query_row("SELECT v FROM earlier", [], |r| r.get(0))
        .unwrap();
    assert_eq!(v, "locked");
    assert!(dest.join("main/signer.json").exists());

    // Over the same folder again: refused, and said why.
    let out = Command::new(BIN)
        .args(["restore"])
        .arg(&file)
        .arg(dest.join("main"))
        .arg(&identity)
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("exists"));
    let _ = std::fs::remove_dir_all(&dest);
    drop(guard);
}

#[test]
fn the_makers_bookmark_alone_doesnt_replace_the_backup_a_swap_step_does() {
    let root = tmp("quiet");
    let id = age::pq::Identity::generate();
    let backups = root.join("backups");
    let folder = folder(&root, &id.to_public().to_string(), &backups);
    let maker = rusqlite::Connection::open(folder.join("maker.db")).unwrap();
    maker.pragma_update(None, "journal_mode", "WAL").unwrap();
    maker
        .execute_batch(
            "CREATE TABLE swaps (v TEXT);
             CREATE TABLE last_tip (id INTEGER PRIMARY KEY CHECK (id = 1), height INTEGER NOT NULL, hash TEXT NOT NULL);
             INSERT INTO swaps VALUES ('open'); INSERT INTO last_tip VALUES (1, 100, 'aa');",
        )
        .unwrap();
    let child = Command::new(BIN)
        .arg(folder.join("signer.json"))
        .current_dir(&folder)
        .spawn()
        .unwrap();
    let _guard = Killed(child, root.clone());
    let file = backups.join("liq2any-main.zip.age");
    wait_for("the first backup", || file.exists());
    let first = std::fs::read(&file).unwrap();

    // The maker looks at Liquid, block after block, for longer than the interval and three of the signer's looks.
    for h in 101..=115 {
        maker
            .execute(
                "UPDATE last_tip SET height = ?1, hash = ?2",
                rusqlite::params![h, format!("{h:x}")],
            )
            .unwrap();
        std::thread::sleep(Duration::from_secs(1));
    }
    assert_eq!(
        std::fs::read(&file).unwrap(),
        first,
        "only the bookmark moved: the backup stays as it was"
    );

    // A swap steps on: replaced.
    maker.execute("UPDATE swaps SET v = 'claimed'", []).unwrap();
    wait_for("the backup to follow a swap step", || {
        std::fs::read(&file).is_ok_and(|b| b != first)
    });
}

#[test]
fn a_bad_backup_config_stops_the_signer_at_once() {
    let root = tmp("refuse");
    let backups = root.join("backups");
    let folder = folder(&root, "age1notakey", &backups);
    let out = Command::new(BIN)
        .arg(folder.join("signer.json"))
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("must be a post-quantum age public key"));

    let folder = self::folder(
        &root,
        &age::pq::Identity::generate().to_public().to_string(),
        &backups,
    );
    std::fs::remove_dir_all(&backups).unwrap();
    let out = Command::new(BIN)
        .arg(folder.join("signer.json"))
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("doesn't exist"));
    let _ = std::fs::remove_dir_all(&root);
}
