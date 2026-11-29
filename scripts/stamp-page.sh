#!/usr/bin/env bash
# The page from one commit, as scripts/build-page.sh builds it, but with a WebAssembly built already: its last steps (stamp and
# SHA256SUMS) without the container. CI uses it when the WebAssembly's sources haven't changed since two builds agreed on it.
# Usage: scripts/stamp-page.sh COMMIT WASM_DIR OUT
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
[ $# -eq 3 ] || { echo "usage: scripts/stamp-page.sh COMMIT WASM_DIR OUT" >&2; exit 2; }
commit=$1 wasm=$(cd "$2" && pwd) out=$3
[ ! -e "$out" ] || { echo "$out exists already" >&2; exit 1; }
full=$(git -C "$repo" rev-parse --verify "$commit^{commit}")

src=$(mktemp -d)
trap 'rm -rf "$src"' EXIT
git -C "$repo" archive "$full" | tar -x -C "$src"
rm -rf "$src/client/site/wasm" && cp -r "$wasm" "$src/client/site/wasm"
node "$src/client/stamp.mjs" "$src/client/site" "${full::12}" >&2
(cd "$src/client/site" && find . -type f | LC_ALL=C sort | xargs sha256sum > /tmp/SHA256SUMS.$$ && mv /tmp/SHA256SUMS.$$ SHA256SUMS)
mkdir -p "$out"
cp -r "$src/client/site/." "$out"
echo "stamped ${full::12} into $out, with the WebAssembly from $2" >&2
cat "$out/SHA256SUMS"
