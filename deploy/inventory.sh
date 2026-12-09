#!/bin/sh
# A maker's inventory_command, for a service on this machine that keeps the maker's inventory topped up or counts it in its books.
# The maker runs it after each reading of its balances (every two minutes, and at once after a trade or swap) with: <free L-BTC sats>
# <free L-USDt units> <all L-BTC sats> <all L-USDt units> <USDT0 units, 6 decimals> <POL in gwei>. It posts them as JSON to the
# service's hook. A maker before v0.06 gives only the first four, and then the Polygon fields are left out. One try: the next reading
# reports again. What it prints goes to the maker's journal.
#
#   "trade": { ..., "inventory_command": "/opt/liq2any/inventory.sh" }
#
# INVENTORY_URL overrides the address: http://127.0.0.1:1975/liq2any/inventory by default.
set -u
for n in "$@"; do case "$n" in ''|*[!0-9]*) echo "inventory: expected amounts, got '$*'" >&2; exit 2 ;; esac; done
case $# in 4|6) ;; *) echo "inventory: expected four or six amounts, got $#" >&2; exit 2 ;; esac
url="${INVENTORY_URL:-http://127.0.0.1:1975/liq2any/inventory}"
polygon=""
[ $# -eq 6 ] && polygon=$(printf ',"usdt0":%s,"pol_gwei":%s' "$5" "$6")
body=$(printf '{"lbtc":%s,"usdt":%s,"lbtc_total":%s,"usdt_total":%s%s}' "$1" "$2" "$3" "$4" "$polygon")
answer=$(curl -sS --max-time 20 -o - -w '\n%{http_code}' -H 'content-type: application/json' --data "$body" "$url" 2>&1)
code=$(printf '%s' "$answer" | tail -n 1)
said=$(printf '%s' "$answer" | sed '$d' | tr '\n' ' ')
case "$code" in
  200) [ -n "$(printf '%s' "$said" | tr -d ' ')" ] && echo "inventory: $said"; exit 0 ;;
  *) echo "inventory: not taken (${code:-no answer}: $said)" >&2; exit 1 ;;
esac
