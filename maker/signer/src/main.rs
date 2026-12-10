//! `liq2any-signer <config.json>`: serve signing requests on a private Unix socket until stopped.
//! `liq2any-signer restore <backup> <maker folder> [age identity file]`: put a backup back, into a folder without a maker.

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["restore", backup, folder] | ["restore", backup, folder, _] => {
            let identity = args.get(3).map(std::path::Path::new);
            liq2any_signer::backup::restore(std::path::Path::new(backup), std::path::Path::new(folder), identity).map(|said| {
                println!("{said}");
                println!("Next: sudo chown -R liq2any:liq2any on the folder (and a database's folder elsewhere), then start the signer and the maker.");
            })
        }
        [path] if *path != "restore" => liq2any_signer::run(std::path::Path::new(path))
            .map_err(|e| format!("signer stopped: {e}")),
        _ => {
            eprintln!("usage: liq2any-signer <config.json>\n       liq2any-signer restore <backup.zip.age|backup.zip> <maker folder> [age identity file]");
            std::process::exit(2);
        }
    };
    if let Err(e) = result {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
