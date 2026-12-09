#!/bin/sh
# A maker's hedge_command, for a hedging service on this machine that hedges each L-BTC/L-USDt trade on an exchange. The maker runs
# it after each trade it broadcast, with: <buy|sell> <give> <get> <txid>, from the taker's side. It posts them as JSON to the
# service's hook, trying again while the service isn't ready. The service answers 200 when it takes the trade, 400 when it refuses
# it, and 503 to be asked again; it should hedge each txid once, however often it is sent. What this prints goes to the maker's
# journal.
#
#   "trade": { ..., "hedge_command": "/opt/liq2any/hedge.sh" }
#
# HEDGE_URL overrides the address: http://127.0.0.1:1975/liq2any/hedge by default.
set -u
url="${HEDGE_URL:-http://127.0.0.1:1975/liq2any/hedge}"
case "${1:-}" in buy|sell) ;; *) echo "hedge: side must be buy or sell, not '${1:-}'" >&2; exit 2 ;; esac
body=$(printf '{"side":"%s","give":%d,"get":%d,"txid":"%s"}' "$1" "$2" "$3" "$4") || { echo "hedge: bad amounts" >&2; exit 2; }
# Ten tries over about five minutes: a service restarting, or waiting for the exchange's prices, answers 503 or not at all.
for try in 1 2 3 4 5 6 7 8 9 10; do
  answer=$(curl -sS --max-time 10 -o - -w '\n%{http_code}' -H 'content-type: application/json' --data "$body" "$url" 2>&1)
  code=$(printf '%s' "$answer" | tail -n 1)
  said=$(printf '%s' "$answer" | sed '$d' | tr '\n' ' ')
  case "$code" in
    200) echo "hedge: $4: $said"; exit 0 ;;
    400) echo "hedge: $4 refused by the hedging service: $said" >&2; exit 1 ;;
  esac
  echo "hedge: $4 not taken yet (try $try, ${code:-no answer}: $said)" >&2
  sleep 30
done
echo "hedge: ATTENTION $4 ($1 $2 $3) was never hedged: the hedging service didn't take it" >&2
exit 1
