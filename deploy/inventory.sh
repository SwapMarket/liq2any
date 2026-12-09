#!/bin/sh
# A maker's inventory_command, for a service, on this machine or the LAN, that keeps the maker's inventory topped up or counts
# it in its books. The maker runs it after each reading of its balances (every two minutes, and at once after a trade or swap)
# with: <free L-BTC sats> <free L-USDt units> <all L-BTC sats> <all L-USDt units> <USDT0 units, 6 decimals> <POL in gwei>. It
# posts them as JSON to the service's hook. A maker before v0.06 gives only the first four, and then the Polygon fields are left
# out. One try: the next reading reports again. What it prints goes to the maker's journal.
#
#   "trade": { ..., "inventory_command": "/opt/liq2any/inventory.sh" }
set -u
# Where to post, and the secret to sign with: /var/lib/liq2any/hooks.conf (HOOK_CONF sets another), readable by the maker's user
# only, with lines url=http://192.168.1.10:1975/liq2any (the service's address and the client's path, to which /inventory is
# added) and secret=<the service's>. Without it: http://127.0.0.1:1975/liq2any, unsigned. HOOK_SECRET and
# INVENTORY_URL (the whole URL) override it. Signed, each request carries X-Liq2any-Time and X-Liq2any-Signature, HMAC-SHA256 over
# the time, the path and the body, a line each: the secret never crosses the network.
conf="${HOOK_CONF:-/var/lib/liq2any/hooks.conf}"
setting() { [ -r "$conf" ] && sed -n "s/^$1=//p" "$conf" | tail -n 1; }
base=$(setting url)
secret="${HOOK_SECRET:-$(setting secret)}"
url="${INVENTORY_URL:-${base:-http://127.0.0.1:1975/liq2any}/inventory}"
path=$(printf '%s' "$url" | sed 's#^[A-Za-z][A-Za-z0-9+.-]*://[^/]*##; s#[?#].*##')
[ -z "$secret" ] || command -v openssl >/dev/null || { echo "inventory: needs openssl to sign: apt install openssl" >&2; exit 2; }
# post BODY SECONDS: the answer, then the HTTP code on a line of its own.
post() {
  if [ -z "$secret" ]; then
    curl -sS --max-time "$2" -o - -w '\n%{http_code}' -H 'content-type: application/json' --data "$1" "$url" 2>&1
    return
  fi
  at=$(date +%s)
  sig=$(printf '%s\n%s\n%s' "$at" "$path" "$1" | openssl dgst -sha256 -hmac "$secret" -r | cut -d' ' -f1)
  curl -sS --max-time "$2" -o - -w '\n%{http_code}' -H 'content-type: application/json' -H "X-Liq2any-Time: $at" \
    -H "X-Liq2any-Signature: $sig" --data "$1" "$url" 2>&1
}
for n in "$@"; do case "$n" in ''|*[!0-9]*) echo "inventory: expected amounts, got '$*'" >&2; exit 2 ;; esac; done
case $# in 4|6) ;; *) echo "inventory: expected four or six amounts, got $#" >&2; exit 2 ;; esac
polygon=""
[ $# -eq 6 ] && polygon=$(printf ',"usdt0":%s,"pol_gwei":%s' "$5" "$6")
body=$(printf '{"lbtc":%s,"usdt":%s,"lbtc_total":%s,"usdt_total":%s%s}' "$1" "$2" "$3" "$4" "$polygon")
answer=$(post "$body" 20)
code=$(printf '%s' "$answer" | tail -n 1)
said=$(printf '%s' "$answer" | sed '$d' | tr '\n' ' ')
case "$code" in
  200) [ -n "$(printf '%s' "$said" | tr -d ' ')" ] && echo "inventory: $said"; exit 0 ;;
  *) echo "inventory: not taken (${code:-no answer}: $said)" >&2; exit 1 ;;
esac
