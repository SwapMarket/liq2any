#!/usr/bin/env bash
# Publish the taker page as SwapMarket's named nsite (NIP-5A) `liq2any`, signed in the browser by a NIP-07 extension such as Alby.
# The key never comes near this script. From liq2sol's scripts/publish-nsite.sh (docs/copied.md).
#
#   scripts/publish-nsite.sh                  the latest "Deploy the client" build, checked file by file against what
#                                             https://swapmarket.github.io/liq2any/ serves now
#   scripts/publish-nsite.sh build [COMMIT]   built here reproducibly from COMMIT (default HEAD), as anyone can
#   PORT=8766 scripts/publish-nsite.sh        on another port
#
# Then it serves scripts/nsite/publish.html with the files on http://127.0.0.1:8765 until Ctrl-C. Open that page in the browser that
# holds the key (from another machine: ssh -N -L 8765:127.0.0.1:8765 <this machine>). Check the result with
# scripts/check-page.sh <nsite address>.
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
# PORT=… when 8765 is taken, by another site's publishing, say.
port=${PORT:-8765}
pages=https://swapmarket.github.io/liq2any/
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

case ${1:-deploy} in
  deploy)
    read -r run sha < <(gh run list -R SwapMarket/liq2any -w "Deploy the client" -s success -L 1 --json databaseId,headSha -q '.[0] | "\(.databaseId) \(.headSha)"') || true
    [ -n "${run:-}" ] || { echo "no successful run of \"Deploy the client\"" >&2; exit 1; }
    echo "run $run of \"Deploy the client\", commit ${sha::12}" >&2
    gh run download "$run" -R SwapMarket/liq2any -n github-pages -D "$work/download"
    mkdir "$work/site"
    tar -x -C "$work/site" -f "$work/download/artifact.tar"
    # Every file must be what GitHub Pages serves at the same path now, so the nsite gets exactly its bytes.
    bad=0
    while IFS= read -r -d '' f; do
      rel=${f#"$work/site/"}
      if ! curl -fsSL -o "$work/live" "$pages$rel"; then echo "not on GitHub Pages: $rel" >&2; bad=1
      elif ! cmp -s "$work/live" "$f"; then echo "differs from GitHub Pages: $rel" >&2; bad=1; fi
    done < <(find "$work/site" -type f -print0)
    [ "$bad" = 0 ] || { echo "the build is not what $pages serves, so nothing is published" >&2; exit 1; }
    echo "every file is what $pages serves" >&2
    ;;
  build)
    "$repo/scripts/build-page.sh" "${2:-HEAD}" "$work/site" >/dev/null
    ;;
  *)
    echo "usage: scripts/publish-nsite.sh [deploy | build [COMMIT]]" >&2; exit 2 ;;
esac
(cd "$work/site" && sha256sum -c --quiet SHA256SUMS)

python3 -I "$repo/scripts/nsite/files.py" "$work/site" > "$work/files.json"
echo '{"kind": 35128, "d": "liq2any", "title": "liq2any", "description": "Swap USDt on Liquid with USDT, USDC and EURC on other chains: an atomic Liquid and Polygon core, the rest through bridges.", "source": "https://github.com/SwapMarket/liq2any"}' > "$work/site.json"
cp "$repo/scripts/nsite/publish.html" "$work/"
echo "open http://127.0.0.1:$port/publish.html in the browser with the key; Ctrl-C when done"
python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$work"
