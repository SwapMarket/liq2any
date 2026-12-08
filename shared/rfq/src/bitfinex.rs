//! The maker's live connection to Bitfinex's `tBTCUST` book (docs/lbtc.md section 4): a thread that connects, passes every message
//! and a clock tick to [`book::Feed`], and does what it says, reconnecting whenever the feed goes stale or out of sync. The logic
//! is all in `Feed`, tested without a network; this only moves bytes.

use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tungstenite::stream::MaybeTlsStream;
use tungstenite::{connect, Message, WebSocket};

use crate::book::{Do, Feed, FeedConfig, Top};

pub const URL: &str = "wss://api-pub.bitfinex.com/ws/2";

fn local_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The feed, shared between the connection's thread and whoever prices and checks trades.
#[derive(Clone)]
pub struct Live(Arc<Mutex<Feed>>);

impl Live {
    /// Starts the connection's thread, which runs for the life of the process.
    pub fn start(url: &str, cfg: FeedConfig) -> Self {
        let live = Live(Arc::new(Mutex::new(Feed::new(cfg))));
        let (feed, url) = (live.0.clone(), url.to_string());
        std::thread::Builder::new()
            .name("bitfinex".into())
            .spawn(move || loop {
                if let Err(e) = run(&url, &feed) {
                    eprintln!("bitfinex: {e}; reconnecting");
                }
                std::thread::sleep(Duration::from_secs(1));
            })
            .expect("a thread for Bitfinex's book");
        live
    }

    /// Bitfinex's time now, in milliseconds, once its clock is known.
    pub fn bitfinex_now(&self) -> Option<u64> {
        self.0.lock().ok()?.bitfinex_now(local_ms())
    }

    /// The book now, if live.
    pub fn live(&self) -> Option<Top> {
        self.0.lock().ok()?.live(local_ms()).cloned()
    }

    /// The book at `at`, Bitfinex's milliseconds, if the record was unbroken then.
    pub fn at(&self, at: u64) -> Option<Top> {
        self.0.lock().ok()?.at(at, local_ms()).cloned()
    }
}

fn open(url: &str) -> Result<WebSocket<MaybeTlsStream<TcpStream>>, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (mut socket, _) = connect(url).map_err(|e| format!("{url}: {e}"))?;
    let stream = match socket.get_mut() {
        MaybeTlsStream::Plain(s) => s,
        MaybeTlsStream::Rustls(s) => s.get_mut(),
        other => return Err(format!("unexpected stream type: {other:?}")),
    };
    // Short, so ticks keep coming while the book is quiet.
    stream.set_read_timeout(Some(Duration::from_millis(200))).map_err(|e| e.to_string())?;
    Ok(socket)
}

/// One connection, until the feed says to reconnect or the connection fails.
fn run(url: &str, feed: &Mutex<Feed>) -> Result<(), String> {
    let mut socket = open(url)?;
    let lock = || feed.lock().map_err(|_| "the feed's lock is poisoned".to_string());
    for text in lock()?.opened(local_ms()) {
        socket.send(Message::Text(text)).map_err(|e| e.to_string())?;
    }
    loop {
        let todo = match socket.read() {
            Ok(Message::Text(text)) => lock()?.on_text(local_ms(), &text),
            Ok(Message::Close(_)) => return Err("Bitfinex closed the connection".into()),
            Ok(_) => None,
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut | std::io::ErrorKind::Interrupted) => None,
            Err(e) => {
                lock()?.opened(local_ms());
                return Err(e.to_string());
            }
        };
        for d in [todo, lock()?.on_tick(local_ms())].into_iter().flatten() {
            match d {
                Do::Send(text) => socket.send(Message::Text(text)).map_err(|e| e.to_string())?,
                Do::Reconnect => return Err("the feed went stale or out of sync".into()),
            }
        }
    }
}
