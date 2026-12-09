#!/bin/sh
# A maker's hedge_command, for a hedging service, on this machine or the LAN, that hedges each L-BTC/L-USDt trade on an exchange.
# The maker runs it after each trade it broadcast, with: <buy|sell> <give> <get> <txid>, from the taker's side. It posts them as
# JSON to the service's hook, trying again while the service isn't ready. The service answers 200 when it takes the trade, 400
# when it refuses it, 401 when the signature is wrong, and 503 to be asked again; it should hedge each txid once, however often
# it is sent. What this prints goes to the maker's journal.
#
#   "trade": { ..., "hedge_command": "/opt/liq2any/hedge.sh" }
set -u
# Where to post, and the secret to sign with: /var/lib/liq2any/hooks.conf (HOOK_CONF sets another), readable by the maker's user
# only, with lines url=http://192.168.1.10:1975/liq2any (the service's address and the client's path, to which /hedge is
# added) and secret=<the service's>. Without it: http://127.0.0.1:1975/liq2any, unsigned. HOOK_SECRET and
# HEDGE_URL (the whole URL) override it. Signed, each request carries X-Liq2any-Time and X-Liq2any-Signature, HMAC-SHA256 over
# the time, the path and the body, a line each: the secret never crosses the network.
conf="${HOOK_CONF:-/var/lib/liq2any/hooks.conf}"
setting() { [ -r "$conf" ] && sed -n "s/^$1=//p" "$conf" | tail -n 1; }
base=$(setting url)
secret="${HOOK_SECRET:-$(setting secret)}"
url="${HEDGE_URL:-${base:-http://127.0.0.1:1975/liq2any}/hedge}"
path=$(printf '%s' "$url" | sed 's#^[A-Za-z][A-Za-z0-9+.-]*://[^/]*##; s#[?#].*##')
[ -z "$secret" ] || command -v openssl >/dev/null || { echo "hedge: needs openssl to sign: apt install openssl" >&2; exit 2; }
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
case "${1:-}" in buy|sell) ;; *) echo "hedge: side must be buy or sell, not '${1:-}'" >&2; exit 2 ;; esac
body=$(printf '{"side":"%s","give":%d,"get":%d,"txid":"%s"}' "$1" "$2" "$3" "$4") || { echo "hedge: bad amounts" >&2; exit 2; }
# Ten tries over about five minutes: a service restarting, or waiting for the exchange's prices, answers 503 or not at all.
for try in 1 2 3 4 5 6 7 8 9 10; do
  answer=$(post "$body" 10)
  code=$(printf '%s' "$answer" | tail -n 1)
  said=$(printf '%s' "$answer" | sed '$d' | tr '\n' ' ')
  case "$code" in
    200) echo "hedge: $4: $said"; exit 0 ;;
    400) echo "hedge: $4 refused by the hedging service: $said" >&2; exit 1 ;;
    401) echo "hedge: ATTENTION $4 ($1 $2 $3) not hedged: refused as wrongly signed. Check the secret and both clocks ($said)" >&2
      exit 1 ;;
  esac
  echo "hedge: $4 not taken yet (try $try, ${code:-no answer}: $said)" >&2
  sleep 30
done
echo "hedge: ATTENTION $4 ($1 $2 $3) was never hedged: the hedging service didn't take it" >&2
exit 1
